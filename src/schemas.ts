import { z } from 'zod';
import type { MonitorType } from './types.ts';

/** The URL scheme selects the kind of check, so type and target can never disagree. */
const SCHEME_TYPES: Record<string, MonitorType> = {
  'http:': 'http',
  'https:': 'http',
  'tcp:': 'tcp',
  'tls:': 'tls',
  'dns:': 'dns',
};

export const MONITOR_TYPES = ['http', 'tcp', 'tls', 'dns'] as const satisfies MonitorType[];

export function monitorTypeOf(url: string): MonitorType {
  const type = SCHEME_TYPES[new URL(url).protocol];
  if (!type) throw new Error(`Unsupported monitor URL scheme: ${url}`);
  return type;
}

const httpUrl = z.url({ protocol: /^https?$/, error: 'must be a valid http(s) URL' });
const targetUrl = z
  .url({
    protocol: /^(https?|tcp|tls|dns)$/,
    error: 'must be a URL with scheme http(s), tcp, tls or dns',
  })
  .meta({
    description: 'What to check. The scheme selects the type of check.',
    examples: [
      'https://api.example.com/health',
      'tcp://db.example.com:5432',
      'tls://example.com',
      'dns://example.com',
    ],
  });

// Field rules are shared; defaults only apply on create so PATCH stays a true partial update.
const monitorFields = {
  name: z.string().trim().min(1).max(100),
  url: targetUrl,
  method: z.enum(['GET', 'HEAD', 'POST']),
  intervalSeconds: z.number().int().min(5).max(86_400),
  timeoutMs: z.number().int().min(100).max(30_000),
  expectedStatus: z.number().int().min(100).max(599).nullable(),
  failureThreshold: z.number().int().min(1).max(10),
  tlsMinDays: z.number().int().min(1).max(365),
  webhookUrl: httpUrl.nullable(),
  paused: z.boolean(),
};

type MonitorFields = { [K in keyof typeof monitorFields]: z.output<(typeof monitorFields)[K]> };

/** Rules that span several fields. Applied on create and to the merged result of a PATCH. */
function crossFieldRules(monitor: MonitorFields, ctx: z.RefinementCtx): void {
  // Field-level rules report a bad URL; refinements can still run after such an issue.
  const url = URL.parse(monitor.url);
  const type = url && SCHEME_TYPES[url.protocol];
  if (!url || !type) return;
  const issue = (path: keyof MonitorFields, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message, input: monitor[path] });

  if (!url.hostname) issue('url', 'must include a host');
  if (type === 'tcp' && !url.port) issue('url', 'tcp targets need a port, e.g. tcp://db:5432');
  if (type !== 'http') {
    if (monitor.method !== 'GET') issue('method', 'only applies to http(s) monitors');
    if (monitor.expectedStatus !== null) {
      issue('expectedStatus', 'only applies to http(s) monitors');
    }
  }
}

export const monitorCreateSchema = z
  .strictObject({
    name: monitorFields.name,
    url: monitorFields.url,
    method: monitorFields.method.default('GET'),
    intervalSeconds: monitorFields.intervalSeconds.default(60),
    timeoutMs: monitorFields.timeoutMs.default(5000),
    expectedStatus: monitorFields.expectedStatus.default(null),
    failureThreshold: monitorFields.failureThreshold.default(3),
    tlsMinDays: monitorFields.tlsMinDays.default(14),
    webhookUrl: monitorFields.webhookUrl.default(null),
    paused: monitorFields.paused.default(false),
  })
  .superRefine(crossFieldRules);

export const monitorUpdateSchema = z
  .strictObject(monitorFields)
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'at least one field is required');

/** A complete monitor, used to validate an existing monitor with a PATCH applied. */
export const monitorSchema = z.strictObject(monitorFields).superRefine(crossFieldRules);

export const idParamsSchema = z.object({ id: z.uuid() });

export const checksQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  before: z.coerce.number().int().positive().optional(),
});

export const statsWindows = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
} as const;

export const statsQuerySchema = z.object({
  window: z.enum(Object.keys(statsWindows) as [keyof typeof statsWindows]).default('24h'),
});

export type MonitorCreateInput = z.infer<typeof monitorCreateSchema>;
export type MonitorUpdateInput = z.infer<typeof monitorUpdateSchema>;
