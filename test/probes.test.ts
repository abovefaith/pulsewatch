import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer as createTcpServer, type Server } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { type CheckedMonitor, runCheck } from '../src/services/checker.ts';
import { TargetGuard } from '../src/services/target-guard.ts';
import { auth, createTestApp, startDnsServer } from './helpers.ts';

const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, 'fixtures', 'tls', name), 'utf8');
// A test CA and a certificate for localhost / 127.0.0.1, valid until 2126.
const TLS = { ca: fixture('ca.crt'), cert: fixture('server.crt'), key: fixture('server.key') };
const CERT_EXPIRY = Date.parse('2126-11-08T12:17:13Z');

const open = { guard: new TargetGuard({ allowPrivate: true }) };
const monitor = (url: string, extra: Partial<CheckedMonitor> = {}): CheckedMonitor => ({
  url,
  method: 'GET',
  timeoutMs: 1000,
  expectedStatus: null,
  ...extra,
});

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    port,
    async [Symbol.asyncDispose]() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A port that nothing listens on. */
async function closedPort() {
  await using server = await listen(createTcpServer());
  return server.port;
}

describe('TCP checks', () => {
  it('succeeds when the port accepts connections', async () => {
    await using server = await listen(createTcpServer((socket) => socket.end()));
    const outcome = await runCheck(monitor(`tcp://127.0.0.1:${server.port}`), open);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.statusCode, null);
    assert.ok(outcome.latencyMs !== null && outcome.latencyMs >= 0);
  });

  it('fails when the connection is refused', async () => {
    const outcome = await runCheck(monitor(`tcp://127.0.0.1:${await closedPort()}`), open);
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.error), /ECONNREFUSED/);
  });

  it('falls back to the next address, e.g. when localhost resolves to ::1 first', async () => {
    await using server = await listen(createTcpServer((socket) => socket.end()));
    const guard = new TargetGuard({
      allowPrivate: true,
      lookup: async () => [
        { address: '127.0.0.2', family: 4 }, // nothing listens here
        { address: '127.0.0.1', family: 4 },
      ],
    });
    const outcome = await runCheck(monitor(`tcp://service.local:${server.port}`), { guard });
    assert.equal(outcome.ok, true, String(outcome.error));
  });

  it('is subject to SSRF protection', async () => {
    const guard = new TargetGuard({ allowPrivate: false });
    const outcome = await runCheck(monitor('tcp://127.0.0.1:5432'), { guard });
    assert.match(String(outcome.error), /private or reserved/);
  });
});

describe('TLS checks', () => {
  const startTlsServer = () =>
    listen(createTlsServer({ cert: TLS.cert, key: TLS.key }, (socket) => socket.end()));

  it('succeeds with a trusted certificate that is far from expiry', async () => {
    await using server = await startTlsServer();
    const outcome = await runCheck(monitor(`tls://127.0.0.1:${server.port}`), {
      ...open,
      tlsCa: TLS.ca,
    });
    assert.equal(outcome.ok, true, String(outcome.error));
  });

  it('verifies the hostname through SNI while connecting to the approved IP', async () => {
    await using server = await startTlsServer();
    const guard = new TargetGuard({
      allowPrivate: true,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const outcome = await runCheck(monitor(`tls://localhost:${server.port}`), {
      guard,
      tlsCa: TLS.ca,
    });
    assert.equal(outcome.ok, true, String(outcome.error));
  });

  it('fails when the certificate expires within the threshold', async () => {
    await using server = await startTlsServer();
    const outcome = await runCheck(monitor(`tls://127.0.0.1:${server.port}`, { tlsMinDays: 30 }), {
      ...open,
      tlsCa: TLS.ca,
      now: () => CERT_EXPIRY - 10 * 24 * 60 * 60 * 1000,
    });
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.error), /^Certificate expires in 10 days \(2126-11-08\)$/);
    assert.ok(outcome.latencyMs !== null, 'the handshake itself succeeded');
  });

  it('fails when the certificate is not trusted', async () => {
    await using server = await startTlsServer();
    const outcome = await runCheck(monitor(`tls://127.0.0.1:${server.port}`), open);
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.error), /UNABLE_TO_VERIFY_LEAF_SIGNATURE/);
  });

  it('times out when the server never completes the handshake', async () => {
    // Reads the ClientHello but never answers it.
    await using server = await listen(createTcpServer((socket) => socket.resume()));
    const outcome = await runCheck(monitor(`tls://127.0.0.1:${server.port}`, { timeoutMs: 100 }), {
      ...open,
      tlsCa: TLS.ca,
    });
    assert.equal(outcome.error, 'Timed out after 100ms');
  });
});

describe('DNS checks', () => {
  it('succeeds when the name has an A record', async () => {
    await using dns = await startDnsServer({ 'app.example.test': ['203.0.113.10'] });
    const outcome = await runCheck(monitor('dns://app.example.test'), {
      ...open,
      dnsServers: [dns.address],
    });
    assert.equal(outcome.ok, true, String(outcome.error));
  });

  it('fails for a name that does not exist', async () => {
    await using dns = await startDnsServer({});
    const outcome = await runCheck(monitor('dns://missing.example.test'), {
      ...open,
      dnsServers: [dns.address],
    });
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.error), /ENOTFOUND/);
  });

  it('fails when the name exists but has no address records', async () => {
    await using dns = await startDnsServer({ 'empty.example.test': [] });
    const outcome = await runCheck(monitor('dns://empty.example.test'), {
      ...open,
      dnsServers: [dns.address],
    });
    assert.equal(outcome.ok, false);
    assert.match(String(outcome.error), /ENODATA/);
  });
});

describe('monitor types in the API', () => {
  const create = async (t: Awaited<ReturnType<typeof createTestApp>>, payload: object) =>
    t.app.inject({ method: 'POST', url: '/api/monitors', headers: auth, payload });

  it('derives the type from the URL scheme', async () => {
    await using t = await createTestApp();
    for (const [url, type] of [
      ['https://example.com', 'http'],
      ['tcp://db.example.com:5432', 'tcp'],
      ['tls://example.com', 'tls'],
      ['dns://example.com', 'dns'],
    ]) {
      const response = await create(t, { name: type, url });
      assert.equal(response.statusCode, 201, response.body);
      assert.equal(response.json().data.type, type);
      assert.equal(response.json().data.tlsMinDays, 14);
    }
  });

  it('enforces the rules of each type', async () => {
    await using t = await createTestApp();
    const cases = [
      [{ url: 'tcp://db.example.com' }, 'url'], // no port
      [{ url: 'tls://example.com', expectedStatus: 200 }, 'expectedStatus'],
      [{ url: 'dns://example.com', method: 'POST' }, 'method'],
      [{ url: 'ftp://example.com' }, 'url'],
    ] as const;
    for (const [fields, path] of cases) {
      const response = await create(t, { name: 'Bad', ...fields });
      assert.equal(response.statusCode, 400, JSON.stringify(fields));
      assert.deepEqual(
        response.json().error.details.map((d: { path: string }) => d.path),
        [path],
      );
    }
  });

  it('validates the merged monitor on PATCH', async () => {
    await using t = await createTestApp();
    const { data } = (
      await create(t, { name: 'Web', url: 'https://example.com', expectedStatus: 200 })
    ).json();
    const response = await t.app.inject({
      method: 'PATCH',
      url: `/api/monitors/${data.id}`,
      headers: auth,
      payload: { url: 'tcp://example.com:443' },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.details[0].path, 'expectedStatus');
  });

  it('lets DNS monitors watch names that resolve privately', async () => {
    await using t = await createTestApp({ ALLOW_PRIVATE_TARGETS: 'false' });
    const response = await create(t, { name: 'Intranet name', url: 'dns://localhost' });
    assert.equal(response.statusCode, 201, 'DNS checks never connect to the target');
  });
});
