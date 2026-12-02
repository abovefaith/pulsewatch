import type { LookupAddress } from 'node:dns';
import { once } from 'node:events';
import { isIP, type Socket, connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { elapsedMs, type ProbeContext, type ProbeResult } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** TCP check: can a connection be opened? Latency is the time to complete the handshake. */
export async function probeTcp(target: URL, ctx: ProbeContext): Promise<ProbeResult> {
  // Connect to the exact addresses the guard approved, so DNS can't be swapped in between.
  const addresses = await ctx.guard.resolve(target.hostname);
  const port = Number(target.port);
  const started = performance.now();
  const socket = await connectFirst(
    addresses,
    (host) => tcpConnect({ host, port }),
    'connect',
    ctx.signal,
  );
  socket.destroy();
  return { latencyMs: elapsedMs(started), statusCode: null, failure: null };
}

/**
 * TLS check: the handshake must succeed with a trusted certificate that matches the
 * hostname, and the certificate must stay valid for at least `minDays` more days.
 * Expiring certificates are a common cause of outages that HTTP checks only catch
 * once it is already too late.
 */
export async function probeTls(
  target: URL,
  minDays: number,
  ctx: ProbeContext,
): Promise<ProbeResult> {
  const hostname = target.hostname.replace(/^\[(.*)\]$/, '$1');
  const addresses = await ctx.guard.resolve(hostname);
  const port = Number(target.port || 443);
  const started = performance.now();
  const socket = await connectFirst(
    addresses,
    (host) =>
      tlsConnect({
        host,
        port,
        // SNI and certificate verification use the name; the socket uses the approved IP.
        ...(isIP(hostname) === 0 && { servername: hostname }),
        ...(ctx.tlsCa && { ca: ctx.tlsCa }),
        rejectUnauthorized: true,
      }),
    'secureConnect',
    ctx.signal,
  );
  const latencyMs = elapsedMs(started);
  const certificate = socket.getPeerCertificate();
  socket.destroy();

  const expiresAt = Date.parse(certificate.valid_to);
  const daysLeft = Math.floor((expiresAt - ctx.now()) / DAY_MS);
  const expiry = new Date(expiresAt).toISOString().slice(0, 10);
  return {
    latencyMs,
    statusCode: null,
    failure: daysLeft < minDays ? `Certificate expires in ${daysLeft} days (${expiry})` : null,
  };
}

/**
 * Tries each address in order until one connects, so `localhost` → [::1, 127.0.0.1]
 * still works for a service that only listens on IPv4. Throws the last error.
 */
async function connectFirst<S extends Socket>(
  addresses: LookupAddress[],
  open: (address: string) => S,
  readyEvent: 'connect' | 'secureConnect',
  signal: AbortSignal,
): Promise<S> {
  let lastError: unknown;
  for (const { address } of addresses) {
    const socket = open(address);
    try {
      await waitFor(socket, readyEvent, signal);
      return socket;
    } catch (error) {
      socket.destroy();
      if (signal.aborted) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/** Resolves on `event`, rejects on a socket error, and destroys the socket on abort. */
async function waitFor(socket: Socket, event: string, signal: AbortSignal): Promise<void> {
  const onAbort = () => socket.destroy(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await once(socket, event);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
