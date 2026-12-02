import { Resolver } from 'node:dns/promises';
import { elapsedMs, type ProbeContext, type ProbeResult } from './types.ts';

/**
 * DNS check: the name must have at least one A or AAAA record.
 * Uses a `Resolver`, which queries DNS servers directly, rather than `dns.lookup`,
 * which goes through the OS (getaddrinfo, /etc/hosts, local caches). That way the
 * check sees what the rest of the internet sees.
 */
export async function probeDns(target: URL, ctx: ProbeContext): Promise<ProbeResult> {
  const resolver = new Resolver({ timeout: ctx.timeoutMs, tries: 1 });
  if (ctx.dnsServers.length > 0) resolver.setServers(ctx.dnsServers);
  const cancel = () => resolver.cancel();
  ctx.signal.addEventListener('abort', cancel, { once: true });

  const started = performance.now();
  try {
    const [v4, v6] = await Promise.allSettled([
      resolver.resolve4(target.hostname),
      resolver.resolve6(target.hostname),
    ]);
    const latencyMs = elapsedMs(started);
    const found = [v4, v6].some((r) => r.status === 'fulfilled' && r.value.length > 0);
    if (found) return { latencyMs, statusCode: null, failure: null };

    // The IPv4 error is the more telling one: NXDOMAIN (ENOTFOUND) beats "no AAAA record".
    if (v4.status === 'rejected') throw v4.reason;
    if (v6.status === 'rejected') throw v6.reason;
    return { latencyMs, statusCode: null, failure: 'No A or AAAA records' };
  } finally {
    ctx.signal.removeEventListener('abort', cancel);
  }
}
