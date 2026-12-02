import { monitorTypeOf } from '../schemas.ts';
import type { CheckOutcome, Monitor } from '../types.ts';
import { probeDns } from './probes/dns.ts';
import { probeHttp } from './probes/http.ts';
import { probeTcp, probeTls } from './probes/socket.ts';
import type { ProbeContext, ProbeResult } from './probes/types.ts';
import type { TargetGuard } from './target-guard.ts';

export { isExpectedStatus } from './probes/http.ts';

export interface CheckerOptions {
  /** SSRF policy applied to every address a probe connects to. */
  guard: TargetGuard;
  fetch?: typeof fetch;
  /** Aborts in-flight checks, e.g. during graceful shutdown. */
  signal?: AbortSignal;
  dnsServers?: readonly string[];
  tlsCa?: string;
  now?: () => number;
}

export type CheckedMonitor = Pick<Monitor, 'url' | 'method' | 'timeoutMs' | 'expectedStatus'> &
  Partial<Pick<Monitor, 'tlsMinDays'>>;

/** Probes a monitor's target once. Never throws: failures become a failed outcome. */
export async function runCheck(
  monitor: CheckedMonitor,
  options: CheckerOptions,
): Promise<CheckOutcome> {
  const timeout = AbortSignal.timeout(monitor.timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const ctx: ProbeContext = {
    guard: options.guard,
    signal,
    timeoutMs: monitor.timeoutMs,
    fetch: options.fetch ?? fetch,
    dnsServers: options.dnsServers ?? [],
    tlsCa: options.tlsCa,
    now: options.now ?? Date.now,
  };

  try {
    const { latencyMs, statusCode, failure } = await raceAbort(probe(monitor, ctx), signal);
    return { ok: failure === null, statusCode, latencyMs, error: failure };
  } catch (error) {
    let message = describeError(error);
    if (timeout.aborted) message = `Timed out after ${monitor.timeoutMs}ms`;
    else if (options.signal?.aborted) message = 'Check aborted';
    return { ok: false, statusCode: null, latencyMs: null, error: message };
  }
}

function probe(monitor: CheckedMonitor, ctx: ProbeContext): Promise<ProbeResult> {
  const target = new URL(monitor.url);
  switch (monitorTypeOf(monitor.url)) {
    case 'http':
      return probeHttp(target, monitor, ctx);
    case 'tcp':
      return probeTcp(target, ctx);
    case 'tls':
      return probeTls(target, monitor.tlsMinDays ?? 14, ctx);
    case 'dns':
      return probeDns(target, ctx);
  }
}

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
    // Node's socket, TLS and DNS errors carry a code such as ECONNREFUSED or CERT_HAS_EXPIRED.
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && !error.message.includes(code)) {
      return `${code}: ${error.message}`;
    }
    return error.message;
  }
  return String(error);
}
