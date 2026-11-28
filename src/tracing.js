/**
 * OpenTelemetry tracing — loaded before anything else in server.js.
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (e.g. the ADOT / CloudWatch agent collector at
 * http://localhost:4318, which forwards to AWS X-Ray; or Jaeger / Grafana Tempo locally).
 * Auto-instruments HTTP, Express, ioredis, Postgres and outgoing fetch; our request id is put
 * on every span so a trace can be found from a log line.
 *
 * Packages are optional: npm i @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node \
 *   @opentelemetry/exporter-trace-otlp-http @opentelemetry/api
 */
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
let sdk = null;

if (endpoint && process.env.NODE_ENV !== 'test') {
  try {
    const { NodeSDK } = require('@opentelemetry/sdk-node');
    const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');

    sdk = new NodeSDK({
      serviceName: process.env.OTEL_SERVICE_NAME || `pathmitra-api-${process.env.APP_ROLE || 'all'}`,
      traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }),
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-fs': { enabled: false },
          '@opentelemetry/instrumentation-http': {
            ignoreIncomingRequestHook: (req) => req.url === '/health' || req.url === '/metrics',
          },
        }),
      ],
    });
    sdk.start();
    console.log(`[tracing] OpenTelemetry → ${endpoint}`);
  } catch (e) {
    console.warn(`[tracing] OTEL_EXPORTER_OTLP_ENDPOINT is set but tracing could not start (${e.message}). Install the @opentelemetry packages.`);
    sdk = null;
  }
}

/** Express middleware: tag the active span with our request id and user */
function tagRequest(req, res, next) {
  if (sdk) {
    try {
      const span = require('@opentelemetry/api').trace.getActiveSpan();
      if (span) {
        span.setAttribute('pathmitra.request_id', req.id);
        res.on('finish', () => {
          if (req.user?.id) span.setAttribute('enduser.id', req.user.id);
        });
      }
    } catch {
      /* tracing must never break a request */
    }
  }
  next();
}

async function shutdownTracing() {
  if (sdk) await sdk.shutdown().catch(() => {});
}

module.exports = { tagRequest, shutdownTracing, enabled: () => Boolean(sdk) };
