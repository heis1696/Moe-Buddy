import {
  MCP_CHANNEL,
  parseMcpCommand,
  parseMcpResult,
  type McpCommand,
  type McpResult,
  type McpState,
} from './workbenchMcpIpc';
import { parseControlInvalidation } from './workbenchControlInvalidation';
import { exact } from './workbenchToolsShape';

export interface McpParentOptions {
  post: (message: Record<string, unknown>) => void;
  /** The parent injects the W2b document revision; the child can never supply it. */
  invoke: (documentRevision: number | null, command: McpCommand) => Promise<unknown>;
  session: () => string | null;
  connected: () => boolean;
  /** Only the already-attached W2b generation state is a valid document fence. */
  document: () => { documentRevision: number; documentSession: string | null } | null;
  onState: (state: McpState | null) => void;
}

const MAX_IN_FLIGHT = 4;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * W2c MCP control parent bridge. It never caches a bearer token: the parsed
 * `connection` is forwarded only in the direct start/connection reply and only
 * while the load/session/document is still current. State pushes and invalidations
 * contain no token. A stop receipt must name the server id that was enabled before
 * the stop was issued.
 */
export class WorkbenchMcpParentBridge {
  private readonly options: McpParentOptions;
  private load = 0;
  private session: string | null = null;
  private documentRevision: number | null = null;
  private resumedDocument: number | null = null;
  private documentEpoch = 0;
  private lastId = 0;
  private inFlight = 0;
  private closed = false;
  private readPromise: Promise<McpResult> | null = null;
  private readPending = false;
  private revision = 0;
  private fingerprint: string | null = null;
  private conflicted = false;
  private serverId: string | null = null;
  private usable = false;

  constructor(options: McpParentOptions) {
    this.options = options;
  }

  /** Invoke only from the iframe's real load event with the already-rotated W2a session. */
  handleLoad(session: string | null): void {
    if (this.closed) return;
    this.load += 1;
    this.session = session;
    this.documentRevision = null;
    this.resumedDocument = null;
    this.lastId = 0;
    this.inFlight = 0;
    this.readPromise = null;
    this.readPending = false;
    this.revision = 0;
    this.fingerprint = null;
    this.conflicted = false;
    this.serverId = null;
    this.failClosed();
    this.resume();
  }

  /** Called whenever the W2a/W2b document may have advanced. */
  resume(): void {
    if (this.closed || this.session === null || !this.current(this.load, this.session)) return;
    const document = this.options.document();
    if (document === null || document.documentSession !== this.session) {
      if (this.documentRevision !== null) {
        this.documentRevision = null;
        this.resumedDocument = null;
        this.documentEpoch += 1;
        this.invalidateDocument();
      }
      return;
    }
    if (document.documentRevision === this.resumedDocument) return;
    this.resumedDocument = document.documentRevision;
    const switched = this.documentRevision !== null && this.documentRevision !== document.documentRevision;
    this.documentRevision = document.documentRevision;
    // A new document generation revokes the previous generation's visible control
    // state. Clear it synchronously, before the asynchronous read, so no delay
    // window can keep showing the previous connection/token.
    if (switched) {
      this.documentEpoch += 1;
      this.invalidateDocument();
    }
    if (this.readPromise !== null) {
      this.readPending = true;
      return;
    }
    void this.readState(this.load, this.session);
  }

  /** MCP notifications carry only `{ revision }`; data is never treated as state. */
  handleInvalidation(payload: unknown): void {
    if (!parseControlInvalidation(payload) || this.documentRevision === null || this.session === null || !this.current(this.load, this.session) || !this.documentCurrent(this.documentRevision, this.session)) return;
    if (this.readPromise !== null) {
      this.readPending = true;
      return;
    }
    void this.readState(this.load, this.session);
  }

  async handleMessage(source: unknown, frame: unknown, origin: unknown, expectedOrigin: string, data: unknown): Promise<void> {
    if (this.closed || source !== frame || origin !== expectedOrigin
      || !exact(data, ['channel', 'type', 'session', 'id', 'command'])
      || data.channel !== MCP_CHANNEL || data.type !== 'request'
      || typeof data.session !== 'string' || !positive(data.id)) return;
    const { session, id } = data;
    const load = this.load;
    if (!this.current(load, session)) return;
    const command = parseMcpCommand(data.command);
    if (command === null) {
      this.reply(session, id, { ok: false, code: 'invalid_command' });
      return;
    }
    if (id <= this.lastId) {
      this.reply(session, id, { ok: false, code: 'invalid_command' });
      return;
    }
    this.lastId = id;
    if (this.documentRevision === null || !this.documentCurrent(this.documentRevision, session) || (command.type !== 'state' && !this.usable)) {
      this.reply(session, id, { ok: false, code: 'stale_session' });
      return;
    }
    if (this.inFlight >= MAX_IN_FLIGHT) {
      this.reply(session, id, { ok: false, code: 'bridge_busy' });
      return;
    }
    this.inFlight += 1;
    const document = this.documentRevision;
    const epoch = this.documentEpoch;
    const previousServerId = this.serverId;
    try {
      let result: McpResult | null;
      if (command.type === 'state') result = await this.readState(load, session);
      else {
        const raw = await this.options.invoke(document, command);
        if (!this.current(load, session)) return;
        if (this.documentEpoch !== epoch || !this.documentCurrent(document, session)) {
          // The generation switched while this command was in flight: a result
          // from the previous document must never become the new document's state
          // or leak its connection/token.
          this.reply(session, id, { ok: false, code: 'stale_session' });
          return;
        }
        result = parseMcpResult(raw, command);
        if (result?.ok) {
          result = this.validateReply(result, command, session, document, previousServerId);
          if (result !== null && result.ok && !this.publish(result.reply.state)) result = null;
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
      if (this.current(load, session)) this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  /**
   * `result` is already shape-checked. Now enforce command semantics that need
   * bridge-local history: stop must echo the previously enabled server id and
   * connection may only exist while enabled.
   */
  private validateReply(result: McpResult, command: McpCommand, session: string, document: number | null, previousServerId: string | null): McpResult | null {
    if (!result.ok) return result;
    const { state, receipt, connection } = result.reply;
    if (state.documentSession !== session || state.documentRevision !== document) return null;
    if (command.type === 'start') return state.enabled ? result : null;
    if (command.type === 'stop') {
      if (state.enabled || connection !== null || receipt === null || receipt.serverId !== previousServerId) return null;
      return result;
    }
    if (command.type === 'connection') {
      return (connection !== null) === state.enabled ? result : null;
    }
    return receipt === null && connection === null ? result : null;
  }

  private readState(load: number, session: string): Promise<McpResult> {
    if (this.readPromise !== null) return this.readPromise;
    let active!: Promise<McpResult>;
    active = (async () => {
      try {
        const document = this.documentRevision;
        const epoch = this.documentEpoch;
        const raw = await this.options.invoke(document, { type: 'state' });
        if (!this.current(load, session)) return { ok: false, code: 'stale_session' } as const;
        // A generation switch during the read invalidates the late answer.
        if (this.documentEpoch !== epoch || !this.documentCurrent(document, session)) return { ok: false, code: 'stale_session' } as const;
        const result = parseMcpResult(raw, { type: 'state' });
        if (!result?.ok) {
          this.failClosed();
          return result ?? { ok: false, code: 'invalid_reply' } as const;
        }
        if (result.reply.state.documentSession !== session || result.reply.state.documentRevision !== document) {
          this.failClosed();
          return { ok: false, code: 'stale_session' } as const;
        }
        if (!this.publish(result.reply.state)) return { ok: false, code: 'invalid_reply' } as const;
        return result;
      } catch {
        if (this.current(load, session)) this.failClosed();
        return { ok: false, code: 'unknown_result' } as const;
      } finally {
        if (this.current(load, session) && this.readPromise === active) {
          this.readPromise = null;
          if (this.readPending) {
            this.readPending = false;
            void this.readState(load, session);
          }
        }
      }
    })();
    this.readPromise = active;
    return active;
  }

  private publish(state: McpState): boolean {
    if (state.revision < this.revision) return true;
    const fingerprint = JSON.stringify(state);
    if (state.revision === this.revision && this.fingerprint !== null) {
      if (this.fingerprint !== fingerprint) {
        // Two different payloads at one revision: never pick a winner at this version.
        this.conflicted = true;
        this.failClosed();
        return false;
      }
      // A contradiction at this revision stays sealed until a strictly newer read.
      if (this.conflicted) {
        this.failClosed();
        return false;
      }
      // A transport failure is recoverable by identical content at the same revision.
      if (!this.usable) {
        this.usable = true;
        this.serverId = state.serverId;
        this.options.onState(state);
        this.options.post({ channel: MCP_CHANNEL, type: 'state', session: this.session, state });
      }
      return true;
    }
    this.revision = state.revision;
    this.fingerprint = fingerprint;
    this.conflicted = false;
    this.documentRevision = state.documentRevision;
    this.serverId = state.serverId;
    this.usable = true;
    this.options.onState(state);
    this.options.post({ channel: MCP_CHANNEL, type: 'state', session: this.session, state });
    return true;
  }

  /**
   * A generation switch starts a fresh document fence: drop the previous
   * generation's revisions/history and clear the child immediately.
   */
  private invalidateDocument(): void {
    this.revision = 0;
    this.fingerprint = null;
    this.conflicted = false;
    this.serverId = null;
    this.failClosed();
  }

  private current(load: number, session: string): boolean {
    return !this.closed && this.load === load && this.session === session
      && this.options.session() === session && this.options.connected();
  }

  private documentCurrent(revision: number | null, session: string): boolean {
    const document = this.options.document();
    return revision !== null && document !== null
      && document.documentRevision === revision && document.documentSession === session;
  }

  private reply(session: string, id: number, result: McpResult): void {
    this.options.post({ channel: MCP_CHANNEL, type: 'reply', session, id, result });
  }

  private failClosed(): void {
    this.usable = false;
    this.options.onState(null);
    if (this.session !== null) {
      this.options.post({ channel: MCP_CHANNEL, type: 'state', session: this.session, state: null });
    }
  }

  dispose(): void {
    this.closed = true;
    this.load += 1;
    this.readPromise = null;
    this.readPending = false;
    this.serverId = null;
    this.options.onState(null);
  }
}
