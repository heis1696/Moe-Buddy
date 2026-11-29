export interface SnapshotInvalidation {
  revision: number;
}

export function parseSnapshotInvalidation(value: unknown): SnapshotInvalidation | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== 1 ||
    !Object.hasOwn(record, 'revision') ||
    typeof record.revision !== 'number' ||
    !Number.isSafeInteger(record.revision) ||
    record.revision <= 0
  ) {
    return null;
  }
  return { revision: record.revision };
}

export function createSnapshotRefreshAdapter<T>(
  read: () => Promise<T>,
  handler: (value: T | null) => void,
): {
  notify: (payload: unknown) => void;
  close: () => void;
} {
  let active = true;
  let inFlight = false;
  let refreshPending = false;

  const drain = async () => {
    if (inFlight || !active) return;
    inFlight = true;
    try {
      do {
        refreshPending = false;
        try {
          const result = await read();
          if (active) handler(result);
        } catch {
          if (active) handler(null);
        }
      } while (active && refreshPending);
    } finally {
      inFlight = false;
    }
  };

  return {
    notify(payload) {
      if (!active) return;
      if (parseSnapshotInvalidation(payload) === null) {
        handler(null);
        return;
      }
      refreshPending = true;
      void drain();
    },
    close() {
      active = false;
      refreshPending = false;
    },
  };
}
