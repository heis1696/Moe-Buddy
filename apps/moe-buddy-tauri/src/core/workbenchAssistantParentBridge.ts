import {
  ASSISTANT_CHANNEL,
  parseAssistantCommand,
  parseAssistantResult,
  type AssistantCommand,
  type AssistantResult,
  type AssistantState,
} from './workbenchAssistantIpc';
import { parseControlInvalidation } from './workbenchControlInvalidation';
import { exact } from './workbenchToolsShape';

export interface AssistantParentOptions {
  post: (message: Record<string, unknown>) => void;
  /** The parent injects the W2b document revision; the child can never supply it. */
  invoke: (documentRevision: number | null, command: AssistantCommand) => Promise<unknown>;
  session: () => string | null;
  connected: () => boolean;
  /** Only the already-attached W2b generation state is a valid document fence. */
  document: () => { documentRevision: number; documentSession: string | null } | null;
  onState: (state: AssistantState | null) => void;
}

const MAX_IN_FLIGHT = 4;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * W2c assistant parent bridge. It mirrors the tools bridge: the child only sends
 * `{ channel, type, session, id, command }`; source/origin/session/id are checked
 * here, state reads are coalesced, revisions stay monotonic and equal-version
 * contradictions close the bridge until a newer state is read.
 */
export class WorkbenchAssistantParentBridge {
  private readonly options: AssistantParentOptions;
  private load = 0;
  private session: string | null = null;
  private documentRevision: number | null = null;
  private resumedDocument: number | null = null;
  private documentEpoch = 0;
  private lastId = 0;
  private inFlight = 0;
  private closed = false;
  private readPromise: Promise<AssistantResult> | null = null;
  private readPending = false;
  private revision = 0;
  private fingerprint: string | null = null;
  private conflicted = false;
  private usable = false;

  constructor(options: AssistantParentOptions) {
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
    // A new document generation revokes the previous generation's visible runs
    // and binding; clear synchronously before the asynchronous read so no delay
    // window can keep presenting the old permissions.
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

  /** Assistant notifications carry only `{ revision }`; data is never treated as state. */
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
      || data.channel !== ASSISTANT_CHANNEL || data.type !== 'request'
      || typeof data.session !== 'string' || !positive(data.id)) return;
    const { session, id } = data;
    const load = this.load;
    if (!this.current(load, session)) return;
    const command = parseAssistantCommand(data.command);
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
    try {
      let result: AssistantResult | null;
      if (command.type === 'state') result = await this.readState(load, session);
      else {
        const raw = await this.options.invoke(document, command);
        if (!this.current(load, session)) return;
        if (this.documentEpoch !== epoch || !this.documentCurrent(document, session)) {
          // The generation switched while this command was in flight: a result
          // from the previous document is not a new document's permission.
          this.reply(session, id, { ok: false, code: 'stale_session' });
          return;
        }
        result = parseAssistantResult(raw, command);
        if (result?.ok) {
          if (result.reply.state.documentSession !== session || result.reply.state.documentRevision !== document) result = null;
          else if (!this.publish(result.reply.state)) result = null;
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

  private readState(load: number, session: string): Promise<AssistantResult> {
    if (this.readPromise !== null) return this.readPromise;
    let active!: Promise<AssistantResult>;
    active = (async () => {
      try {
        const document = this.documentRevision;
        const epoch = this.documentEpoch;
        const raw = await this.options.invoke(document, { type: 'state' });
        if (!this.current(load, session)) return { ok: false, code: 'stale_session' } as const;
        // A generation switch during the read invalidates the late answer.
        if (this.documentEpoch !== epoch || !this.documentCurrent(document, session)) return { ok: false, code: 'stale_session' } as const;
        const result = parseAssistantResult(raw, { type: 'state' });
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

  private publish(state: AssistantState): boolean {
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
        this.options.onState(state);
        this.options.post({ channel: ASSISTANT_CHANNEL, type: 'state', session: this.session, state });
      }
      return true;
    }
    this.revision = state.revision;
    this.fingerprint = fingerprint;
    this.conflicted = false;
    this.documentRevision = state.documentRevision;
    this.usable = true;
    this.options.onState(state);
    this.options.post({ channel: ASSISTANT_CHANNEL, type: 'state', session: this.session, state });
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

  private reply(session: string, id: number, result: AssistantResult): void {
    this.options.post({ channel: ASSISTANT_CHANNEL, type: 'reply', session, id, result });
  }

  private failClosed(): void {
    this.usable = false;
    this.options.onState(null);
    if (this.session !== null) {
      this.options.post({ channel: ASSISTANT_CHANNEL, type: 'state', session: this.session, state: null });
    }
  }

  dispose(): void {
    this.closed = true;
    this.load += 1;
    this.readPromise = null;
    this.readPending = false;
    this.options.onState(null);
  }
}
