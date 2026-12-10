#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { API_PREFIX, buildUpstreamUrl, parseAllowedIps } from '../src/relay.js';

const require = createRequire(import.meta.url);
const usage = 'Usage: npx cloudflare-edge [--dry-run]\n\nConfigure and deploy an HTTPS API relay to Cloudflare Workers.\nUse --dry-run to build without signing in, entering secrets, or deploying.';

function validHostname(value) {
  if (value === '') return true;
  return value.length <= 253 && isIP(value) === 0 && value.includes('.') && value.split('.').every(
    (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
  );
}

async function askForConfiguration(dryRun, controller) {
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (hidden) callback();
      else stderr.write(chunk, encoding, callback);
    },
  });
  const prompts = createInterface({ input: stdin, output, terminal: true });
  const cancel = () => controller.abort();
  prompts.on('SIGINT', cancel);
  prompts.on('close', cancel);

  async function ask(label, validate, error, secret = false) {
    for (;;) {
      if (secret) stderr.write(label);
      hidden = secret;
      let value;
      try {
        value = (await prompts.question(secret ? '' : label, { signal: controller.signal })).trim();
      } finally {
        hidden = false;
        if (secret) stderr.write('\n');
      }
      if (validate(value)) return value;
      stderr.write(`${error}\n`);
    }
  }

  try {
    const name = await ask('Worker name: ', (value) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value),
      'Use up to 63 lowercase letters, digits, or hyphens, and start and end with a letter or digit.');
    const domain = (await ask('Custom domain (leave blank for workers.dev): ', validHostname,
      'Enter a hostname such as relay.example.com, without a scheme, port, path, or wildcard.')).toLowerCase();
    const upstream = await ask('Upstream HTTPS URL (for example https://api.example.com/v2): ',
      (value) => buildUpstreamUrl(value, API_PREFIX, '') !== null,
      'Enter a valid HTTPS URL without credentials, a query, or a fragment.');
    const allowedIps = await ask('Allowed caller IPs or CIDRs (comma-separated): ', parseAllowedIps,
      'Enter valid IPv4 or IPv6 addresses or CIDRs. Unrestricted ranges are not allowed.');
    const config = {
      name,
      main: 'src/index.js',
      compatibility_date: '2026-11-28',
      workers_dev: domain === '',
      keep_vars: true,
      vars: { UPSTREAM_BASE_URL: upstream, ALLOWED_IPS: allowedIps },
    };
    if (domain) config.routes = [{ pattern: domain, custom_domain: true }];
    if (dryRun) return { config };

    const validToken = (value) => /^[!-~]+$/.test(value);
    const apiKey = await ask('Upstream bearer API key: ', validToken,
      'Enter a token using printable ASCII characters without spaces.', true);
    const proxyToken = await ask('Relay token (leave blank to generate one): ',
      (value) => value === '' || validToken(value), 'Enter a printable ASCII token without spaces.', true);
    const destination = domain || 'workers.dev';
    const answer = await ask(`Deploy "${name}" on ${destination}? This can update an existing Worker with that name. [y/N] `,
      (value) => /^(?:y|yes|n|no)?$/i.test(value), 'Enter y or n.');
    if (!/^y/i.test(answer)) return null;

    return {
      config,
      secrets: { PROXY_TOKEN: proxyToken || randomBytes(32).toString('hex'), UPSTREAM_API_KEY: apiKey },
      generatedToken: proxyToken === '',
    };
  } finally {
    prompts.off('close', cancel);
    prompts.close();
  }
}

async function deploy({ config, secrets, generatedToken }, signal) {
  const wranglerPackage = require.resolve('wrangler/package.json');
  const wranglerBin = join(dirname(wranglerPackage), require(wranglerPackage).bin.wrangler);
  const directory = await mkdtemp(join(tmpdir(), 'cloudflare-edge-'));
  try {
    await cp(new URL('../src/', import.meta.url), join(directory, 'src'), { recursive: true });
    await writeFile(join(directory, 'wrangler.json'), JSON.stringify(config));
    const args = ['deploy'];
    if (secrets) {
      const secretsFile = join(directory, 'secrets.json');
      await writeFile(secretsFile, JSON.stringify(secrets), { mode: 0o600, flag: 'wx' });
      args.push('--secrets-file', secretsFile);
      signal.throwIfAborted();
      if (generatedToken) {
        stdout.write(`Save this relay token and send it as X-Proxy-Token: ${secrets.PROXY_TOKEN}\n`);
      }
    } else args.push('--dry-run');
    signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [wranglerBin, ...args], {
        cwd: directory,
        env: { ...process.env, WRANGLER_WRITE_LOGS: 'false', WRANGLER_LOG_SANITIZE: 'true' },
        signal,
        stdio: 'inherit',
      });
      let error;
      child.once('error', (err) => { error = err; });
      child.once('close', (code) => {
        if (error) reject(error);
        else if (code === 0) resolve();
        else reject(new Error('Wrangler did not complete successfully. See its output above.'));
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main(args) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    stdout.write(`${usage}\n`);
    return;
  }
  const dryRun = args.length === 1 && args[0] === '--dry-run';
  if (args.length && !dryRun) throw new Error(usage);
  if (!stdin.isTTY || !stdout.isTTY || !stderr.isTTY) {
    throw new Error('Run cloudflare-edge in an interactive terminal.');
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const setup = await askForConfiguration(dryRun, controller);
    if (setup) await deploy(setup, controller.signal);
    else stdout.write('Deployment canceled.\n');
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const canceled = error.name === 'AbortError';
  stderr.write(`${canceled ? 'Canceled.' : error.message}\n`);
  process.exitCode = canceled ? 130 : 1;
}
