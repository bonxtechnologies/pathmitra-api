/**
 * Prometheus text metrics without extra dependencies. Numbers are per process; scrape every
 * replica (or let the CloudWatch agent do it) and sum in the dashboard.
 *
 *   http_requests_total{method,route,status}
 *   http_request_duration_seconds_bucket{route,le}   (p95 / p99 per route)
 *   plus event-loop lag, memory, sockets, queue depth, cache hit ratio and breaker state.
 *
 * Requests slower than SLOW_REQUEST_MS are logged with their request id.
 */
const { monitorEventLoopDelay } = require('perf_hooks');

const BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const SLOW_MS = Number(process.env.SLOW_REQUEST_MS) || 1000;

const requests = new Map(); // "method|route|status" → count
const durations = new Map(); // route → { buckets[], sum, count }
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

function routeOf(req) {
  if (req.route?.path) return `${req.baseUrl || ''}${req.route.path}`;
  return req.baseUrl ? `${req.baseUrl}/*` : 'unmatched';
}

function observe(route, sec) {
  let d = durations.get(route);
  if (!d) {
    d = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
    durations.set(route, d);
  }
  BUCKETS.forEach((le, i) => {
    if (sec <= le) d.buckets[i] += 1;
  });
  d.sum += sec;
  d.count += 1;
}

function middleware(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const sec = Number(process.hrtime.bigint() - start) / 1e9;
    const route = routeOf(req);
    const key = `${req.method}|${route}|${res.statusCode}`;
    requests.set(key, (requests.get(key) || 0) + 1);
    observe(route, sec);
    if (sec * 1000 >= SLOW_MS) {
      console.warn(`[slow] ${req.method} ${route} ${res.statusCode} ${Math.round(sec * 1000)}ms rid=${req.id}`);
    }
  });
  next();
}

const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const labels = (o) => `{${Object.entries(o).map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}`;

/** @param {{ sockets?: number, queues?: object, cache?: object, breakers?: object[], dispatch?: object[], outbox?: object, reconciliation?: object }} extra */
function render(extra = {}) {
  const out = [];
  const line = (name, value, l) => out.push(`${name}${l ? labels(l) : ''} ${Number.isFinite(value) ? value : 0}`);
  const head = (name, type, help) => out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);

  head('http_requests_total', 'counter', 'HTTP requests handled');
  for (const [key, n] of requests) {
    const [method, route, status] = key.split('|');
    line('http_requests_total', n, { method, route, status });
  }

  head('http_request_duration_seconds', 'histogram', 'HTTP request latency');
  for (const [route, d] of durations) {
    BUCKETS.forEach((le, i) => line('http_request_duration_seconds_bucket', d.buckets[i], { route, le }));
    line('http_request_duration_seconds_bucket', d.count, { route, le: '+Inf' });
    line('http_request_duration_seconds_sum', Number(d.sum.toFixed(6)), { route });
    line('http_request_duration_seconds_count', d.count, { route });
  }

  head('nodejs_eventloop_lag_p99_seconds', 'gauge', 'Event loop delay, 99th percentile since last scrape');
  line('nodejs_eventloop_lag_p99_seconds', loop.percentile(99) / 1e9);
  loop.reset();

  const mem = process.memoryUsage();
  head('process_resident_memory_bytes', 'gauge', 'Resident memory');
  line('process_resident_memory_bytes', mem.rss);
  head('nodejs_heap_used_bytes', 'gauge', 'V8 heap in use');
  line('nodejs_heap_used_bytes', mem.heapUsed);
  head('process_uptime_seconds', 'gauge', 'Process uptime');
  line('process_uptime_seconds', Math.round(process.uptime()));

  if (extra.sockets != null) {
    head('socketio_connected', 'gauge', 'Open Socket.IO connections on this process');
    line('socketio_connected', extra.sockets);
  }
  if (extra.queues) {
    head('queue_depth', 'gauge', 'Jobs waiting per queue');
    for (const [queue, n] of Object.entries(extra.queues)) line('queue_depth', n, { queue });
  }
  if (extra.cache) {
    head('cache_requests_total', 'counter', 'Cache lookups by result');
    line('cache_requests_total', extra.cache.hits, { result: 'hit' });
    line('cache_requests_total', extra.cache.misses, { result: 'miss' });
  }
  if (extra.dispatch?.length) {
    head('dispatch_searching', 'gauge', 'Rides waiting for a partner, per dispatch zone (last batch)');
    head('dispatch_assigned', 'gauge', 'Rides assigned in the last batch, per zone');
    head('dispatch_batch_seconds', 'gauge', 'Duration of the last batch, per zone');
    for (const z of extra.dispatch) {
      line('dispatch_searching', z.searching, { zone: z.zone });
      line('dispatch_assigned', z.assigned, { zone: z.zone });
      line('dispatch_batch_seconds', z.ms / 1000, { zone: z.zone });
    }
  }
  if (extra.outbox) {
    head('outbox_waiting', 'gauge', 'Outbox events not yet delivered');
    line('outbox_waiting', extra.outbox.waiting);
    head('outbox_dead', 'gauge', 'Outbox events that gave up after retries');
    line('outbox_dead', extra.outbox.dead);
  }
  if (extra.reconciliation) {
    head('reconciliation_issues', 'gauge', 'Issues found by the latest reconciliation run (alert when > 0)');
    line('reconciliation_issues', extra.reconciliation.issueCount, { day: extra.reconciliation.day, status: extra.reconciliation.status });
  }
  if (extra.breakers) {
    head('circuit_open', 'gauge', '1 while an outside provider is cut off');
    head('circuit_calls_total', 'counter', 'Calls to outside providers by outcome');
    for (const b of extra.breakers) {
      line('circuit_open', b.state === 'open' ? 1 : 0, { provider: b.name });
      line('circuit_calls_total', b.calls - b.errors, { provider: b.name, outcome: 'ok' });
      line('circuit_calls_total', b.errors, { provider: b.name, outcome: 'error' });
      line('circuit_calls_total', b.timeouts, { provider: b.name, outcome: 'timeout' });
      line('circuit_calls_total', b.rejected, { provider: b.name, outcome: 'rejected' });
    }
  }
  return `${out.join('\n')}\n`;
}

module.exports = { middleware, render };
