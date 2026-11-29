import { TOOLS_CHANNEL, parseToolsCommand, parseToolsResult, type ToolsCommand, type ToolsResultEnvelope, type ToolsState } from './workbenchToolsIpc';
import { parseToolsInvalidation } from './workbenchToolsInvalidation';
import { exact } from './workbenchToolsShape';

export interface ToolsParentOptions {
  post: (message: Record<string, unknown>) => void;
  invoke: (documentRevision: number | null, command: ToolsCommand) => Promise<unknown>;
  session: () => string | null;
  connected: () => boolean;
  document: () => { documentRevision: number; documentSession: string | null } | null;
  readProjectState: () => Promise<unknown>;
  consumeProjectState: (state: unknown) => void;
  onState: (state: ToolsState | null) => void;
}

/** Only this parent injects the document fence established by the existing W2b attach. */
export class WorkbenchToolsParentBridge {
  private load = 0;
  private session: string | null = null;
  private documentRevision: number | null = null;
  private resumedDocument: number | null = null;
  private lastId = 0;
  private inFlight = 0;
  private servicing = false;
  private closed = false;
  private readPromise: Promise<ToolsResultEnvelope> | null = null;
  private readPending = false;
  private revision = 0;
  private fingerprint: string | null = null;
  private usable = false;

  constructor(private readonly options: ToolsParentOptions) {}

  handleLoad(session: string | null): void {
    if (this.closed) return;
    this.load += 1;
    this.session = session;
    this.documentRevision = null;
    this.resumedDocument = null;
    this.lastId = 0;
    this.inFlight = 0;
    this.servicing = false;
    this.readPromise = null;
    this.readPending = false;
    this.revision = 0;
    this.fingerprint = null;
    this.failClosed();
    this.resume();
  }

  resume(): void {
    if (this.closed || this.session === null || !this.current(this.load, this.session)) return;
    const document = this.options.document();
    if (!document || document.documentSession !== this.session || document.documentRevision === this.resumedDocument) return;
    this.resumedDocument = document.documentRevision;
    this.documentRevision = document.documentRevision;
    void this.readState(this.load, this.session);
  }

  handleInvalidation(payload: unknown): void {
    if (!parseToolsInvalidation(payload) || this.session === null || !this.current(this.load, this.session)) return;
    if (this.readPromise) { this.readPending = true; return; }
    void this.readState(this.load, this.session);
  }

  async handleMessage(source: unknown, frame: unknown, origin: unknown, expectedOrigin: string, data: unknown): Promise<void> {
    if (this.closed || source !== frame || origin !== expectedOrigin || !exact(data, ['channel', 'type', 'session', 'id', 'command'])
      || data.channel !== TOOLS_CHANNEL || data.type !== 'request' || typeof data.session !== 'string'
      || typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id < 1) return;
    const { session, id } = data;
    const load = this.load;
    if (!this.current(load, session)) return;
    const command = parseToolsCommand(data.command);
    if (command === null) { this.reply(session, id, { ok: false, code: 'invalid_command' }); return; }
    if (id <= this.lastId) { this.reply(session, id, { ok: false, code: 'invalid_command' }); return; }
    this.lastId = id;
    if (command.type !== 'state' && (!this.usable || this.documentRevision === null)) {
      this.reply(session, id, { ok: false, code: 'stale_session' }); return;
    }
    if (this.inFlight >= 4 || (command.type === 'service' && this.servicing)) {
      this.reply(session, id, { ok: false, code: 'bridge_busy' }); return;
    }
    this.inFlight += 1;
    if (command.type === 'service') this.servicing = true;
    const document = this.documentRevision;
    try {
      let result: ToolsResultEnvelope | null;
      if (command.type === 'state') result = await this.readState(load, session);
      else {
        const raw = await this.options.invoke(document, command);
        if (!this.current(load, session)) return;
        result = parseToolsResult(raw, command);
        if (result?.ok) {
          if (result.reply.state.documentSession !== session || result.reply.state.documentRevision !== document) result = null;
          else {
            // Project updates precede the tool reply so the next service captures the current W2a revision.
            const projectState = await this.options.readProjectState();
            if (!this.current(load, session)) return;
            this.options.consumeProjectState(projectState);
            if (!this.publish(result.reply.state)) result = null;
          }
        }
      }
      if (!this.current(load, session)) return;
      if (result === null) {
        this.failClosed();
        this.reply(session, id, { ok: false, code: 'invalid_reply' });
      } else this.reply(session, id, result);
    } catch {
      if (this.current(load, session)) {
        this.failClosed();
        this.reply(session, id, { ok: false, code: 'unknown_result' });
      }
    } finally {
      if (this.current(load, session)) {
        this.inFlight = Math.max(0, this.inFlight - 1);
        if (command.type === 'service') this.servicing = false;
      }
    }
  }

  private readState(load: number, session: string): Promise<ToolsResultEnvelope> {
    if (this.readPromise) return this.readPromise;
    let active!: Promise<ToolsResultEnvelope>;
    active = (async () => {
      try {
        const raw = await this.options.invoke(this.documentRevision, { type: 'state' });
        if (!this.current(load, session)) return { ok: false, code: 'stale_session' } as const;
        const result = parseToolsResult(raw, { type: 'state' });
        if (!result?.ok) { this.failClosed(); return result ?? { ok: false, code: 'invalid_reply' }; }
        // A matching state is read-only evidence that this exact W2a session was attached.
        if (result.reply.state.documentSession !== session) {
          this.failClosed(); return { ok: false, code: 'stale_session' } as const;
        }
        const projectState = await this.options.readProjectState();
        if (!this.current(load, session)) return { ok: false, code: 'stale_session' } as const;
        this.options.consumeProjectState(projectState);
        if (!this.publish(result.reply.state)) return { ok: false, code: 'invalid_reply' } as const;
        return result;
      } catch {
        if (this.current(load, session)) this.failClosed();
        return { ok: false, code: 'unknown_result' } as const;
      } finally {
        if (this.current(load, session) && this.readPromise === active) {
          this.readPromise = null;
          if (this.readPending) { this.readPending = false; void this.readState(load, session); }
        }
      }
    })();
    this.readPromise = active;
    return active;
  }

  private publish(state: ToolsState): boolean {
    if (state.revision < this.revision) return true;
    const fingerprint = JSON.stringify(state);
    if (state.revision === this.revision && this.fingerprint !== null && this.fingerprint !== fingerprint) {
      this.failClosed(); return false;
    }
    this.revision = state.revision;
    this.fingerprint = fingerprint;
    this.documentRevision = state.documentRevision;
    this.usable = true;
    this.options.onState(state);
    this.options.post({ channel: TOOLS_CHANNEL, type: 'state', session: this.session, state });
    return true;
  }

  private current(load: number, session: string): boolean {
    return !this.closed && this.load === load && this.session === session && this.options.session() === session && this.options.connected();
  }
  private reply(session: string, id: number, result: ToolsResultEnvelope): void {
    this.options.post({ channel: TOOLS_CHANNEL, type: 'reply', session, id, result });
  }
  private failClosed(): void {
    this.usable = false;
    this.options.onState(null);
    if (this.session !== null) this.options.post({ channel: TOOLS_CHANNEL, type: 'state', session: this.session, state: null });
  }
  dispose(): void {
    this.closed = true;
    this.load += 1;
    this.readPromise = null;
    this.readPending = false;
    this.options.onState(null);
  }
}
