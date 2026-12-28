export interface Reservation {
  readonly boundNusd: number;
  /** Replaces the reservation with what the request really cost. */
  settle(actualNusd: number): void;
  /** Nobody knows what the request cost (timeout, lost connection), so the whole reservation counts as spent. */
  settleUnknown(): void;
}

export interface Budget {
  /**
   * Waits until the bound fits below the cap together with everything that is spent or reserved. `null` means that it does
   * not fit although no other request is running: the run has to stop.
   *
   * The bound is a function, because it is computed again after waiting: the peak can have begun in the meantime. The request
   * must start as soon as the reservation is there.
   */
  reserve(boundNusd: () => number): Promise<Reservation | null>;
  spentNusd(): number;
  reservedNusd(): number;
}

interface Waiting {
  bound: () => number;
  resolve: (reservation: Reservation | null) => void;
  reject: (error: unknown) => void;
}

/** A cap that is checked before each request. With `maxNusd: null` it only counts. */
export function createBudget(maxNusd: number | null): Budget {
  if (maxNusd !== null) assertAmount(maxNusd);
  let spent = 0;
  let reserved = 0;
  let running = 0;
  let waiting: Waiting[] = [];

  function open(boundOf: () => number): Reservation | null {
    const bound = boundOf();
    assertAmount(bound);
    const total = spent + reserved + bound;
    if (maxNusd !== null && total > maxNusd) return null;
    // Only without a cap: a cap is a safe integer itself, so a sum above that has already been refused.
    assertAmount(total);
    reserved += bound;
    running += 1;
    let settled = false;
    const settle = (actual: number) => {
      assertAmount(actual);
      if (settled) throw new Error("This reservation is already settled");
      settled = true;
      reserved -= bound;
      running -= 1;
      spent += actual;
      askAgain();
    };
    return { boundNusd: bound, settle, settleUnknown: () => settle(bound) };
  }

  function askAgain(): void {
    const asking = waiting;
    waiting = [];
    for (const one of asking) {
      try {
        const reservation = open(one.bound);
        if (reservation === null) waiting.push(one);
        else one.resolve(reservation);
      } catch (error) {
        // The mistake is in the bound of this one, not in the request that has just settled.
        one.reject(error);
      }
    }
    if (running > 0) return;
    for (const { resolve } of waiting) resolve(null);
    waiting = [];
  }

  return {
    async reserve(bound) {
      const reservation = open(bound);
      if (reservation !== null || running === 0) return reservation;
      return new Promise((resolve, reject) => {
        waiting.push({ bound, resolve, reject });
      });
    },
    spentNusd: () => spent,
    reservedNusd: () => reserved,
  };
}

/** `NaN` would make every later comparison false, and a fraction is not a whole nUSD. */
function assertAmount(nusd: number): void {
  if (!Number.isSafeInteger(nusd) || nusd < 0) throw new RangeError(`Not an amount in nUSD: ${nusd}`);
}
