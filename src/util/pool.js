/** Run fn over items with at most `n` in flight; returns results in order. */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

/** A counting semaphore: at most `n` holders at once. */
export function semaphore(getN) {
  let active = 0;
  const waiting = [];
  const release = () => {
    active--;
    if (waiting.length && active < getN()) {
      active++;
      waiting.shift()();
    }
  };
  return async (fn) => {
    if (active >= getN()) await new Promise((r) => waiting.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}
