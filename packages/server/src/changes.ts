import type { DatabaseSync } from "node:sqlite";

export type Listener = (version: number) => void;

export interface Changes {
  /** Returns the function that ends the subscription. */
  subscribe(listener: Listener): () => void;
  /** Ends all subscriptions. After it, the database is not asked any more and can be closed. */
  stop(): void;
}

/**
 * Tells when another connection has written to the database, also one of another process. `PRAGMA data_version` is only looked at
 * while somebody listens. A checkpoint of the WAL can look like a change, although there is nothing new then. If looking fails, it goes
 * on, and `onError` gets the first error of a row.
 */
export function watchChanges(db: DatabaseSync, everyMs: number, onError: (error: unknown) => void): Changes {
  const listeners = new Set<Listener>();
  const statement = db.prepare("PRAGMA data_version");
  let timer: NodeJS.Timeout | undefined;
  let seen = 0;
  let failing = false;

  const read = (): number => {
    try {
      const version = Number(statement.get()?.["data_version"]);
      failing = false;
      return version;
    } catch (error) {
      if (!failing) onError(error);
      failing = true;
      return seen;
    }
  };

  const look = () => {
    const version = read();
    if (version === seen) return;
    seen = version;
    for (const tell of listeners) tell(version);
  };
  const rest = () => {
    clearInterval(timer);
    timer = undefined;
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (timer === undefined) {
        seen = read();
        timer = setInterval(look, everyMs);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) rest();
      };
    },
    stop() {
      listeners.clear();
      rest();
    },
  };
}
