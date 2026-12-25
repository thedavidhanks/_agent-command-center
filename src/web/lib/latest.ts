// Keeps the newest answer when reads and writes of one value overlap.

export interface Latest<T> {
  /** Shows the answer of a write. The server computes it after the write, so it always counts. */
  wrote(value: T): void;
  /** Reads the value. An answer that a write or a later read overtook is not shown. */
  read(fetch: () => Promise<T>): Promise<void>;
}

export function createLatest<T>(show: (value: T) => void): Latest<T> {
  let writes = 0;
  let started = 0;
  let shown = 0;
  return {
    wrote(value) {
      writes++;
      show(value);
    },
    async read(fetch) {
      const ticket = ++started;
      for (;;) {
        const before = writes;
        const value = await fetch();
        if (ticket < shown) return;
        // A write landed meanwhile, so this answer may be older than it. Read again.
        if (writes !== before) continue;
        shown = ticket;
        show(value);
        return;
      }
    },
  };
}
