import type { TargetGuard } from '../target-guard.ts';

/** What every probe reports. `failure` is null when the target is healthy. */
export interface ProbeResult {
  latencyMs: number;
  statusCode: number | null;
  failure: string | null;
}

export interface ProbeContext {
  guard: TargetGuard;
  /** Fires on timeout or shutdown. Probes must release sockets when it does. */
  signal: AbortSignal;
  timeoutMs: number;
  fetch: typeof fetch;
  /** Resolvers for DNS checks; empty means the system's configured servers. */
  dnsServers: readonly string[];
  /** Extra trusted CA certificate (PEM) for TLS checks, e.g. an internal CA. */
  tlsCa: string | undefined;
  now: () => number;
}

export const elapsedMs = (started: number) => Math.round((performance.now() - started) * 10) / 10;
