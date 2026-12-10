import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relayConfigurator } from '../bin/configure.js';

const settings = {
  accountId: '0123456789abcdef0123456789abcdef',
  name: 'my-relay',
  token: 'test-cloudflare-api-token',
  allowedIps: '203.0.113.8,2001:db8::/32',
};
const versions = '/workers/my-relay/versions';
const deployments = '/scripts/my-relay/deployments';
const live = { id: 'existing-deployment', versions: [{ version_id: 'current-version', percentage: 100 }] };
const existing = {
  id: 'current-version',
  number: 12,
  env: {
    ALLOWED_IPS: { type: 'plain_text', text: '203.0.113.7' },
    UPSTREAM_BASE_URL: { type: 'plain_text', text: 'https://api.example.com/v2' },
    PROXY_TOKEN: { type: 'secret_text' },
    UPSTREAM_API_KEY: { type: 'secret_text' },
  },
};
const signal = new AbortController().signal;
const allowlist = { ALLOWED_IPS: { type: 'plain_text', text: settings.allowedIps } };

function cloudflareMock({ latest = existing, active = live, current = active, updated = { id: 'new-version', number: 13 } } = {}) {
  const calls = [];
  let deploymentReads = 0;
  const api = async (target, init) => {
    const url = new URL(target);
    const resource = url.pathname.replace(`/client/v4/accounts/${settings.accountId}/workers`, '') + url.search;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, resource, body });
    assert.equal(url.origin, 'https://api.cloudflare.com');
    assert.equal(init.headers.Authorization, `Bearer ${settings.token}`);
    assert.equal(init.redirect, 'error');
    if (url.pathname.endsWith('/workers/workers') && init.method === 'GET') {
      assert.equal(url.searchParams.get('per_page'), '10');
      assert.equal(url.searchParams.get('order_by'), 'name');
      const page = Number(url.searchParams.get('page'));
      return Response.json({ success: true, result: [{ name: page === 1 ? 'another-worker' : settings.name }],
        result_info: { total_pages: 2 } });
    }
    if (resource === `${versions}?per_page=1` && init.method === 'GET') {
      return Response.json({ success: true, result: [latest] });
    }
    if (resource === `${deployments}?per_page=1` && init.method === 'GET') {
      return Response.json({ success: true, result: { deployments: [deploymentReads++ >= 2 ? current : active] } });
    }
    if (resource === `${versions}/latest?deploy=false` && init.method === 'PATCH') {
      return Response.json({ success: true, result: updated });
    }
    if (resource === deployments && init.method === 'POST') {
      return Response.json({ success: true, result: { id: 'new-deployment' } });
    }
    assert.fail(`Unexpected request ${init.method} ${resource}`);
  };
  return { calls, api };
}

async function update(api, changes = allowlist) {
  const cloudflare = relayConfigurator(settings, signal, api);
  const relay = await cloudflare.getRelay(settings.name);
  return cloudflare.updateRelay(relay, changes);
}

test('configure browses Cloudflare Workers by page', async () => {
  const { api } = cloudflareMock();
  const cloudflare = relayConfigurator(settings, signal, api);
  assert.deepEqual(await cloudflare.listWorkers(1), { names: ['another-worker'], hasNext: true });
  assert.deepEqual(await cloudflare.listWorkers(2), { names: ['my-relay'], hasNext: false });
});

test('configure sends only the replacement allowlist and deploys the resulting version', async () => {
  const { calls, api } = cloudflareMock();
  assert.equal(await update(api), true);
  assert.deepEqual(calls.slice(4), [
    { method: 'PATCH', resource: `${versions}/latest?deploy=false`, body: {
      env: allowlist,
    } },
    { method: 'GET', resource: `${deployments}?per_page=1`, body: undefined },
    { method: 'POST', resource: deployments, body: {
      strategy: 'percentage', versions: [{ version_id: 'new-version', percentage: 100 }],
    } },
  ]);
});

test('configure skips an unchanged allowlist', async () => {
  const { calls, api } = cloudflareMock({ latest: { ...existing, env: {
    ...existing.env, ALLOWED_IPS: { type: 'plain_text', text: settings.allowedIps },
  } } });
  assert.equal(await update(api), false);
  assert.equal(calls.length, 2);
});

test('configure supports a Worker that skips Bearer authentication', async () => {
  const { calls, api } = cloudflareMock({ latest: { ...existing, env: {
    UPSTREAM_BASE_URL: existing.env.UPSTREAM_BASE_URL,
    PROXY_TOKEN: { type: 'secret_text' },
    UPSTREAM_AUTH_MODE: { type: 'plain_text', text: 'none' },
    UPSTREAM_HEADERS: { type: 'secret_text' },
  } } });
  assert.equal(await update(api), true);
  assert.equal(calls.at(-1).method, 'POST');
});

test('configure refuses to activate a staged or split-traffic version', async () => {
  for (const active of [
    { ...live, versions: [{ version_id: 'older-version', percentage: 100 }] },
    { ...live, versions: [{ version_id: 'current-version', percentage: 80 }, { version_id: 'older-version', percentage: 20 }] },
  ]) {
    const { calls, api } = cloudflareMock({ active });
    await assert.rejects(update(api), /must be serving 100%/);
    assert.equal(calls.length, 2);
  }
});

test('configure does not deploy if a new deployment or a competing version appears', async () => {
  for (const scenario of [{ current: { ...live, id: 'other-deployment' } }, { updated: { id: 'new-version', number: 14 } }]) {
    const { calls, api } = cloudflareMock(scenario);
    await assert.rejects(update(api), /changed during the update/);
    assert.equal(calls.some(({ method }) => method === 'POST'), false);
  }
});

test('configure checks the selected Worker for relay bindings before an update', async () => {
  const { calls, api } = cloudflareMock({ latest: { ...existing, env: {} } });
  await assert.rejects(update(api), /missing the relay bindings/);
  assert.equal(calls.some(({ method }) => method !== 'GET'), false);
});

test('configure can update the upstream and remove its old Bearer secret in one version', async () => {
  const { calls, api } = cloudflareMock();
  const changes = {
    UPSTREAM_BASE_URL: { type: 'plain_text', text: 'https://other.example.com/v2' },
    UPSTREAM_API_KEY: null,
    UPSTREAM_AUTH_MODE: { type: 'plain_text', text: 'none' },
    UPSTREAM_HEADERS: { type: 'secret_text', text: '{"x-api-key":"new-key"}' },
  };
  assert.equal(await update(api, changes), true);
  assert.deepEqual(calls.find(({ method }) => method === 'PATCH').body, { env: changes });
});

test('configure conceals secrets that the Cloudflare API echoes in an error', async () => {
  const { api } = cloudflareMock();
  const token = 'replacement-relay-token';
  const rejectPatch = (target, init) => init.method === 'PATCH'
    ? Response.json({ errors: [{ code: 10021, message: `Invalid value ${token}` }], success: false }, { status: 400 })
    : api(target, init);
  await assert.rejects(update(rejectPatch, { PROXY_TOKEN: { type: 'secret_text', text: token } }), (error) => {
    assert.match(error.message, /HTTP 400/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
});
