/**
 * Timeouts + circuit breakers for calls leaving our network (Google, SMS, Expo push, Razorpay, DigiLocker).
 *
 * A slow provider must not hold API workers: every call has a hard timeout, and after
 * `failures` errors in a row the breaker opens and calls fail at once for `openMs`, then one
 * trial call decides whether it closes again. State is per process, which is enough to shed load.
 *
 *   const res = await breaker.fetch('google', url, { method: 'POST', body }, 4000)
 *   const out = await breaker.run('razorpay', () => razorpay.orders.create(...), 8000)
 */
const DEFAULTS = { failures: 5, openMs: 30000 };
const circuits = new Map();

class BreakerOpenError extends Error {
  constructor(name) {
    super(`${name} is unavailable right now`);
    this.name = 'BreakerOpenError';
    this.status = 503;
    this.circuit = name;
  }
}

function circuit(name) {
  if (!circuits.has(name)) {
    circuits.set(name, { name, state: 'closed', fails: 0, openUntil: 0, trial: false, calls: 0, errors: 0, rejected: 0, timeouts: 0 });
  }
  return circuits.get(name);
}

function before(c) {
  if (c.state === 'open') {
    if (Date.now() < c.openUntil || c.trial) {
      c.rejected += 1;
      throw new BreakerOpenError(c.name);
    }
    c.trial = true; // half-open: let exactly one call through
  }
  c.calls += 1;
}

function succeeded(c) {
  c.fails = 0;
  c.trial = false;
  c.state = 'closed';
}

function failed(c, opts) {
  c.errors += 1;
  c.fails += 1;
  c.trial = false;
  if (c.state === 'open' || c.fails >= (opts.failures ?? DEFAULTS.failures)) {
    if (c.state !== 'open') console.warn(`[breaker] ${c.name} opened after ${c.fails} failures`);
    c.state = 'open';
    c.openUntil = Date.now() + (opts.openMs ?? DEFAULTS.openMs);
  }
}

/** Runs fn(signal) with a timeout. Errors marked { countsAsFailure: false } (e.g. 4xx) don't trip it. */
async function run(name, fn, timeoutMs = 5000, opts = {}) {
  const c = circuit(name);
  before(c);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      c.timeouts += 1;
      reject(Object.assign(new Error(`${name} timed out after ${timeoutMs} ms`), { status: 504 }));
    }, timeoutMs);
  });
  try {
    const out = await Promise.race([fn(controller.signal), timeout]);
    succeeded(c);
    return out;
  } catch (e) {
    if (e?.countsAsFailure === false) succeeded(c);
    else failed(c, opts);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** fetch() through a breaker. 5xx / 429 count as provider failures; other statuses are returned as-is. */
function guardedFetch(name, url, init = {}, timeoutMs = 5000, opts = {}) {
  return run(
    name,
    async (signal) => {
      const res = await fetch(url, { ...init, signal });
      if (res.status >= 500 || res.status === 429) {
        throw Object.assign(new Error(`${name} responded ${res.status}`), { status: 502, response: res });
      }
      return res;
    },
    timeoutMs,
    opts
  );
}

/** Razorpay SDK call: its 4xx errors (bad request, already paid…) are our problem, not an outage */
function razorpay(fn, timeoutMs = 8000) {
  return run(
    'razorpay',
    () =>
      Promise.resolve(fn()).catch((e) => {
        const code = Number(e?.statusCode || e?.status || 0);
        if (code >= 400 && code < 500 && code !== 429) e.countsAsFailure = false;
        throw e;
      }),
    timeoutMs
  );
}

function stats() {
  return [...circuits.values()].map(({ name, state, fails, calls, errors, rejected, timeouts }) => ({ name, state, fails, calls, errors, rejected, timeouts }));
}

/** Tests only */
function reset() {
  circuits.clear();
}

module.exports = { run, fetch: guardedFetch, razorpay, stats, reset, BreakerOpenError };
