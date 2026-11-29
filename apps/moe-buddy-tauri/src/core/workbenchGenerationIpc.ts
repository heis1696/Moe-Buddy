/** Strict Vue-side DTOs for the frozen W2b generation channel. */
export const WORKBENCH_GENERATION_CHANNEL = 'moe-workbench-generation-v1';
export const WORKBENCH_GENERATION_IPC = 'prototype_workbench_generation';
export const GENERATION_MAX_IN_FLIGHT = 4;

export type GenerationPurpose = 'image' | 'video';
export interface ProjectContext { projectId: string; openGeneration: number; graphVersion: number }
export interface GenerationState {
  revision: number; context: ProjectContext | null; catalogRevision: number; documentRevision: number;
  documentSession: string | null; bindingEpochs: { image: number; video: number };
  presets: Array<{ id: string; label: string; protocol: string; endpoint: string; defaultModel: string; credentialAvailable: boolean; supportedPurposes: GenerationPurpose[] }>;
  bindings: Array<{ purpose: GenerationPurpose; presetId: string; model: string; bindingRevision: number; catalogRevision: number; transmissionAllowed: boolean }>;
  tasks: Array<{ id: string; requestId: string; revision: number; source: ProjectContext; sourceNodeId: string | null; purpose: GenerationPurpose; presetId: string; model: string; bindingRevision: number; status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; delivery: 'not_sent' | 'unconfirmed' | 'response_received'; progress: number | null; resourceBusy: boolean; canRefresh: boolean; resultAvailable: boolean; acknowledged: boolean; code: string | null }>;
  exitBlocked: boolean; activeResources: number;
}
export type GenerationCommand =
  | { type: 'state' }
  | { type: 'attach'; session: string }
  | { type: 'sync_project'; expectedProjectRevision: number; expectedContext: ProjectContext | null; projectJson: string }
  | { type: 'authorize'; context: ProjectContext; catalogRevision: number; expectedBindingRevision: number; presetId: string; purpose: GenerationPurpose; model: string }
  | { type: 'revoke'; context: ProjectContext; purpose: GenerationPurpose; expectedBindingRevision: number }
  | { type: 'submit'; context: ProjectContext; bindingRevision: number; requestId: string; purpose: GenerationPurpose; sourceNodeId: string | null; prompt: string; size: string; seconds: number | null }
  | { type: 'cancel' | 'refresh' | 'acknowledge'; taskId: string; expectedTaskRevision: number }
  | { type: 'result'; context: ProjectContext; taskId: string; expectedTaskRevision: number }
  | { type: 'adopt_result'; context: ProjectContext; taskId: string; expectedTaskRevision: number; naturalWidth: number; naturalHeight: number; position: { x: number; y: number } }
  | { type: 'read_project'; context: ProjectContext };
export type GenerationErrorCode = 'invalid_command' | 'invalid_reply' | 'bridge_unavailable' | 'bridge_busy' | 'stale_session' | 'unknown_result' | 'request_timeout' | 'stale_context' | 'stale_catalog' | 'stale_binding' | 'stale_task' | 'invalid_project' | 'invalid_parameters' | 'unsupported_preset' | 'credential_unavailable' | 'transmission_denied' | 'capacity_exceeded' | 'duplicate_request' | 'task_unavailable' | 'result_unavailable' | 'resource_busy' | 'exit_in_progress';
export type GenerationReply = { state: GenerationState; receipt: null | { operation: GenerationCommand['type']; context: ProjectContext | null; taskId: string | null; requestId: string | null }; result: null | { taskId: string; source: ProjectContext; purpose: GenerationPurpose; mimeType: string; bytes: number; dataUrl: string }; project: null | { context: ProjectContext; projectJson: string } };
export type GenerationResult = { ok: true; reply: GenerationReply } | { ok: false; code: GenerationErrorCode };
export interface GenerationIpcRequest { documentRevision: number | null; command: GenerationCommand }

const ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const TASK_CODES = new Set(['cancelled_locally', 'source_changed', 'provider_rejected', 'transport_unknown', 'invalid_media', 'capacity_exceeded', 'start_failed']);
const ERRORS = new Set<GenerationErrorCode>(['invalid_command','invalid_reply','bridge_unavailable','bridge_busy','stale_session','unknown_result','request_timeout','stale_context','stale_catalog','stale_binding','stale_task','invalid_project','invalid_parameters','unsupported_preset','credential_unavailable','transmission_denied','capacity_exceeded','duplicate_request','task_unavailable','result_unavailable','resource_busy','exit_in_progress']);
const own = (v: unknown, keys: readonly string[]): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const pos = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown, min: number, max: number, controls = false): v is string => typeof v === 'string' && Array.from(v).length >= min && Array.from(v).length <= max && (controls || !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(v));
const utf8ByteLength = (v: string): number => {
  let bytes = 0;
  for (const char of v) {
    const point = char.codePointAt(0)!;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes;
};
const purpose = (v: unknown): v is GenerationPurpose => v === 'image' || v === 'video';
const context = (v: unknown): v is ProjectContext => own(v, ['projectId','openGeneration','graphVersion']) && text(v.projectId,1,128) && ID.test(v.projectId) && pos(v.openGeneration) && pos(v.graphVersion);
const nullableContext = (v: unknown): v is ProjectContext | null => v === null || context(v);

/** Parses every command and nested field; attach is intentionally parent-only. */
export function parseGenerationCommand(v: unknown, allowAttach = false): GenerationCommand | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const x = v as Record<string, unknown>;
  switch (x.type) {
    case 'state': return own(x,['type']) ? { type:'state' } : null;
    case 'attach': return allowAttach && own(x,['type','session']) && text(x.session,1,256) ? { type:'attach',session:x.session } : null;
    case 'sync_project': return own(x,['type','expectedProjectRevision','expectedContext','projectJson']) && pos(x.expectedProjectRevision) && nullableContext(x.expectedContext) && typeof x.projectJson==='string' && x.projectJson.length>0 && utf8ByteLength(x.projectJson)<=96*1024*1024 ? { type:'sync_project',expectedProjectRevision:x.expectedProjectRevision,expectedContext:x.expectedContext,projectJson:x.projectJson } : null;
    case 'authorize': return own(x,['type','context','catalogRevision','expectedBindingRevision','presetId','purpose','model']) && context(x.context) && pos(x.catalogRevision) && pos(x.expectedBindingRevision) && text(x.presetId,1,128) && ID.test(x.presetId) && purpose(x.purpose) && text(x.model,1,256) ? x as GenerationCommand : null;
    case 'revoke': return own(x,['type','context','purpose','expectedBindingRevision']) && context(x.context) && purpose(x.purpose) && pos(x.expectedBindingRevision) ? x as GenerationCommand : null;
    case 'submit': {
      if (!own(x,['type','context','bindingRevision','requestId','purpose','sourceNodeId','prompt','size','seconds']) || !context(x.context) || !pos(x.bindingRevision) || !text(x.requestId,1,128) || !ID.test(x.requestId) || !purpose(x.purpose) || !(x.sourceNodeId === null || (text(x.sourceNodeId,1,128) && ID.test(x.sourceNodeId))) || !text(x.prompt,1,4096) || !text(x.size,1,32)) return null;
      const imageSize = ['1024x1024','1536x1024','1024x1536'].includes(x.size as string), videoSize = ['1280x720','720x1280'].includes(x.size as string);
      if (x.purpose === 'image') return imageSize && x.seconds === null ? x as GenerationCommand : null;
      return videoSize && [4,8,12].includes(x.seconds as number) ? x as GenerationCommand : null;
    }
    case 'cancel': case 'refresh': case 'acknowledge': return own(x,['type','taskId','expectedTaskRevision']) && text(x.taskId,1,128) && ID.test(x.taskId) && pos(x.expectedTaskRevision) ? x as GenerationCommand : null;
    case 'result': return own(x,['type','context','taskId','expectedTaskRevision']) && context(x.context) && text(x.taskId,1,128) && ID.test(x.taskId) && pos(x.expectedTaskRevision) ? x as GenerationCommand : null;
    case 'adopt_result': return own(x,['type','context','taskId','expectedTaskRevision','naturalWidth','naturalHeight','position']) && context(x.context) && text(x.taskId,1,128) && ID.test(x.taskId) && pos(x.expectedTaskRevision) && Number.isInteger(x.naturalWidth) && (x.naturalWidth as number)>=1 && (x.naturalWidth as number)<=100000 && Number.isInteger(x.naturalHeight) && (x.naturalHeight as number)>=1 && (x.naturalHeight as number)<=100000 && own(x.position,['x','y']) && finite(x.position.x) && finite(x.position.y) && Math.abs(x.position.x)<=1000000 && Math.abs(x.position.y)<=1000000 ? x as GenerationCommand : null;
    case 'read_project': return own(x,['type','context']) && context(x.context) ? x as GenerationCommand : null;
    default: return null;
  }
}

/** Exact Tauri invoke envelope; only the parent may validate an attach command. */
export function parseGenerationIpcRequest(v: unknown, parent = false): GenerationIpcRequest | null {
  if(!own(v,['documentRevision','command']) || !(v.documentRevision===null||pos(v.documentRevision)))return null;
  const command=parseGenerationCommand(v.command,parent);
  if(command===null || (command.type==='attach' && (!parent || v.documentRevision===null)) || (command.type!=='state' && command.type!=='attach' && v.documentRevision===null))return null;
  return {documentRevision:v.documentRevision as number|null,command};
}

function parseState(v: unknown): GenerationState | null {
  if (!own(v,['revision','context','catalogRevision','documentRevision','documentSession','bindingEpochs','presets','bindings','tasks','exitBlocked','activeResources']) || !pos(v.revision) || !nullableContext(v.context) || !pos(v.catalogRevision) || !pos(v.documentRevision) || !(v.documentSession === null || text(v.documentSession,1,256)) || !own(v.bindingEpochs,['image','video']) || !pos(v.bindingEpochs.image) || !pos(v.bindingEpochs.video) || !Array.isArray(v.presets) || !Array.isArray(v.bindings) || !Array.isArray(v.tasks) || typeof v.exitBlocked !== 'boolean' || !Number.isSafeInteger(v.activeResources) || (v.activeResources as number)<0) return null;
  if(v.presets.length>32||v.bindings.length>2||v.tasks.length>64)return null;
  for (const p of v.presets) if (!own(p,['id','label','protocol','endpoint','defaultModel','credentialAvailable','supportedPurposes']) || !text(p.id,1,128) || !ID.test(p.id) || !text(p.label,1,256) || !text(p.protocol,1,64) || !text(p.endpoint,1,2048) || !text(p.defaultModel,1,256) || typeof p.credentialAvailable !== 'boolean' || !Array.isArray(p.supportedPurposes) || p.supportedPurposes.length>2 || p.supportedPurposes.some(q=>!purpose(q))) return null;
  for (const b of v.bindings) if (!own(b,['purpose','presetId','model','bindingRevision','catalogRevision','transmissionAllowed']) || !purpose(b.purpose) || !text(b.presetId,1,128) || !ID.test(b.presetId) || !text(b.model,1,256) || !pos(b.bindingRevision) || !pos(b.catalogRevision) || typeof b.transmissionAllowed !== 'boolean') return null;
  for (const t of v.tasks) if (!own(t,['id','requestId','revision','source','sourceNodeId','purpose','presetId','model','bindingRevision','status','delivery','progress','resourceBusy','canRefresh','resultAvailable','acknowledged','code']) || !text(t.id,1,128) || !ID.test(t.id) || !text(t.requestId,1,128) || !ID.test(t.requestId) || !pos(t.revision) || !context(t.source) || !(t.sourceNodeId===null || text(t.sourceNodeId,1,128)) || !purpose(t.purpose) || !text(t.presetId,1,128) || !ID.test(t.presetId) || !text(t.model,1,256) || !pos(t.bindingRevision) || !['queued','running','succeeded','failed','cancelled','unknown'].includes(t.status as string) || !['not_sent','unconfirmed','response_received'].includes(t.delivery as string) || !(t.progress===null || (finite(t.progress) && t.progress>=0 && t.progress<=100)) || typeof t.resourceBusy!=='boolean' || typeof t.canRefresh!=='boolean' || typeof t.resultAvailable!=='boolean' || typeof t.acknowledged!=='boolean' || !(t.code===null || (typeof t.code==='string' && TASK_CODES.has(t.code)))) return null;
  return v as unknown as GenerationState;
}

export function parseGenerationReply(v: unknown, command: GenerationCommand): GenerationReply | null {
  if (!own(v,['state','receipt','result','project'])) return null;
  const state=parseState(v.state); if (!state) return null;
  let receipt: GenerationReply['receipt']=null;
  if (v.receipt!==null) {
    const r=v.receipt;
    if (!own(r,['operation','context','taskId','requestId']) || r.operation!==command.type || !nullableContext(r.context) || !(r.taskId===null || (text(r.taskId,1,128)&&ID.test(r.taskId))) || !(r.requestId===null || (text(r.requestId,1,128)&&ID.test(r.requestId)))) return null;
    const taskCommand=['submit','cancel','refresh','acknowledge','adopt_result'].includes(command.type);
    if ((taskCommand !== (r.taskId!==null)) || (command.type==='submit' ? r.requestId!==command.requestId || !sameContext(r.context,command.context) : r.requestId!==null) || (command.type==='cancel'||command.type==='refresh'||command.type==='acknowledge'||command.type==='result'||command.type==='adopt_result' ? r.taskId!==command.taskId : false) || (command.type==='attach' && r.context!==null) || ((command.type==='sync_project'||command.type==='authorize'||command.type==='revoke'||command.type==='adopt_result') && r.context===null) || ((command.type==='sync_project'||command.type==='authorize'||command.type==='revoke'||command.type==='adopt_result') && !sameContext(r.context,state.context)) || ((command.type==='authorize'||command.type==='revoke') && !sameContext(r.context,command.context)) || (command.type==='adopt_result' && !sameProjectAdvance(r.context,command.context)) || (command.type==='cancel'||command.type==='refresh'||command.type==='acknowledge' ? !sameContext(r.context,state.tasks.find(t=>t.id===command.taskId)?.source??null) : false)) return null;
    receipt=r as GenerationReply['receipt'];
  }
  if ((command.type==='state'||command.type==='result'||command.type==='read_project') ? receipt!==null : receipt===null) return null;
  let result: GenerationReply['result']=null;
  if(v.result!==null){ const r=v.result; const mime=typeof r==='object'&&r!==null?(r as Record<string,unknown>).mimeType:null;const validImage=['image/png','image/jpeg','image/webp','image/gif','image/avif'].includes(mime as string);const validVideo=['video/webm','video/mp4','video/ogg'].includes(mime as string);if(command.type!=='result'||!own(r,['taskId','source','purpose','mimeType','bytes','dataUrl'])||r.taskId!==command.taskId||!text(r.taskId,1,128)||!ID.test(r.taskId)||!context(r.source)||!sameContext(r.source,state.tasks.find(t=>t.id===command.taskId)?.source??null)||!purpose(r.purpose)||!(r.purpose==='image'?validImage:validVideo)||!Number.isSafeInteger(r.bytes)||(r.bytes as number)<1||(r.purpose==='image'?(r.bytes as number)>12*1024*1024:(r.bytes as number)>32*1024*1024)||!text(r.dataUrl,1,50_000_000)||!/^data:[^,]+;base64,[A-Za-z0-9+/]+=*$/.test(r.dataUrl as string)||!r.dataUrl.startsWith(`data:${String(mime)};base64,`))return null; const encoded=(r.dataUrl as string).slice((r.dataUrl as string).indexOf(',')+1);const padding=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;if(Math.floor(encoded.length*3/4)-padding!==r.bytes)return null;result=r as GenerationReply['result']; }
  if(command.type==='result' ? result===null : result!==null)return null;
  let project: GenerationReply['project']=null;
  if(v.project!==null){ const p=v.project; if(command.type!=='read_project'&&command.type!=='adopt_result'||!own(p,['context','projectJson'])||!context(p.context)||typeof p.projectJson!=='string'||p.projectJson.length===0||utf8ByteLength(p.projectJson)>96*1024*1024||(command.type==='read_project'?!sameContext(p.context,command.context):!sameProjectAdvance(p.context,command.context)))return null; project=p as GenerationReply['project']; }
  if(command.type==='read_project' ? project===null : command.type==='adopt_result' ? project===null : project!==null)return null;
  return {state,receipt,result,project};
}

function sameContext(a: unknown,b: unknown): boolean { return a===null||b===null ? a===b : context(a)&&context(b)&&a.projectId===b.projectId&&a.openGeneration===b.openGeneration&&a.graphVersion===b.graphVersion; }
function sameProjectAdvance(a: unknown,b: unknown): boolean { return context(a)&&context(b)&&a.projectId===b.projectId&&a.openGeneration===b.openGeneration&&a.graphVersion>b.graphVersion; }

export function parseGenerationResult(v: unknown, command: GenerationCommand): GenerationResult | null {
  if (!v || typeof v!=='object' || Array.isArray(v)) return null;
  const x=v as Record<string,unknown>;
  if(x.ok===false && own(x,['ok','code']) && typeof x.code==='string' && ERRORS.has(x.code as GenerationErrorCode)) return {ok:false,code:x.code as GenerationErrorCode};
  if(x.ok===true && own(x,['ok','reply'])) { const reply=parseGenerationReply(x.reply,command); return reply ? {ok:true,reply}:null; }
  return null;
}
