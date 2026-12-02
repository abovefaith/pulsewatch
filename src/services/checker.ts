import type { CheckOutcome, Monitor } from '../types.ts';
import type { TargetGuard } from './target-guard.ts';

export interface CheckerOptions {
  /** SSRF policy applied to the target and to every redirect hop. */
  guard: TargetGuard;
  fetch?: typeof fetch;
  /** Aborts in-flight checks, e.g. during graceful shutdown. */
  signal?: AbortSignal;
}

type CheckedMonitor = Pick<Monitor, 'url' | 'method' | 'timeoutMs' | 'expectedStatus'>;

const USER_AGENT = 'Pulsewatch/1.0 (uptime monitor)';
const MAX_REDIRECTS = 5;

/** Probes a monitor's target once. Never throws: failures become a failed outcome. */
export async function runCheck(
  monitor: CheckedMonitor,
  { guard, fetch: fetchImpl = fetch, signal }: CheckerOptions,
): Promise<CheckOutcome> {
  const timeout = AbortSignal.timeout(monitor.timeoutMs);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;

  try {
    const { status, latencyMs } = await raceAbort(
      probeHttp(monitor, { guard, fetchImpl, signal: combined }),
      combined,
    );
    const ok = isExpectedStatus(status, monitor.expectedStatus);
    return { ok, statusCode: status, latencyMs, error: ok ? null : `Unexpected status ${status}` };
  } catch (error) {
    let message = describeError(error);
    if (timeout.aborted) message = `Timed out after ${monitor.timeoutMs}ms`;
    else if (signal?.aborted) message = 'Check aborted';
    return { ok: false, statusCode: null, latencyMs: null, error: message };
  }
}

/**
 * Redirects are followed by hand instead of with `redirect: 'follow'` so that each
 * hop passes the SSRF guard: otherwise a public URL could 302 to an internal one.
 * Expecting a 3xx status checks the redirect itself, so nothing is followed then.
 */
async function probeHttp(
  monitor: CheckedMonitor,
  deps: { guard: TargetGuard; fetchImpl: typeof fetch; signal: AbortSignal },
): Promise<{ status: number; latencyMs: number }> {
  const followRedirects = !isRedirect(monitor.expectedStatus ?? 0);
  let url = new URL(monitor.url);
  let method = monitor.method;
  let elapsed = 0;

  for (let hop = 0; ; hop++) {
    await deps.guard.assertAllowed(url.hostname);

    const started = performance.now();
    const response = await deps.fetchImpl(url, {
      method,
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept: '*/*' },
      signal: deps.signal,
    });
    // Time-to-headers is the latency we care about; skip downloading the body.
    elapsed += performance.now() - started;
    await response.body?.cancel();

    const location = response.headers.get('location');
    if (!followRedirects || !isRedirect(response.status) || !location) {
      return { status: response.status, latencyMs: Math.round(elapsed * 10) / 10 };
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

/** Rejects as soon as `signal` aborts, even if `promise` is stuck (e.g. in a DNS lookup). */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    // undici wraps network failures as `TypeError: fetch failed` with the real reason in `cause`.
    const cause = error.cause as { code?: string; message?: string } | undefined;
    if (cause?.code) return `${cause.code}: ${cause.message ?? error.message}`;
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && !error.message.includes(code)) {
      return `${code}: ${error.message}`;
    }
    return error.message;
  }
  return String(error);
}
