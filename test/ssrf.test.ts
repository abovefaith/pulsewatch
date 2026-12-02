import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isPublicAddress } from '../src/lib/ip-policy.ts';
import { runCheck } from '../src/services/checker.ts';
import { BlockedTargetError, TargetGuard } from '../src/services/target-guard.ts';
import { auth, createTestApp, startServer } from './helpers.ts';

const BLOCKING = { ALLOW_PRIVATE_TARGETS: 'false' };

const monitorInput = {
  name: 'Target',
  url: 'https://example.com',
  method: 'GET',
  intervalSeconds: 60,
  timeoutMs: 1000,
  expectedStatus: null,
  failureThreshold: 1,
  tlsMinDays: 14,
  webhookUrl: null,
  paused: false,
} as const;

describe('isPublicAddress', () => {
  it('blocks loopback, private, link-local and reserved ranges', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254', // cloud metadata
      '100.64.0.1',
      '0.0.0.0',
      '255.255.255.255',
      '::1',
      '::',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1', // IPv4-mapped IPv6
      '::ffff:a9fe:a9fe', // 169.254.169.254 written as hex
      'not-an-ip',
    ]) {
      assert.equal(isPublicAddress(address), false, address);
    }
  });

  it('allows public addresses', () => {
    for (const address of ['93.184.215.14', '1.1.1.1', '2606:4700:4700::1111']) {
      assert.equal(isPublicAddress(address), true, address);
    }
  });
});

describe('TargetGuard', () => {
  const withRecords = (records: Record<string, string[]>) =>
    new TargetGuard({
      allowPrivate: false,
      lookup: async (host) => (records[host] ?? []).map((address) => ({ address, family: 4 })),
    });

  it('checks resolved addresses, not just the hostname', async () => {
    const guard = withRecords({ 'innocent.example': ['10.0.0.5'] });
    await assert.rejects(guard.resolve('innocent.example'), BlockedTargetError);
  });

  it('rejects a name if any of its records is private', async () => {
    const guard = withRecords({ 'mixed.example': ['93.184.215.14', '127.0.0.1'] });
    await assert.rejects(guard.resolve('mixed.example'), /127\.0\.0\.1/);
  });

  it('understands bracketed IPv6 literals from URLs', async () => {
    const guard = withRecords({});
    await assert.rejects(guard.resolve('[::1]'), BlockedTargetError);
    assert.equal((await guard.resolve('[2606:4700:4700::1111]'))[0]?.family, 6);
  });

  it('reports blocked targets, but not DNS failures, when validating', async () => {
    const guard = withRecords({ 'public.example': ['93.184.215.14'] });
    assert.equal(await guard.reasonBlocked('https://public.example/health'), null);
    assert.equal(await guard.reasonBlocked('https://does-not-resolve.example'), null);
    assert.match(String(await guard.reasonBlocked('http://169.254.169.254/')), /private/);
  });

  it('does nothing when private targets are allowed', async () => {
    const guard = new TargetGuard({ allowPrivate: true });
    assert.equal(await guard.reasonBlocked('http://127.0.0.1:8080'), null);
  });
});

describe('SSRF protection', () => {
  it('rejects monitors and webhooks that point at internal addresses', async () => {
    await using t = await createTestApp(BLOCKING);

    const response = await t.app.inject({
      method: 'POST',
      url: '/api/monitors',
      headers: auth,
      payload: {
        name: 'Metadata',
        url: 'http://169.254.169.254/latest/meta-data/',
        webhookUrl: 'http://localhost:9000/hook',
      },
    });

    assert.equal(response.statusCode, 400);
    const { error } = response.json();
    assert.equal(error.code, 'validation_failed');
    assert.deepEqual(
      error.details.map((d: { path: string }) => d.path),
      ['url', 'webhookUrl'],
    );
  });

  it('also validates the merged result of a PATCH', async () => {
    await using t = await createTestApp(BLOCKING);
    const monitor = t.ctx.monitors.create(monitorInput);

    const response = await t.app.inject({
      method: 'PATCH',
      url: `/api/monitors/${monitor.id}`,
      headers: auth,
      payload: { url: 'http://[::1]:8080/admin' },
    });
    assert.equal(response.statusCode, 400);
  });

  it('blocks private targets at check time and never delivers to private webhooks', async () => {
    await using receiver = await startServer((_req, res) => res.writeHead(200).end());
    await using t = await createTestApp(BLOCKING);
    // Saved directly, as if DNS had changed after the API validated it.
    const monitor = t.ctx.monitors.create({
      ...monitorInput,
      url: 'http://127.0.0.1:1/',
      webhookUrl: `${receiver.url}/hook`,
    });

    const { check, incident } = await t.ctx.runner.run(monitor);
    await t.ctx.notifier.flush();

    assert.equal(check.ok, false);
    assert.match(String(check.error), /private or reserved/);
    assert.equal(incident?.type, 'opened');
    assert.equal(receiver.requests.length, 0, 'webhook must not reach a private address');
  });

  it('checks every redirect hop', async () => {
    await using target = await startServer((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/internal' }).end();
    });
    // Pretend "localhost" is public so the first hop is allowed and reaches the real server.
    const guard = new TargetGuard({
      allowPrivate: false,
      lookup: async () => [{ address: '93.184.215.14', family: 4 }],
    });
    const url = target.url.replace('127.0.0.1', 'localhost');

    const outcome = await runCheck(
      { url, method: 'GET', timeoutMs: 2000, expectedStatus: null },
      { guard },
    );

    assert.equal(target.requests.length, 1);
    assert.match(String(outcome.error), /127\.0\.0\.1 is a private or reserved address/);
  });
});
