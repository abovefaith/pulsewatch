import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { responseSchemas } from '../src/http/openapi.ts';
import { auth, createTestApp, startSwitchableServer } from './helpers.ts';

const { Monitor, Check, CheckRun, Incident, Stats, Status, Error: ErrorEnvelope } = responseSchemas;

describe('OpenAPI', () => {
  it('serves a 3.1 document whose paths all exist', async () => {
    await using t = await createTestApp();
    const response = await t.app.inject('/openapi.json');
    assert.equal(response.statusCode, 200);
    const spec = response.json();
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.components.schemas.MonitorCreate.properties.url);

    for (const [path, operations] of Object.entries<object>(spec.paths)) {
      for (const method of Object.keys(operations)) {
        const url = path.replace(/\{(\w+)\}/g, ':$1');
        assert.ok(t.app.hasRoute({ method: method.toUpperCase(), url }), `${method} ${path}`);
      }
    }
  });

  it('serves the interactive docs with integrity-checked assets', async () => {
    await using t = await createTestApp();
    const response = await t.app.inject('/docs');
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /integrity="sha384-/);
    assert.match(String(response.headers['content-security-policy']), /cdn\.jsdelivr\.net/);
  });

  // Contract test: real responses must match the documented schemas exactly.
  // The schemas are strict, so an undocumented or missing field fails here.
  it('documents the real response shapes', async () => {
    await using target = await startSwitchableServer(500);
    await using t = await createTestApp();
    const request = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const response = await t.app.inject({
        method,
        url,
        headers: auth,
        ...(payload && { payload }),
      });
      return response.json();
    };

    const created = await request('POST', '/api/monitors', {
      name: 'Contract',
      url: target.url,
      failureThreshold: 1,
    });
    const monitor = Monitor.parse(created.data);
    const base = `/api/monitors/${monitor.id}`;

    const run = CheckRun.parse((await request('POST', `${base}/check`)).data);
    assert.equal(run.incident?.type, 'opened', 'the opened-incident branch is covered too');

    for (const check of (await request('GET', `${base}/checks`)).data) Check.parse(check);
    for (const incident of (await request('GET', `${base}/incidents`)).data) {
      Incident.parse(incident);
    }
    Stats.parse((await request('GET', `${base}/stats?window=1h`)).data);
    Status.parse((await t.app.inject('/api/status')).json());
    ErrorEnvelope.parse(await request('POST', '/api/monitors', { name: '' }));
  });
});
