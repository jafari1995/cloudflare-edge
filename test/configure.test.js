import assert from 'node:assert/strict';
import { test } from 'node:test';
import { updateAllowlist } from '../bin/configure.js';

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
    PROXY_TOKEN: { type: 'secret_text' },
    UPSTREAM_API_KEY: { type: 'secret_text' },
  },
};
const signal = new AbortController().signal;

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
    if (resource === `${versions}?per_page=1` && init.method === 'GET') {
      return Response.json({ success: true, result: [latest] });
    }
    if (resource === `${deployments}?per_page=1` && init.method === 'GET') {
      return Response.json({ success: true, result: { deployments: [deploymentReads++ ? current : active] } });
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

test('configure sends only the replacement allowlist and deploys the resulting version', async () => {
  const { calls, api } = cloudflareMock();
  assert.equal(await updateAllowlist(settings, signal, api), true);
  assert.deepEqual(calls.slice(2), [
    { method: 'PATCH', resource: `${versions}/latest?deploy=false`, body: {
      env: { ALLOWED_IPS: { type: 'plain_text', text: settings.allowedIps } },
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
  assert.equal(await updateAllowlist(settings, signal, api), false);
  assert.equal(calls.length, 2);
});

test('configure supports a Worker that skips Bearer authentication', async () => {
  const { calls, api } = cloudflareMock({ latest: { ...existing, env: {
    PROXY_TOKEN: { type: 'secret_text' },
    UPSTREAM_AUTH_MODE: { type: 'plain_text', text: 'none' },
    UPSTREAM_HEADERS: { type: 'secret_text' },
  } } });
  assert.equal(await updateAllowlist(settings, signal, api), true);
  assert.equal(calls.at(-1).method, 'POST');
});

test('configure refuses to activate a staged or split-traffic version', async () => {
  for (const active of [
    { ...live, versions: [{ version_id: 'older-version', percentage: 100 }] },
    { ...live, versions: [{ version_id: 'current-version', percentage: 80 }, { version_id: 'older-version', percentage: 20 }] },
  ]) {
    const { calls, api } = cloudflareMock({ active });
    await assert.rejects(updateAllowlist(settings, signal, api), /must be serving 100%/);
    assert.equal(calls.length, 2);
  }
});

test('configure does not deploy if a new deployment or a competing version appears', async () => {
  for (const scenario of [{ current: { ...live, id: 'other-deployment' } }, { updated: { id: 'new-version', number: 14 } }]) {
    const { calls, api } = cloudflareMock(scenario);
    await assert.rejects(updateAllowlist(settings, signal, api), /changed during the update/);
    assert.equal(calls.some(({ method }) => method === 'POST'), false);
  }
});
