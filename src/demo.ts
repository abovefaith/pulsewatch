import type { MonitorRepository } from './repositories/monitors.ts';
import type { MonitorCreateInput } from './schemas.ts';

const defaults = {
  method: 'GET',
  intervalSeconds: 30,
  timeoutMs: 5000,
  expectedStatus: null,
  failureThreshold: 2,
  tlsMinDays: 14,
  webhookUrl: null,
  paused: false,
} satisfies Partial<MonitorCreateInput>;

/** Public targets that show off every check type, plus one that always fails. */
export const demoMonitors: MonitorCreateInput[] = [
  { ...defaults, name: 'Example.com', url: 'https://example.com' },
  { ...defaults, name: 'GitHub API', url: 'https://api.github.com' },
  { ...defaults, name: 'npm Registry', url: 'https://registry.npmjs.org' },
  { ...defaults, name: 'Node.js Website', url: 'https://nodejs.org', method: 'HEAD' },
  { ...defaults, name: 'GitHub TLS certificate', url: 'tls://github.com', intervalSeconds: 300 },
  { ...defaults, name: 'Cloudflare DNS (TCP 53)', url: 'tcp://1.1.1.1:53' },
  { ...defaults, name: 'nodejs.org DNS', url: 'dns://nodejs.org', intervalSeconds: 60 },
  // Always returns 500, so you can watch an incident open.
  { ...defaults, name: 'Always Failing (demo)', url: 'https://httpbin.org/status/500' },
];

/** Adds any demo monitor whose URL isn't monitored yet. Returns how many were added. */
export function seedDemoMonitors(monitors: MonitorRepository): number {
  const existing = new Set(monitors.list().map((m) => m.url));
  const missing = demoMonitors.filter((input) => !existing.has(input.url));
  for (const input of missing) monitors.create(input);
  return missing.length;
}
