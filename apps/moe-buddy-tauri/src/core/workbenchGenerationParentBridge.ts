import {
  GENERATION_MAX_IN_FLIGHT, WORKBENCH_GENERATION_CHANNEL,
  parseGenerationCommand, parseGenerationResult,
  type GenerationCommand, type GenerationResult, type GenerationState,
} from './workbenchGenerationIpc';

export interface GenerationParentOptions {
  post: (message: Record<string, unknown>) => void;
  invoke: (documentRevision: number | null, command: GenerationCommand) => Promise<unknown>;
  readProjectState: () => Promise<unknown>;
  consumeProjectState: (state: unknown) => void;
  session: () => string | null;
  connected: () => boolean;
  onState: (state: GenerationState | null) => void;
}

const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => !!v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).length===keys.length && keys.every(k=>Object.prototype.hasOwnProperty.call(v,k));
const positive = (v: unknown): v is number => typeof v==='number'&&Number.isSafeInteger(v)&&v>0;

/** Parent-only W2b bridge. W2a remains the authority for session readiness and origin checks. */
export class WorkbenchGenerationParentBridge {
  private readonly options: GenerationParentOptions;
  private load = 0;
  private session: string | null = null;
  private documentRevision: number | null = null;
  private nextId = 0;
  private inFlight = 0;
  private syncInFlight = false;
  private closed = false;
  private attachStarted = false;
  private stateUsable = false;
  private readInFlight = false;
  private readPending = false;
  private readGeneration = 0;
  private stateReadPromise: Promise<GenerationResult> | null = null;
  private acceptedRevision = 0;
  private acceptedFingerprint: string | null = null;

  constructor(options: GenerationParentOptions) { this.options=options; }

  /** Invoke only from the iframe's actual load event, using the already-rotated W2a session. */
  async handleLoad(session: string | null): Promise<void> {
    if(this.closed)return;
    const load=++this.load;
    this.session=session;
    this.documentRevision=null;
    this.attachStarted=false;
    this.stateUsable=false;
    this.readInFlight=false;
    this.readPending=false;
    this.readGeneration+=1;
    this.stateReadPromise=null;
    this.nextId=0;
    this.options.onState(null);
    if(session!==null)await this.tryAttach(load,session);
  }

  /** Called by the shell when the W2a ready/init handshake completes for this load. */
  resumeAttach(): void { if(!this.closed&&this.session!==null&&!this.attachStarted)void this.tryAttach(this.load,this.session); }

  private async tryAttach(load:number,session:string):Promise<void>{
    if(this.attachStarted||!this.isCurrent(load,session))return;
    this.attachStarted=true;
    try {
      const initial=await this.options.invoke(null,{type:'state'});
      if(!this.isCurrent(load,session))return;
      const parsed=parseGenerationResult(initial,{type:'state'});
      if(!parsed?.ok)return;
      const revision=parsed.reply.state.documentRevision;
      const attached=await this.options.invoke(revision,{type:'attach',session});
      if(!this.isCurrent(load,session))return;
      const attachReply=parseGenerationResult(attached,{type:'attach',session});
      if(!attachReply?.ok || attachReply.reply.state.documentSession!==session || attachReply.reply.state.documentRevision<=revision)return;
      const attachedRevision=attachReply.reply.state.documentRevision;
      const [stateRaw, projectRaw]=await Promise.all([
        this.options.invoke(attachedRevision,{type:'state'}),
        this.options.readProjectState(),
      ]);
      if(!this.isCurrent(load,session))return;
      const stateResult=parseGenerationResult(stateRaw,{type:'state'});
      if(!stateResult?.ok || stateResult.reply.state.documentSession!==session || stateResult.reply.state.documentRevision!==attachedRevision) { this.failClosed(); return; }
      this.options.consumeProjectState(projectRaw);
      this.documentRevision=attachedRevision;
      this.stateUsable=true;
      this.publishState(stateResult.reply.state,session);
    } catch {
      if(this.isCurrent(load,session))this.failClosed();
    }
  }

  handleInvalidation(payload: unknown): void {
    if(this.closed || !exact(payload,['revision']) || !positive(payload.revision))return;
    void this.reread(this.load,this.session);
  }

  async handleMessage(source: unknown, frameWindow: unknown, origin: unknown, expectedOrigin: string, data: unknown): Promise<void> {
    if(this.closed || source!==frameWindow || origin!==expectedOrigin || !exact(data,['channel','type','session','id','command']) || data.channel!==WORKBENCH_GENERATION_CHANNEL || data.type!=='request')return;
    const session=data.session;
    const id=data.id;
    if(typeof session!=='string'||!positive(id))return;
    const command=parseGenerationCommand(data.command);
    const load=this.load;
    if(command===null) { this.reply(session,id,{ok:false,code:'invalid_command'}); return; }
    if(this.session!==session || this.options.session()!==session || !this.options.connected() || (this.documentRevision===null&&command.type!=='state')) { this.reply(session,id,{ok:false,code:'stale_session'}); return; }
    if(!this.stateUsable && command.type!=='state') { this.reply(session,id,{ok:false,code:'stale_session'}); return; }
    if(id<=this.nextId){this.reply(session,id,{ok:false,code:'invalid_command'});return;}
    this.nextId=id;
    if(this.inFlight>=GENERATION_MAX_IN_FLIGHT || (command.type==='sync_project'&&this.syncInFlight)){this.reply(session,id,{ok:false,code:'bridge_busy'});return;}
    this.inFlight+=1;
    if(command.type==='sync_project')this.syncInFlight=true;
    const doc=this.documentRevision;
    try {
      const raw=command.type==='state' ? await this.readGenerationState(load,session,doc) : await this.options.invoke(doc,command);
      if(!this.isCurrent(load,session))return;
      const result=command.type==='state' ? raw as GenerationResult : parseGenerationResult(raw,command);
      if(!result){this.reply(session,id,{ok:false,code:'invalid_reply'});this.failClosed();return;}
      this.reply(session,id,result);
      if(result.ok&&command.type!=='state'){this.publishState(result.reply.state,session);}
    } catch { if(this.isCurrent(load,session))this.reply(session,id,{ok:false,code:'unknown_result'}); }
    finally { this.inFlight=Math.max(0,this.inFlight-1);if(command.type==='sync_project')this.syncInFlight=false; }
  }

  private async reread(load:number,session:string|null):Promise<void>{
    if(session===null||this.documentRevision===null||!this.isCurrent(load,session))return;
    if(this.readInFlight){this.readPending=true;return;}
    this.readPending=false;
    void this.readGenerationState(load,session,this.documentRevision);
  }
  private readGenerationState(load:number,session:string,documentRevision:number|null):Promise<GenerationResult>{
    if(this.stateReadPromise)return this.stateReadPromise;
    const readGeneration=this.readGeneration;
    let active!:Promise<GenerationResult>;
    active=(async()=>{
      try {
        const raw=await this.options.invoke(documentRevision,{type:'state'});
        if(!this.isCurrent(load,session))return {ok:false,code:'stale_session'};
        const parsed=parseGenerationResult(raw,{type:'state'});
        if(!parsed?.ok){this.failClosed();return parsed ?? {ok:false,code:'invalid_reply'};}
        if(parsed.reply.state.documentSession!==session||(documentRevision!==null&&parsed.reply.state.documentRevision!==documentRevision)){this.failClosed();return {ok:false,code:'stale_session'};}
        const project=await this.options.readProjectState();
        if(!this.isCurrent(load,session))return {ok:false,code:'stale_session'};
        this.options.consumeProjectState(project);
        this.documentRevision=parsed.reply.state.documentRevision;
        this.stateUsable=true;
        this.publishState(parsed.reply.state,session);
        return parsed;
      } catch {
        if(this.isCurrent(load,session))this.failClosed();
        return {ok:false,code:'unknown_result'};
      } finally {
        if(readGeneration===this.readGeneration&&this.stateReadPromise===active){
          this.stateReadPromise=null;
          this.readInFlight=false;
          if(this.readPending){this.readPending=false;void this.reread(load,session);}
        }
      }
    })();
    this.stateReadPromise=active;
    this.readInFlight=true;
    return active;
  }
  private publishState(state:GenerationState,session:string):void{
    const fingerprint=JSON.stringify(state);
    if(state.revision<this.acceptedRevision)return;
    if(state.revision===this.acceptedRevision&&this.acceptedFingerprint!==null){if(this.acceptedFingerprint!==fingerprint)this.failClosed();return;}
    this.acceptedRevision=state.revision;
    this.acceptedFingerprint=fingerprint;
    this.options.onState(state);
    this.options.post({channel:WORKBENCH_GENERATION_CHANNEL,type:'state',session,state});
  }
  private publishUnavailable():void{
    if(this.session!==null)this.options.post({channel:WORKBENCH_GENERATION_CHANNEL,type:'state',session:this.session,state:null});
  }
  private reply(session:string,id:number,result:GenerationResult):void{this.options.post({channel:WORKBENCH_GENERATION_CHANNEL,type:'reply',session,id,result});}
  private isCurrent(load:number,session:string):boolean{return !this.closed&&load===this.load&&this.session===session&&this.options.session()===session&&this.options.connected();}
  private failClosed():void{this.stateUsable=false;this.options.onState(null);this.publishUnavailable();}
  dispose():void{this.closed=true;this.load+=1;this.documentRevision=null;this.stateUsable=false;this.options.onState(null);}
}
