import type { Monitor } from '../../types.ts';
import { elapsedMs, type ProbeContext, type ProbeResult } from './types.ts';

const USER_AGENT = 'Pulsewatch/1.0 (uptime monitor)';
const MAX_REDIRECTS = 5;

export type HttpTarget = Pick<Monitor, 'method' | 'expectedStatus'>;

/**
 * Redirects are followed by hand instead of with `redirect: 'follow'` so that each
 * hop passes the SSRF guard: otherwise a public URL could 302 to an internal one.
 * Expecting a 3xx status checks the redirect itself, so nothing is followed then.
 */
export async function probeHttp(
  target: URL,
  monitor: HttpTarget,
  ctx: ProbeContext,
): Promise<ProbeResult> {
  const followRedirects = !isRedirect(monitor.expectedStatus ?? 0);
  let url = target;
  let method = monitor.method;
  let latencyMs = 0;

  for (let hop = 0; ; hop++) {
    await ctx.guard.assertAllowed(url.hostname);

    const started = performance.now();
    const response = await ctx.fetch(url, {
      method,
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept: '*/*' },
      signal: ctx.signal,
    });
    // Time-to-headers is the latency we care about; skip downloading the body.
    latencyMs += elapsedMs(started);
    await response.body?.cancel();

    const location = response.headers.get('location');
    if (!followRedirects || !isRedirect(response.status) || !location) {
      const { status } = response;
      const ok = isExpectedStatus(status, monitor.expectedStatus);
      return {
        latencyMs: Math.round(latencyMs * 10) / 10,
        statusCode: status,
        failure: ok ? null : `Unexpected status ${status}`,
      };
    }
    if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);

    url = new URL(location, url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Redirected to unsupported protocol ${url.protocol}`);
    }
    // Same rule as browsers: 303 (and 301/302 after a POST) continue as GET.
    if (response.status === 303 || (method === 'POST' && response.status < 303)) method = 'GET';
  }
}

export function isExpectedStatus(status: number, expected: number | null): boolean {
  return expected === null ? status >= 200 && status < 400 : status === expected;
}

const isRedirect = (status: number) => status >= 300 && status < 400 && status !== 304;
