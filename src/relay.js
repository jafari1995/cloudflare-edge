export const API_PREFIX = '/api/v1';
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
export const UPSTREAM_TIMEOUT_MS = 25_000;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

const ALWAYS_STRIP_REQUEST = new Set([
  ...HOP_BY_HOP,
  'authorization',
  'cookie',
  'content-length',
  'x-proxy-token',
  'x-real-ip',
  'forwarded',
  'x-http-method',
  'x-http-method-override',
  'x-method-override',
  'x-original-url',
  'x-rewrite-url',
]);

const ALWAYS_STRIP_RESPONSE = new Set([
  ...HOP_BY_HOP,
  'set-cookie',
  'content-length',
]);

const ALLOWED_UPSTREAM_REQUEST_HEADERS = new Set([
  'accept',
  'content-encoding',
  'content-type',
]);

const UNSUPPORTED_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

export function isProxyMethod(method) {
  return !UNSUPPORTED_METHODS.has(method.toUpperCase());
}

export function normalizeApiPath(rawPath) {
  const error = pathValidationError(rawPath);
  if (error) return { ok: false, code: 'bad_request', message: error };
  if (rawPath !== API_PREFIX && !rawPath.startsWith(`${API_PREFIX}/`)) {
    return { ok: false, code: 'not_found', message: 'This path is not served by the relay.' };
  }
  return { ok: true, path: rawPath };
}

function pathValidationError(rawPath) {
  if (/%2f/i.test(rawPath)) {
    return 'Invalid path encoding.';
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return 'Invalid path encoding.';
  }
  if (/[\u0000-\u001f\u007f\\?#]/.test(decoded) || /%[0-9a-f]{2}/i.test(decoded)) {
    return 'Invalid path encoding.';
  }

  if (decoded.split('/').some((part) => /^\.{1,2}(?: *;| *$)/.test(part))) {
    return 'Invalid path.';
  }
}

export function buildUpstreamUrl(baseUrl, path, search) {
  if (typeof baseUrl !== 'string' || !normalizeApiPath(path).ok) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(baseUrl)) return null;
  const match = baseUrl.match(/^https:\/\/[^/?#\\@%]+(\/[^?#\\]*)?$/i);
  if (!match) return null;
  const basePath = match[1] ?? '/';
  if (pathValidationError(basePath)) return null;

  let target;
  try {
    target = new URL(baseUrl);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.pathname !== basePath) {
    return null;
  }

  const upstreamPath = `${basePath.replace(/\/+$/, '')}${path.slice(API_PREFIX.length)}` || '/';
  target.pathname = upstreamPath;
  target.search = search;
  return target.pathname === upstreamPath ? target.href : null;
}

// A malformed entry invalidates the entire configuration, even if another entry matches.
export function parseAllowedIps(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;

  const ranges = [];
  for (const entry of raw.split(',')) {
    const [address, prefix, extra] = entry.trim().split('/');
    const ip = parseIp(address);
    if (!ip || extra !== undefined || (prefix !== undefined && !/^(0|[1-9]\d{0,2})$/.test(prefix))) {
      return null;
    }
    const bits = prefix === undefined ? ip.width : Number(prefix);
    if (bits === 0 || bits > ip.width) return null;
    const shift = BigInt(ip.width - bits);
    ranges.push({ width: ip.width, network: ip.value >> shift, shift });
  }
  return ranges;
}

export function ipAllowed(connectingIp, ranges) {
  const ip = parseIp(connectingIp?.trim());
  return ip !== null && ranges.some(({ width, network, shift }) =>
    ip.width === width && (ip.value >> shift) === network);
}

function parseIp(address) {
  if (!address) return null;
  if (!address.includes(':')) {
    const parts = address.split('.');
    if (parts.length !== 4 || parts.some((part) =>
      !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) {
      return null;
    }
    const value = parts.reduce((value, part) => (value << 8n) + BigInt(part), 0n);
    return { width: 32, value };
  }

  // The URL parser validates the IPv6 grammar and canonicalizes embedded IPv4 forms.
  if (!/^[\da-f:.]+$/i.test(address)) return null;
  let url;
  try {
    url = new URL(`https://[${address}]/`);
  } catch {
    return null;
  }
  const [left, right] = url.hostname.slice(1, -1).split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = right === undefined
    ? head
    : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  const value = groups.reduce((value, part) => (value << 16n) + BigInt(`0x${part}`), 0n);
  return { width: 128, value };
}

export function contentLengthExceeds(headers, maxBytes = MAX_BODY_BYTES) {
  const raw = headers.get('content-length');
  if (raw === null || raw === '') return false;
  if (!/^\d+$/.test(raw.trim())) return false;
  return Number(raw) > maxBytes;
}

function headerNamesFromConnection(headers) {
  const extra = new Set();
  const conn = headers.get('connection');
  if (!conn) return extra;
  for (const token of conn.split(',')) {
    const name = token.trim().toLowerCase();
    if (name) extra.add(name);
  }
  return extra;
}

function isBlockedRequestHeader(name) {
  return ALWAYS_STRIP_REQUEST.has(name) || name.startsWith('cf-') || name.startsWith('x-forwarded-');
}

export function shouldStripRequestHeader(name, sourceHeaders) {
  const n = name.toLowerCase();
  return isBlockedRequestHeader(n) ||
    headerNamesFromConnection(sourceHeaders).has(n) ||
    !ALLOWED_UPSTREAM_REQUEST_HEADERS.has(n);
}

export function shouldStripResponseHeader(name, sourceHeaders) {
  const n = name.toLowerCase();
  if (ALWAYS_STRIP_RESPONSE.has(n)) return true;
  if (headerNamesFromConnection(sourceHeaders).has(n)) return true;
  return false;
}

export function copyRequestHeaders(source) {
  const out = new Headers();
  for (const [name, value] of source) {
    if (!shouldStripRequestHeader(name, source)) out.append(name, value);
  }
  return out;
}

export function isUpstreamHeaderName(name, authMode) {
  if (!name || /[^!#$%&'*+.^_\x60|~\da-z-]/i.test(name)) return false;
  const lower = name.toLowerCase();
  return lower === 'authorization' ? authMode === 'none' : !isBlockedRequestHeader(lower);
}

export function isUpstreamHeaderValue(value) {
  return typeof value === 'string' && !/[^\t\x20-\x7e\x80-\xff]/.test(value);
}

export function buildUpstreamHeaders(env) {
  const authMode = env.UPSTREAM_AUTH_MODE ?? 'bearer';
  if (authMode !== 'bearer' && authMode !== 'none') return null;

  let entries = {};
  const raw = env.UPSTREAM_HEADERS;
  if (raw !== undefined) {
    if (typeof raw !== 'string') return null;
    try {
      entries = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(entries)) {
    if (!isUpstreamHeaderName(name, authMode) || !isUpstreamHeaderValue(value) || headers.has(name)) return null;
    headers.set(name, value);
  }

  if (authMode === 'bearer') {
    const key = env.UPSTREAM_API_KEY;
    if (typeof key !== 'string' || !key.trim() || /[^\x20-\x7e\x80-\xff]/.test(key)) return null;
    headers.set('Authorization', `Bearer ${key}`);
  }
  return headers;
}

export function copyResponseHeaders(source) {
  const out = new Headers();
  for (const [name, value] of source) {
    if (!shouldStripResponseHeader(name, source)) out.append(name, value);
  }
  return out;
}

// Validate the full size before a write can reach the upstream, including chunked uploads.
export async function readBoundedBody(body) {
  if (!body) return undefined;
  const reader = body.getReader();
  let bytes = new Uint8Array(0);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      const nextLength = length + value.byteLength;
      if (nextLength > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      if (nextLength > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(MAX_BODY_BYTES, Math.max(nextLength, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, length));
        bytes = grown;
      }
      bytes.set(value, length);
      length = nextLength;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const algo = { name: 'HMAC', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode('edge-relay-token-cmp'),
    algo,
    false,
    ['sign', 'verify'],
  );
  const expected = await crypto.subtle.sign('HMAC', key, enc.encode(b));
  return crypto.subtle.verify('HMAC', key, expected, enc.encode(a));
}

export function jsonError(status, code, message) {
  return new Response(JSON.stringify({ success: false, error: { code, message } }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export function isAbortError(err) {
  const name = err && err.name;
  return name === 'AbortError' || name === 'TimeoutError';
}
