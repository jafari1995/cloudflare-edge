export { jsonError } from './relay.js';
import {
  UPSTREAM_TIMEOUT_MS,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  contentLengthExceeds,
  copyRequestHeaders,
  copyResponseHeaders,
  ipAllowed,
  isAbortError,
  isProxyMethod,
  jsonError,
  normalizeApiPath,
  parseAllowedIps,
  readBoundedBody,
  timingSafeEqual,
} from './relay.js';

export async function handleRequest(request, env, deps = {}) {
  const startedAt = Date.now();
  const requestId = request.headers.get('CF-Ray') || crypto.randomUUID();
  let response;
  let outcome = 'completed';
  try {
    response = await routeRequest(request, env, deps);
  } catch (err) {
    outcome = 'handler_error';
    response = jsonError(500, 'internal_error', 'The relay could not process the request.');
  } finally {
    console.log(JSON.stringify({
      level: response?.status >= 500 || outcome !== 'completed' ? 'error' : 'info',
      msg: 'request_complete',
      request_id: requestId,
      method: request.method,
      status: response?.status ?? 500,
      duration_ms: Date.now() - startedAt,
      outcome,
      ...(response?.status === 403
        ? { cf_connecting_ip: request.headers.get('CF-Connecting-IP') }
        : {}),
    }));
  }
  return response;
}

async function routeRequest(request, env, deps) {
  const doFetch = deps.fetch || globalThis.fetch;
  const url = new URL(request.url);
  if (url.protocol !== 'https:') {
    return jsonError(400, 'bad_request', 'HTTPS is required.');
  }

  if (request.method === 'OPTIONS') {
    const apiGuess = normalizeApiPath(url.pathname);
    if (apiGuess.ok) {
      return jsonError(405, 'method_not_allowed', 'This relay is server-to-server and does not support CORS preflight.');
    }
    return jsonError(404, 'not_found', 'This path is not served by the relay.');
  }

  const api = normalizeApiPath(url.pathname);
  if (!api.ok) {
    const status = api.code === 'not_found' ? 404 : 400;
    return jsonError(status, api.code, api.message);
  }

  if (!isProxyMethod(request.method)) {
    return jsonError(405, 'method_not_allowed', 'Method is not allowed.');
  }

  return proxyApi(request, env, api.path, url.search, doFetch);
}

async function proxyApi(request, env, path, search, doFetch) {
  if (typeof env.PROXY_TOKEN !== 'string' || !env.PROXY_TOKEN.trim()) {
    return jsonError(503, 'misconfigured', 'Relay token is not configured.');
  }
  const allowedIps = parseAllowedIps(env.ALLOWED_IPS);
  if (!allowedIps) {
    return jsonError(503, 'misconfigured', 'Relay IP allowlist is not configured correctly.');
  }
  const provided = request.headers.get('X-Proxy-Token') ?? '';
  const matches = await timingSafeEqual(provided, env.PROXY_TOKEN);
  if (!provided || !matches) {
    return jsonError(401, 'unauthorized', 'Invalid or missing proxy token.');
  }
  if (!ipAllowed(request.headers.get('CF-Connecting-IP'), allowedIps)) {
    return jsonError(403, 'forbidden', 'Request is not allowed from this address.');
  }

  const target = buildUpstreamUrl(env.UPSTREAM_BASE_URL, path, search);
  const upstreamHeaders = buildUpstreamHeaders(env);
  if (!target || !upstreamHeaders) {
    return jsonError(503, 'misconfigured', 'Relay upstream is not configured correctly.');
  }
  if (contentLengthExceeds(request.headers)) {
    if (request.body) void request.body.cancel().catch(() => {});
    return jsonError(413, 'payload_too_large', 'Request body is too large.');
  }
  let body;
  try {
    body = await readBoundedBody(request.body);
  } catch {
    return jsonError(400, 'bad_request', 'Could not read the request body.');
  }
  if (body === null) {
    return jsonError(413, 'payload_too_large', 'Request body is too large.');
  }
  const acceptsBody = request.method !== 'GET' && request.method !== 'HEAD';
  if (!acceptsBody && body?.byteLength) {
    return jsonError(400, 'bad_request', 'This method does not accept a request body.');
  }

  const headers = copyRequestHeaders(request.headers);
  for (const [name, value] of upstreamHeaders) headers.set(name, value);

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  };

  if (acceptsBody && body !== undefined) init.body = body;

  let upstream;
  try {
    upstream = await doFetch(target, init);
  } catch (err) {
    if (isAbortError(err) || isAbortError(err?.cause)) {
      return jsonError(504, 'gateway_timeout', 'Upstream request timed out.');
    }
    return jsonError(502, 'upstream_unreachable', 'Could not reach the upstream API.');
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: copyResponseHeaders(upstream.headers),
  });
}
