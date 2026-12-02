import { z } from 'zod';
import packageJson from '../../package.json' with { type: 'json' };
import {
  MONITOR_TYPES,
  monitorCreateSchema,
  monitorUpdateSchema,
  statsWindows,
} from '../schemas.ts';

/*
 * Request schemas are the same Zod schemas that validate requests, so the spec cannot
 * drift from the validation. Response schemas are written out here and kept honest
 * by a contract test that parses real API responses with them (test/openapi.test.ts).
 * OpenAPI 3.1 uses JSON Schema 2020-12, which is exactly what `z.toJSONSchema` emits.
 */

const timestamp = z.iso.datetime();

const Check = z.strictObject({
  id: z.int(),
  monitorId: z.uuid(),
  checkedAt: timestamp,
  ok: z.boolean(),
  statusCode: z.int().nullable().meta({ description: 'HTTP status; null for other types' }),
  latencyMs: z.number().nullable(),
  error: z.string().nullable(),
});

const Incident = z.strictObject({
  id: z.int(),
  monitorId: z.uuid(),
  startedAt: timestamp,
  resolvedAt: timestamp.nullable(),
  cause: z.string(),
  durationSeconds: z.int().nullable(),
});

export const responseSchemas = {
  Check,
  Incident,
  CheckRun: z.strictObject({
    check: Check,
    incident: Incident.extend({ type: z.enum(['opened', 'resolved']) })
      .nullable()
      .meta({ description: 'The incident this check opened or resolved, if any' }),
  }),
  Monitor: z.strictObject({
    id: z.uuid(),
    type: z.enum(MONITOR_TYPES),
    name: z.string(),
    url: z.string(),
    method: z.enum(['GET', 'HEAD', 'POST']),
    intervalSeconds: z.int(),
    timeoutMs: z.int(),
    expectedStatus: z.int().nullable(),
    failureThreshold: z.int(),
    tlsMinDays: z.int(),
    webhookUrl: z.string().nullable(),
    paused: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  Stats: z.strictObject({
    window: z.enum(Object.keys(statsWindows) as [keyof typeof statsWindows]),
    windowStart: timestamp,
    totalChecks: z.int(),
    successfulChecks: z.int(),
    uptimePercent: z.number().nullable(),
    avgLatencyMs: z.number().nullable(),
    p95LatencyMs: z.number().nullable(),
  }),
  Status: z.strictObject({
    overall: z.enum(['operational', 'degraded', 'outage']),
    generatedAt: timestamp,
    monitors: z.array(
      z.strictObject({
        id: z.uuid(),
        name: z.string(),
        type: z.enum(MONITOR_TYPES),
        state: z.enum(['up', 'degraded', 'down', 'paused', 'pending']),
        intervalSeconds: z.int(),
        uptime24h: z.number().nullable(),
        latencyMs: z.number().nullable(),
        lastCheckedAt: timestamp.nullable(),
        openIncident: z.strictObject({ cause: z.string(), startedAt: timestamp }).nullable(),
        recent: z.array(
          z.strictObject({
            ok: z.boolean(),
            latencyMs: z.number().nullable(),
            checkedAt: timestamp,
          }),
        ),
      }),
    ),
  }),
  Error: z.strictObject({
    error: z.strictObject({
      code: z.string(),
      message: z.string(),
      details: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
    }),
  }),
};

type SchemaName = keyof typeof responseSchemas | 'MonitorCreate' | 'MonitorUpdate';

function jsonSchema(schema: z.ZodType, io: 'input' | 'output') {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: 'any' });
  return rest;
}

const ref = (name: SchemaName) => ({ $ref: `#/components/schemas/${name}` });
const json = (description: string, schema: object) => ({
  description,
  content: { 'application/json': { schema } },
});
const data = (schema: object) => ({
  type: 'object',
  required: ['data'],
  properties: { data: schema },
});
const listOf = (name: SchemaName) => data({ type: 'array', items: ref(name) });

const errors = {
  validation: json('Validation failed', ref('Error')),
  unauthorized: json('Missing or wrong API key', ref('Error')),
  notFound: json('Monitor not found', ref('Error')),
  rateLimited: json('Rate limit exceeded', ref('Error')),
};
const idParam = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};

/** An authenticated operation on /api/monitors, with the error responses they all share. */
function authed(operation: {
  summary: string;
  parameters?: object[];
  requestBody?: object;
  responses: Record<string, object>;
}) {
  return {
    tags: ['Monitors'],
    security: [{ bearer: [] }, { apiKey: [] }],
    ...operation,
    responses: {
      ...operation.responses,
      400: errors.validation,
      401: errors.unauthorized,
      429: errors.rateLimited,
    },
  };
}

export function buildOpenApiDocument() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Pulsewatch API',
      version: packageJson.version,
      description:
        'Uptime monitoring: HTTP, TCP, TLS and DNS checks, incident detection and signed ' +
        'webhooks. Monitor endpoints need an API key; the status endpoints are public.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    tags: [
      { name: 'Monitors', description: 'Manage monitors and read their history (API key)' },
      { name: 'Public', description: 'Status page data, live events and operations endpoints' },
    ],
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'The API_KEY value' },
        apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      schemas: {
        ...Object.fromEntries(
          Object.entries(responseSchemas).map(([name, schema]) => [
            name,
            jsonSchema(schema, 'output'),
          ]),
        ),
        MonitorCreate: jsonSchema(monitorCreateSchema, 'input'),
        MonitorUpdate: jsonSchema(monitorUpdateSchema, 'input'),
      },
    },
    paths: {
      '/api/monitors': {
        get: authed({
          summary: 'List monitors',
          responses: { 200: json('All monitors', listOf('Monitor')) },
        }),
        post: authed({
          summary: 'Create a monitor',
          requestBody: { required: true, ...json('The new monitor', ref('MonitorCreate')) },
          responses: { 201: json('Created', data(ref('Monitor'))) },
        }),
      },
      '/api/monitors/{id}': {
        get: authed({
          summary: 'Get a monitor',
          parameters: [idParam],
          responses: { 200: json('The monitor', data(ref('Monitor'))), 404: errors.notFound },
        }),
        patch: authed({
          summary: 'Update some fields of a monitor',
          parameters: [idParam],
          requestBody: { required: true, ...json('Fields to change', ref('MonitorUpdate')) },
          responses: { 200: json('Updated', data(ref('Monitor'))), 404: errors.notFound },
        }),
        delete: authed({
          summary: 'Delete a monitor and its history',
          parameters: [idParam],
          responses: { 204: { description: 'Deleted' }, 404: errors.notFound },
        }),
      },
      '/api/monitors/{id}/check': {
        post: authed({
          summary: 'Run a check now',
          parameters: [idParam],
          responses: {
            200: json('The check, and the incident it opened or resolved', data(ref('CheckRun'))),
            404: errors.notFound,
          },
        }),
      },
      '/api/monitors/{id}/checks': {
        get: authed({
          summary: 'Check history, newest first (cursor pagination)',
          parameters: [
            idParam,
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
            },
            {
              name: 'before',
              in: 'query',
              description: 'The `nextCursor` of the previous page',
              schema: { type: 'integer', minimum: 1 },
            },
          ],
          responses: {
            200: json('A page of checks', {
              type: 'object',
              required: ['data', 'nextCursor'],
              properties: {
                data: { type: 'array', items: ref('Check') },
                nextCursor: { type: ['integer', 'null'] },
              },
            }),
            404: errors.notFound,
          },
        }),
      },
      '/api/monitors/{id}/stats': {
        get: authed({
          summary: 'Uptime and latency over a time window',
          parameters: [
            idParam,
            {
              name: 'window',
              in: 'query',
              schema: { enum: Object.keys(statsWindows), default: '24h' },
            },
          ],
          responses: { 200: json('Statistics', data(ref('Stats'))), 404: errors.notFound },
        }),
      },
      '/api/monitors/{id}/incidents': {
        get: authed({
          summary: 'Incident history, newest first',
          parameters: [idParam],
          responses: { 200: json('Incidents', listOf('Incident')), 404: errors.notFound },
        }),
      },
      '/api/status': {
        get: {
          tags: ['Public'],
          summary: 'Public status summary (never includes target or webhook URLs)',
          responses: { 200: json('Current status', ref('Status')), 429: errors.rateLimited },
        },
      },
      '/api/events': {
        get: {
          tags: ['Public'],
          summary: 'Live check and incident events (Server-Sent Events)',
          responses: {
            200: {
              description: 'An endless `text/event-stream` of `check` and `incident` events',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/health/live': {
        get: {
          tags: ['Public'],
          summary: 'Liveness probe',
          responses: { 200: { description: 'The process is running' } },
        },
      },
      '/health/ready': {
        get: {
          tags: ['Public'],
          summary: 'Readiness probe (database and scheduler)',
          responses: {
            200: { description: 'Ready to serve traffic' },
            503: { description: 'The database is unavailable' },
          },
        },
      },
      '/metrics': {
        get: {
          tags: ['Public'],
          summary: 'Prometheus metrics',
          responses: {
            200: {
              description: 'Prometheus text exposition format',
              content: { 'text/plain': { schema: { type: 'string' } } },
            },
          },
        },
      },
    },
  };
}
