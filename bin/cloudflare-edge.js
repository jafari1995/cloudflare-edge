#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { API_PREFIX, buildUpstreamUrl, isUpstreamHeaderName, isUpstreamHeaderValue, parseAllowedIps } from '../src/relay.js';
import { updateAllowlist } from './configure.js';

const require = createRequire(import.meta.url);
const usage = `Usage: npx cloudflare-edge [--dry-run]
       npx cloudflare-edge configure

Deploy an HTTPS API relay to Cloudflare Workers.
Use --dry-run to build without signing in, entering secrets, or deploying.
Use configure to replace the IP allowlist of an existing relay.`;
const workerNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const accountIdPattern = /^[a-f0-9]{32}$/i;
const validToken = (value) => /^[!-~]+$/.test(value);

function validHostname(value) {
  if (value === '') return true;
  return value.length <= 253 && isIP(value) === 0 && value.includes('.') && value.split('.').every(
    (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
  );
}

async function withPrompts(controller, collect) {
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

  const askWorkerName = () => ask('Worker name: ', (value) => workerNamePattern.test(value),
    'Use up to 63 lowercase letters, digits, or hyphens, and start and end with a letter or digit.');
  const askAllowlist = (label) => ask(label, parseAllowedIps,
    'Enter valid IPv4 or IPv6 addresses or CIDRs. Unrestricted ranges are not allowed.');
  async function confirm(action) {
    const answer = await ask(`${action} Type yes to continue or no to cancel: `,
      (value) => /^(?:y|yes|n|no)$/i.test(value), 'Enter yes to continue or no to cancel.');
    return /^y/i.test(answer);
  }

  try {
    return await collect({ ask, askWorkerName, askAllowlist, confirm });
  } finally {
    prompts.off('close', cancel);
    prompts.close();
  }
}

async function askForDeployment(dryRun, controller) {
  return withPrompts(controller, async ({ ask, askWorkerName, askAllowlist, confirm }) => {
    const name = await askWorkerName();
    const domain = (await ask('Custom domain (leave blank for workers.dev): ', validHostname,
      'Enter a hostname such as relay.example.com, without a scheme, port, path, or wildcard.')).toLowerCase();
    const upstream = await ask('Upstream HTTPS URL (for example https://api.example.com/v2): ',
      (value) => buildUpstreamUrl(value, API_PREFIX, '') !== null,
      'Enter a valid HTTPS URL without credentials, a query, or a fragment.');
    const allowedIps = await askAllowlist('Allowed caller IPs or CIDRs (comma-separated): ');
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

    const apiKey = await ask('Upstream Bearer API key (leave blank and press Enter to skip): ',
      (value) => value === '' || validToken(value),
      'Enter a token using printable ASCII characters without spaces.', true);
    const authMode = apiKey ? 'bearer' : 'none';
    config.vars.UPSTREAM_AUTH_MODE = authMode;

    const headers = new Map();
    for (;;) {
      const header = (await ask('Additional upstream header name (leave blank to finish): ',
        (value) => value === '' || (isUpstreamHeaderName(value, authMode) && !headers.has(value.toLowerCase())),
        'Enter a unique header name. Relay and connection headers are reserved. To set Authorization manually, skip Bearer auth.')).toLowerCase();
      if (!header) break;
      const value = await ask(`Value for ${header}: `, isUpstreamHeaderValue,
        'Enter a single-line HTTP header value.', true);
      headers.set(header, value);
    }
    const proxyToken = await ask('Relay token (leave blank to generate one): ',
      (value) => value === '' || validToken(value), 'Enter a printable ASCII token without spaces.', true);
    const destination = domain || 'workers.dev';
    if (!await confirm(`Deploy "${name}" on ${destination}? This can update an existing Worker with that name.`)) {
      return null;
    }

    return {
      config,
      secrets: {
        PROXY_TOKEN: proxyToken || randomBytes(32).toString('hex'),
        UPSTREAM_HEADERS: JSON.stringify(Object.fromEntries(headers)),
        ...(apiKey ? { UPSTREAM_API_KEY: apiKey } : {}),
      },
      generatedToken: proxyToken === '',
    };
  });
}

async function configure(controller) {
  const settings = await withPrompts(controller, async ({ ask, askWorkerName, askAllowlist, confirm }) => {
    const name = await askWorkerName();
    const allowedIps = await askAllowlist('New complete IP allowlist (comma-separated addresses or CIDRs): ');
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || await ask('Cloudflare Account ID: ',
      (value) => accountIdPattern.test(value), 'Enter the 32-character account ID shown in Cloudflare.');
    const token = process.env.CLOUDFLARE_API_TOKEN || await ask('Cloudflare API token with Workers Scripts Write access: ',
      validToken, 'Enter a token using printable ASCII characters without spaces.', true);
    if (!accountIdPattern.test(accountId)) throw new Error('CLOUDFLARE_ACCOUNT_ID must contain 32 hexadecimal characters.');
    if (!validToken(token)) throw new Error('CLOUDFLARE_API_TOKEN must contain printable ASCII characters without spaces.');
    const confirmed = await confirm(`Replace ALLOWED_IPS on "${name}" with ${allowedIps}?`);
    return confirmed ? { name, allowedIps, accountId, token } : null;
  });
  if (!settings) {
    stdout.write('Configuration canceled at confirmation. No Cloudflare settings were changed.\n');
    return;
  }
  const changed = await updateAllowlist(settings, controller.signal);
  stdout.write(changed ? `Updated ALLOWED_IPS on "${settings.name}".\n` : 'ALLOWED_IPS already matches that list.\n');
}

async function deploy({ config, secrets, generatedToken }, signal) {
  const wranglerPackage = require.resolve('wrangler/package.json');
  const wranglerBin = join(dirname(wranglerPackage), require(wranglerPackage).bin.wrangler);
  const directory = await mkdtemp(join(tmpdir(), 'cloudflare-edge-'));
  try {
    const outputFile = join(directory, 'wrangler-output.jsonl');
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
    const exit = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [wranglerBin, ...args], {
        cwd: directory,
        env: {
          ...process.env,
          WRANGLER_WRITE_LOGS: 'false',
          WRANGLER_LOG_SANITIZE: 'true',
          WRANGLER_OUTPUT_FILE_PATH: outputFile,
        },
        signal,
        stdio: 'inherit',
      });
      let error;
      child.once('error', (err) => { error = err; });
      child.once('close', (code, exitSignal) => {
        if (error) reject(error);
        else resolve(exitSignal ?? code);
      });
    });
    if (exit !== 0) throw new Error(`Wrangler exited with ${exit}. See its error above for the cause.`);
    if (secrets) {
      const output = await readFile(outputFile, 'utf8').catch((err) => {
        if (err.code === 'ENOENT') return '';
        throw err;
      });
      const deployment = output.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
        .findLast((entry) => entry.type === 'deploy');
      if (!deployment?.version_id) {
        throw new Error('Wrangler exited without deploying a Worker version. Review its output above for a declined confirmation or a Cloudflare setup issue.');
      }
    }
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
  const configureOnly = args.length === 1 && args[0] === 'configure';
  if (args.length && !dryRun && !configureOnly) throw new Error(usage);
  if (!stdin.isTTY || !stdout.isTTY || !stderr.isTTY) {
    throw new Error('Run cloudflare-edge in an interactive terminal.');
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    if (configureOnly) return await configure(controller);
    const setup = await askForDeployment(dryRun, controller);
    if (setup) await deploy(setup, controller.signal);
    else stdout.write('Deployment canceled at confirmation. Wrangler was not started.\n');
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const canceled = error.name === 'AbortError';
  stderr.write(`${canceled ? 'Interrupted. Check the Cloudflare dashboard if a deployment was already in progress.' : error.message}\n`);
  process.exitCode = canceled ? 130 : 1;
}
