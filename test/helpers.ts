import { createSocket } from 'node:dgram';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { buildApp } from '../src/app.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { type ContextOverrides, closeContext, createContext } from '../src/context.ts';

export const API_KEY = 'test-api-key-0123456789';
export const auth = { authorization: `Bearer ${API_KEY}` };

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    API_KEY,
    DATABASE_PATH: ':memory:',
    LOG_LEVEL: 'silent',
    // Tests point monitors at real servers on 127.0.0.1; SSRF tests turn this back off.
    ALLOW_PRIVATE_TARGETS: 'true',
    ...env,
  });
}

/** A fully wired app on an in-memory database. Dispose with `await using`. */
export async function createTestApp(
  env: Record<string, string> = {},
  overrides: ContextOverrides = {},
) {
  const ctx = createContext(testConfig(env), {
    log: pino({ level: 'silent' }),
    webhookBaseDelayMs: 5,
    ...overrides,
  });
  const app = await buildApp(ctx);
  return {
    ctx,
    app,
    async [Symbol.asyncDispose]() {
      await app.close();
      await closeContext(ctx);
    },
  };
}

export interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A real local HTTP server to act as a monitored target or webhook receiver. */
export async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    handler(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A minimal authoritative DNS server on UDP, enough for Node's resolver: it answers
 * A queries from `records`, returns an empty answer for other types of known names,
 * and NXDOMAIN for unknown names. Point a check at it with `dnsServers: [server.address]`.
 */
export async function startDnsServer(records: Record<string, string[]>) {
  const socket = createSocket('udp4');
  socket.on('message', (query, remote) => {
    // Header (12 bytes), then the question: length-prefixed labels, a zero byte, type, class.
    let offset = 12;
    const labels: string[] = [];
    for (let length = query[offset] ?? 0; length > 0; length = query[offset] ?? 0) {
      labels.push(query.toString('ascii', offset + 1, offset + 1 + length));
      offset += length + 1;
    }
    const questionEnd = offset + 5; // zero byte + qtype + qclass
    const qtype = query.readUInt16BE(offset + 1);
    const addresses = records[labels.join('.').toLowerCase()];
    const answers = qtype === 1 ? (addresses ?? []) : [];

    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2); // same id
    header.writeUInt16BE(addresses ? 0x8180 : 0x8183, 2); // response, NOERROR or NXDOMAIN
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);
    const answerRecords = answers.map((ip) => {
      const record = Buffer.alloc(16);
      record.writeUInt16BE(0xc00c, 0); // name: pointer to the question
      record.writeUInt16BE(1, 2); // type A
      record.writeUInt16BE(1, 4); // class IN
      record.writeUInt32BE(60, 6); // TTL
      record.writeUInt16BE(4, 10);
      for (const [i, octet] of ip.split('.').entries()) record[12 + i] = Number(octet);
      return record;
    });
    const response = Buffer.concat([header, query.subarray(12, questionEnd), ...answerRecords]);
    socket.send(response, remote.port, remote.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();

  return {
    address: `127.0.0.1:${port}`,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    },
  };
}

/** Replies with whatever status the mutable `state.status` currently holds. */
export async function startSwitchableServer(initialStatus = 200) {
  const state = { status: initialStatus };
  const server = await startServer((_req, res) => {
    res.writeHead(state.status).end('ok');
  });
  return Object.assign(server, { state });
}
