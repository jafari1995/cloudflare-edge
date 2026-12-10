import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleRequest } from '../src/handler.js';
import {
  MAX_BODY_BYTES,
  buildUpstreamUrl,
  contentLengthExceeds,
  copyRequestHeaders,
  copyResponseHeaders,
  ipAllowed,
  normalizeApiPath,
  parseAllowedIps,
  timingSafeEqual,
} from '../src/relay.js';

const TOKEN = 'test-proxy-token-value';
const baseEnv = {
  PROXY_TOKEN: TOKEN,
  UPSTREAM_API_KEY: 'sk_test_upstream_key',
  UPSTREAM_BASE_URL: 'https://api.example.com/api/v1',
  ALLOWED_IPS: '203.0.113.10',
};

function apiRequest(path, { method = 'GET', headers = {}, body } = {}) {
  return new Request(`https://gw.example${path}`, {
    method,
    headers: { 'X-Proxy-Token': TOKEN, 'CF-Connecting-IP': baseEnv.ALLOWED_IPS, ...headers },
    body,
    duplex: body instanceof ReadableStream ? 'half' : undefined,
  });
}

test('normalizeApiPath accepts the API prefix and preserves safe path bytes', () => {
  assert.equal(normalizeApiPath('/api/v1').path, '/api/v1');
  assert.equal(normalizeApiPath('/api/v1/').path, '/api/v1/');
  assert.equal(normalizeApiPath('/api/v1/accounts').path, '/api/v1/accounts');
  assert.equal(normalizeApiPath('/api/v1/resources//x%20y/').path, '/api/v1/resources//x%20y/');
  assert.equal(normalizeApiPath('//api/v1/accounts').code, 'not_found');
});

test('normalizeApiPath rejects traversal and encoded slashes', () => {
  assert.equal(normalizeApiPath('/api/v1/../secret').ok, false);
  assert.equal(normalizeApiPath('/api/v1/%2e%2e/secret').ok, false);
  assert.equal(normalizeApiPath('/api/v1/%2e%2e%2fsecret').ok, false);
  assert.equal(normalizeApiPath('/api/v1/foo%2fbar').ok, false);
  assert.equal(normalizeApiPath('/api/v1/foo%2Fbar').ok, false);
  assert.equal(normalizeApiPath('/api/v1/foo%5cbar').ok, false);
  assert.equal(normalizeApiPath('/etc/passwd').code, 'not_found');
  assert.equal(normalizeApiPath('/api/v1/%2e%2e/%2e%2e/etc/passwd').ok, false);
});

test('normalizeApiPath rejects relative path segments and reserved path characters', () => {
  for (const component of ['.', '..', 'name?', 'name#', 'name%09', '%252f']) {
    assert.equal(normalizeApiPath(`/api/v1/accounts/${component}/instagram/business-discovery`).code, 'bad_request');
  }
});

test('buildUpstreamUrl preserves the query string without re-encoding it', () => {
  const search = '?platform=instagram&status=connected&q=a%20b&flag';
  assert.equal(
    buildUpstreamUrl('https://api.example.com/v2/', '/api/v1/accounts', search),
    `https://api.example.com/v2/accounts${search}`,
  );
});

test('contentLengthExceeds honors the historical 10 MiB cap', () => {
  assert.equal(MAX_BODY_BYTES, 10 * 1024 * 1024);
  assert.equal(contentLengthExceeds(new Headers({ 'content-length': String(MAX_BODY_BYTES) })), false);
  assert.equal(contentLengthExceeds(new Headers({ 'content-length': String(MAX_BODY_BYTES + 1) })), true);
  assert.equal(contentLengthExceeds(new Headers()), false);
});

test('ipAllowed supports IPv4 and IPv6 addresses and CIDRs', () => {
  const ranges = parseAllowedIps('203.0.113.10, 198.51.100.0/24, 2001:db8::1, 2001:db8:2::/48');
  for (const ip of ['203.0.113.10', '198.51.100.5', '2001:0DB8:0:0:0:0:0:1', '2001:db8:2::f']) {
    assert.equal(ipAllowed(ip, ranges), true, ip);
  }
  for (const ip of ['', '203.0.113.11', '198.51.101.5', '2001:db8:3::f', '203.0.113.10, 198.51.100.5']) {
    assert.equal(ipAllowed(ip, ranges), false, ip);
  }
  assert.equal(ipAllowed('::ffff:c000:201', parseAllowedIps('::ffff:192.0.2.1')), true);
});

test('copyRequestHeaders drops hop-by-hop, cookies, authorization, CF and forwarded headers', () => {
  const src = new Headers({
    Authorization: 'Bearer client-should-not-pass',
    Cookie: 'session=1',
    'X-Proxy-Token': 'tok',
    'CF-Connecting-IP': '192.0.2.1',
    'cf-ray': 'abc',
    'X-Forwarded-For': '9.9.9.9',
    'X-Forwarded-Proto': 'https',
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'Idempotency-Key': 'abc',
    'x-request-id': 'rid-1',
    Connection: 'close, X-Connection-Only',
    'X-Connection-Only': 'private',
    'X-HTTP-Method-Override': 'DELETE',
    'X-Original-URL': '/unrelated',
    'Proxy-Connection': 'keep-alive',
  });
  const out = copyRequestHeaders(src);
  assert.equal(out.get('Authorization'), null);
  assert.equal(out.get('Cookie'), null);
  assert.equal(out.get('X-Proxy-Token'), null);
  assert.equal(out.get('CF-Connecting-IP'), null);
  assert.equal(out.get('cf-ray'), null);
  assert.equal(out.get('X-Forwarded-For'), null);
  assert.equal(out.get('X-Connection-Only'), null);
  assert.equal(out.get('X-HTTP-Method-Override'), null);
  assert.equal(out.get('X-Original-URL'), null);
  assert.equal(out.get('Proxy-Connection'), null);
  assert.equal(out.get('Content-Type'), 'application/json');
  assert.equal(out.get('Accept'), 'application/json');
  assert.equal(out.get('Idempotency-Key'), null);
  assert.equal(out.get('x-request-id'), null);
});

test('copyResponseHeaders strips hop-by-hop headers and preserves representation metadata', () => {
  const src = new Headers({
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    'Content-Length': '999',
    'Transfer-Encoding': 'chunked',
    Connection: 'X-Connection-Only',
    'X-Connection-Only': 'private',
    'Set-Cookie': 'sid=secret',
    'X-RateLimit-Limit': '60',
    'Retry-After': '12',
    'Cache-Control': 'private, max-age=0',
    Location: 'https://upstream.example/redirect',
    'X-Result-Truncated': 'true',
  });
  const out = copyResponseHeaders(src);
  assert.equal(out.get('Set-Cookie'), null);
  assert.equal(out.get('Content-Encoding'), 'gzip');
  assert.equal(out.get('X-Connection-Only'), null);
  assert.equal(out.get('Content-Length'), null);
  assert.equal(out.get('Transfer-Encoding'), null);
  assert.equal(out.get('Content-Type'), 'application/json');
  assert.equal(out.get('X-RateLimit-Limit'), '60');
  assert.equal(out.get('Retry-After'), '12');
  assert.equal(out.get('Cache-Control'), 'private, max-age=0');
  assert.equal(out.get('Location'), 'https://upstream.example/redirect');
  assert.equal(out.get('X-Result-Truncated'), 'true');
});

test('timingSafeEqual is correct for matching and mismatching strings', async () => {
  assert.equal(await timingSafeEqual('abc', 'abc'), true);
  assert.equal(await timingSafeEqual('abc', 'abd'), false);
  assert.equal(await timingSafeEqual('abc', 'abcd'), false);
});

test('handleRequest: missing, wrong or empty token returns 401 and does not call upstream', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('should-not-run');
  };

  const missing = await handleRequest(
    new Request('https://gw.example/api/v1/accounts?platform=instagram&status=connected', { method: 'GET' }),
    baseEnv,
    { fetch: mockFetch },
  );
  assert.equal(missing.status, 401);
  const missingBody = await missing.json();
  assert.equal(missingBody.error.code, 'unauthorized');

  const wrong = await handleRequest(
    new Request('https://gw.example/api/v1/accounts', {
      method: 'GET',
      headers: { 'X-Proxy-Token': 'nope' },
    }),
    baseEnv,
    { fetch: mockFetch },
  );
  assert.equal(wrong.status, 401);
  const empty = await handleRequest(apiRequest('/api/v1/accounts', {
    headers: { 'X-Proxy-Token': '' },
  }), baseEnv, { fetch: mockFetch });
  assert.equal(empty.status, 401);
  assert.equal(calls.length, 0);
});

test('handleRequest: builds the upstream request correctly and returns the raw upstream error unchanged', async () => {
  const calls = [];
  const upstreamPayload = JSON.stringify({
    error: 'Rate limit exceeded. Please retry after 12 seconds.',
    details: { currentCount: 61, limit: 60, retryAfterSeconds: 12 },
  });
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(upstreamPayload, {
      status: 429,
      statusText: 'Too Many Requests',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '1234',
        'X-RateLimit-Limit': '60',
        'X-RateLimit-Remaining': '0',
        'Retry-After': '12',
        'Set-Cookie': 'upstream=no',
        'Cache-Control': 'no-cache',
      },
    });
  };

  const res = await handleRequest(
    apiRequest('/api/v1/accounts?platform=instagram&status=connected', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer client-key',
        Cookie: 'session=1',
        'Idempotency-Key': 'k1',
      },
    }),
    baseEnv,
    { fetch: mockFetch },
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://api.example.com/api/v1/accounts?platform=instagram&status=connected',
  );
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer sk_test_upstream_key');
  assert.equal(calls[0].init.headers.get('Cookie'), null);
  assert.equal(calls[0].init.headers.get('X-Proxy-Token'), null);
  assert.equal(calls[0].init.headers.get('Accept'), 'application/json');
  assert.equal(calls[0].init.headers.get('Idempotency-Key'), null);

  assert.equal(res.status, 429);
  assert.equal(await res.text(), upstreamPayload);
  assert.equal(res.headers.get('X-RateLimit-Limit'), '60');
  assert.equal(res.headers.get('Retry-After'), '12');
  assert.equal(res.headers.get('Cache-Control'), 'no-cache');
  assert.equal(res.headers.get('Set-Cookie'), null);
  assert.equal(res.headers.get('Content-Encoding'), null);
  assert.equal(res.headers.get('Content-Length'), null);
  assert.equal(res.headers.has('success'), false);
});

test('handleRequest: 3xx with Location is passed through when redirect is manual', async () => {
  let calls = 0;
  const mockFetch = async (target, init) => {
    calls += 1;
    assert.equal(new URL(target).origin, 'https://api.example.com');
    assert.equal(init.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://upstream.example/next' } });
  };
  const res = await handleRequest(apiRequest('/api/v1/accounts'), baseEnv, { fetch: mockFetch });
  assert.equal(calls, 1);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('Location'), 'https://upstream.example/next');
});

test('handleRequest: IP allowlist, oversize length, bad paths and CORS preflight', async () => {
  const mockFetch = unexpectedFetch;

  const blocked = await handleRequest(
    apiRequest('/api/v1/accounts', { headers: { 'CF-Connecting-IP': '192.0.2.2' } }),
    { ...baseEnv, ALLOWED_IPS: '192.0.2.1' },
    { fetch: mockFetch },
  );
  assert.equal(blocked.status, 403);

  const allowed = await handleRequest(
    apiRequest('/api/v1/accounts', { headers: { 'CF-Connecting-IP': '192.0.2.1' } }),
    { ...baseEnv, ALLOWED_IPS: '192.0.2.1' },
    { fetch: async () => new Response('ok', { status: 200 }) },
  );
  assert.equal(allowed.status, 200);

  const tooBig = await handleRequest(
    apiRequest('/api/v1/accounts', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) },
      body: '{}',
    }),
    baseEnv,
    { fetch: mockFetch },
  );
  assert.equal(tooBig.status, 413);

  // The URL parser resolves ".." (and %2e%2e) before the handler runs, so this
  // leaves /api/v1 and must 404 without calling upstream.
  const traversal = await handleRequest(apiRequest('/api/v1/../secret'), baseEnv, { fetch: mockFetch });
  assert.equal(traversal.status, 404);

  const encodedDotDot = await handleRequest(apiRequest('/api/v1/%2e%2e/secret'), baseEnv, { fetch: mockFetch });
  assert.equal(encodedDotDot.status, 404);

  const encodedSlash = await handleRequest(apiRequest('/api/v1/foo%2fbar'), baseEnv, { fetch: mockFetch });
  assert.equal(encodedSlash.status, 400);

  for (const path of ['/api/v10/posts', '//other.example/api/v1/accounts', '/api/v1/name%0a', '/api/v1/name%252f']) {
    const response = await handleRequest(apiRequest(path), baseEnv, { fetch: mockFetch });
    assert.ok([400, 404].includes(response.status), path);
  }

  const options = await handleRequest(
    new Request('https://gw.example/api/v1/accounts', { method: 'OPTIONS', headers: { 'X-Proxy-Token': TOKEN } }),
    baseEnv,
    { fetch: mockFetch },
  );
  assert.equal(options.status, 405);
  assert.equal(options.headers.get('Access-Control-Allow-Origin'), null);

  const missing = await handleRequest(apiRequest('/not-a-route'), baseEnv, { fetch: mockFetch });
  assert.equal(missing.status, 404);
});

test('handleRequest: upstream failure is 502 and abort is 504', async () => {
  const down = await handleRequest(apiRequest('/api/v1/accounts'), baseEnv, {
    fetch: async () => {
      throw new TypeError('network failed');
    },
  });
  assert.equal(down.status, 502);
  assert.equal((await down.json()).error.code, 'upstream_unreachable');

  const timedOut = await handleRequest(apiRequest('/api/v1/accounts'), baseEnv, {
    fetch: async (_url, init) => {
      const err = new Error('aborted');
      err.name = 'TimeoutError';
      if (init.signal?.aborted) throw err;
      throw err;
    },
  });
  assert.equal(timedOut.status, 504);
  assert.equal((await timedOut.json()).error.code, 'gateway_timeout');
});

function unexpectedFetch() {
  assert.fail('Unexpected outbound fetch');
}

test('a configured upstream host and base path receive the relay path suffix', async () => {
  const path = '/api/v1/projects/project-123/members?limit=25';
  const env = { ...baseEnv, UPSTREAM_BASE_URL: 'https://projects.example.net/services/v2/' };
  const data = { members: [{ id: 'member-1', name: 'Sam' }] };
  const response = await handleRequest(apiRequest(path), env, {
    fetch: async (target, init) => {
      assert.equal(target, 'https://projects.example.net/services/v2/projects/project-123/members?limit=25');
      assert.equal(init.method, 'GET');
      assert.equal(init.body, undefined);
      assert.equal(init.headers.get('Authorization'), 'Bearer sk_test_upstream_key');
      assert.equal(init.headers.has('CF-Connecting-IP'), false);
      assert.equal(init.headers.has('X-Proxy-Token'), false);
      return Response.json(data);
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), data);
});

test('an upstream at the origin root receives the same relay path suffix', () => {
  assert.equal(buildUpstreamUrl('https://api.example.com:8443', '/api/v1', ''), 'https://api.example.com:8443/');
  assert.equal(buildUpstreamUrl('https://api.example.com/', '/api/v1/items', ''), 'https://api.example.com/items');
  assert.equal(buildUpstreamUrl('https://api.example.com/', '/items', ''), null);
});

test('missing, empty and whitespace-only gateway secrets fail closed', async () => {
  for (const PROXY_TOKEN of [undefined, '', '   ']) {
    const response = await handleRequest(apiRequest('/api/v1/accounts'), { ...baseEnv, PROXY_TOKEN }, {
      fetch: unexpectedFetch,
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'misconfigured');
  }
});

test('missing, empty, malformed and unrestricted allowlists fail closed in their entirety', async () => {
  for (const ALLOWED_IPS of [
    undefined, '', '   ', '*', '192.0.2.001', '192.0.2.1/', '192.0.2.1/33', '192.0.2.1/24/8',
    '0.0.0.0/0', '::/0', '2001:db8::/129', '2001:db8:::1', 'fe80::1%en0', '203.0.113.10, garbage',
    '203.0.113.10,', '203.0.113.10 192.0.2.1', '192.0.2.999', '010.0.0.1',
  ]) {
    const response = await handleRequest(apiRequest('/api/v1/accounts'), { ...baseEnv, ALLOWED_IPS }, {
      fetch: unexpectedFetch,
    });
    assert.equal(response.status, 503, ALLOWED_IPS);
    assert.equal((await response.json()).error.code, 'misconfigured');
  }
});

test('the request gate allows a matching IPv6 CIDR and rejects a different IPv6 network', async () => {
  const env = { ...baseEnv, ALLOWED_IPS: '2001:db8:2::/48' };
  const mockFetch = async () => new Response(null, { status: 204 });
  const allowed = await handleRequest(apiRequest('/api/v1/posts', {
    headers: { 'CF-Connecting-IP': '2001:DB8:2:0:0:0:0:1' },
  }), env, { fetch: mockFetch });
  const unlisted = await handleRequest(apiRequest('/api/v1/posts', {
    headers: { 'CF-Connecting-IP': '2001:db8:3::1' },
  }), env, { fetch: unexpectedFetch });
  assert.equal(allowed.status, 204);
  assert.equal(unlisted.status, 403);
});

test('only Cloudflare connecting IP satisfies the allowlist', async () => {
  const request = new Request('https://gw.example/api/v1/accounts', {
    headers: {
      'X-Proxy-Token': TOKEN,
      'X-Forwarded-For': baseEnv.ALLOWED_IPS,
      'X-Real-IP': baseEnv.ALLOWED_IPS,
      Forwarded: `for=${baseEnv.ALLOWED_IPS}`,
    },
  });
  const response = await handleRequest(request, baseEnv, { fetch: unexpectedFetch });
  assert.equal(response.status, 403);
});

test('oversized streams are canceled without trusting missing, malformed or understated length', async () => {
  for (const length of [undefined, 'bogus', '1']) {
    let canceled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_BODY_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        canceled = true;
      },
    });
    const headers = length === undefined ? {} : { 'Content-Length': length };
    const response = await handleRequest(apiRequest('/api/v1/accounts', {
      method: 'POST', headers, body,
    }), baseEnv, { fetch: unexpectedFetch });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error.code, 'payload_too_large');
    assert.equal(canceled, true);
  }
});

test('a chunked body at the 10 MiB boundary reaches the upstream byte-for-byte', async () => {
  const expected = new Uint8Array(MAX_BODY_BYTES);
  expected[0] = 123;
  expected[expected.length - 1] = 255;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(expected.subarray(0, 51));
      controller.enqueue(expected.subarray(51, 1024));
      controller.enqueue(expected.subarray(1024));
      controller.close();
    },
  });
  const response = await handleRequest(apiRequest('/api/v1/media', { method: 'PUT', body }), baseEnv, {
    fetch: async (_target, init) => {
      assert.deepEqual(init.body, expected);
      return new Response(null, { status: 204 });
    },
  });
  assert.equal(response.status, 204);
});

test('different API paths and HTTP methods forward opaque bodies and queries', async (t) => {
  const cases = [
    { method: 'GET', path: '/api/v1/?next=https%3A%2F%2Fexample.test&tag=a&tag=b+%20' },
    { method: 'POST', path: '/api/v1/posts?publish=false', type: 'application/json', body: ' { "text" : "sample" }\n' },
    { method: 'PUT', path: '/api/v1/profiles/abc', type: 'application/json', body: '[{"x":1},null]' },
    { method: 'PATCH', path: '/api/v1/posts/a%20b/', type: 'application/json', body: '{' },
    { method: 'DELETE', path: '/api/v1/posts/abc', type: 'application/octet-stream', body: new Uint8Array([0, 255, 17]) },
    { method: 'HEAD', path: '/api/v1/media/asset' },
    { method: 'PROPFIND', path: '/api/v1/resources/new-capability' },
  ];

  for (const { method, path, type, body } of cases) {
    await t.test(method, async () => {
      const headers = type ? { 'Content-Type': type, 'Content-Length': 'invalid' } : {};
      const response = await handleRequest(apiRequest(path, { method, headers, body }), baseEnv, {
        fetch: async (target, init) => {
          assert.equal(target, `https://api.example.com${path}`);
          assert.equal(init.method, method);
          assert.equal(init.headers.get('Content-Length'), null);
          assert.equal(init.headers.get('Content-Type'), type ?? null);
          assert.equal(init.headers.get('Authorization'), 'Bearer sk_test_upstream_key');
          assert.deepEqual(init.body, typeof body === 'string' ? new TextEncoder().encode(body) : body);
          return method === 'HEAD'
            ? new Response(null, { status: 200, headers: { ETag: '"asset"' } })
            : new Response('upstream output', { status: method === 'POST' ? 201 : 200 });
        },
      });
      assert.equal(response.status, method === 'POST' ? 201 : 200);
      assert.equal(await response.text(), method === 'HEAD' ? '' : 'upstream output');
      if (method === 'HEAD') assert.equal(response.headers.get('ETag'), '"asset"');
    });
  }
});

test('invalid upstream configurations and a missing upstream key never call fetch', async () => {
  for (const UPSTREAM_BASE_URL of [
    undefined,
    '',
    'http://api.example.com/v2',
    'https://user@api.example.com/v2',
    'https://@api.example.com/v2',
    'https://api.example.com/other/../v2',
    'https://api.example.com/v2?flag',
    'https://api.example.com/v2#fragment',
    'https://api.example.com/v2\n',
    'invalid',
  ]) {
    const response = await handleRequest(apiRequest('/api/v1/accounts'), { ...baseEnv, UPSTREAM_BASE_URL }, {
      fetch: unexpectedFetch,
    });
    assert.equal(response.status, 503, UPSTREAM_BASE_URL);
    assert.equal((await response.json()).error.code, 'misconfigured');
  }
  const response = await handleRequest(apiRequest('/api/v1/accounts'), {
    ...baseEnv, UPSTREAM_API_KEY: '',
  }, { fetch: unexpectedFetch });
  assert.equal(response.status, 503);
});

test('upstream authentication can be skipped without forwarding caller credentials', async () => {
  const response = await handleRequest(apiRequest('/api/v1/items', {
    headers: { Authorization: 'Bearer caller-token', 'X-API-Key': 'caller-key' },
  }), { ...baseEnv, UPSTREAM_AUTH_MODE: 'none' }, {
    fetch: async (_target, { headers }) => {
      assert.equal(headers.get('Authorization'), null);
      assert.equal(headers.get('X-API-Key'), null);
      return new Response('ok');
    },
  });
  assert.equal(response.status, 200);
});

test('fixed upstream headers work with Bearer or a manually configured authorization scheme', async () => {
  for (const [mode, authorization] of [['bearer', 'Bearer sk_test_upstream_key'], ['none', 'Basic dGVzdDp0ZXN0']]) {
    const fixedHeaders = { 'X-API-Key': 'configured-key', Accept: 'application/json' };
    if (mode === 'none') fixedHeaders.Authorization = authorization;
    const response = await handleRequest(apiRequest('/api/v1/items', {
      headers: { Accept: 'text/plain', 'X-API-Key': 'caller-key' },
    }), { ...baseEnv, UPSTREAM_AUTH_MODE: mode, UPSTREAM_HEADERS: JSON.stringify(fixedHeaders) }, {
      fetch: async (_target, { headers }) => {
        assert.equal(headers.get('Authorization'), authorization);
        assert.equal(headers.get('X-API-Key'), 'configured-key');
        assert.equal(headers.get('Accept'), 'application/json');
        return new Response('ok');
      },
    });
    assert.equal(response.status, 200);
  }
});

test('malformed or conflicting upstream headers fail before fetch', async () => {
  for (const UPSTREAM_HEADERS of [
    '[]', '{', '{"Host":"example.com"}', '{"X-API-Key":12}', '{"X-Key":"a","x-key":"b"}',
    '{"Authorization":"Basic example"}', JSON.stringify({ 'X-Key\n': 'value' }),
    JSON.stringify({ 'X-Key': 'invalid\nvalue' }),
  ]) {
    const response = await handleRequest(apiRequest('/api/v1/items'), { ...baseEnv, UPSTREAM_HEADERS }, {
      fetch: unexpectedFetch,
    });
    assert.equal(response.status, 503, UPSTREAM_HEADERS);
  }
});

test('the gateway rejects inbound HTTP', async () => {
  const http = await handleRequest(new Request('http://gw.example/api/v1/accounts'), baseEnv, {
    fetch: unexpectedFetch,
  });
  assert.equal(http.status, 400);
});

test('former webhook paths return 404 for POST and OPTIONS with no outbound call', async () => {
  for (const method of ['POST', 'OPTIONS']) {
    const response = await handleRequest(apiRequest('/hooks/inbound', { method }), baseEnv, {
      fetch: unexpectedFetch,
    });
    assert.equal(response.status, 404);
  }
});
