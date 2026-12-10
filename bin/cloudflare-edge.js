#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stderr, stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { promisify, stripVTControlCharacters } from 'node:util';
import { API_PREFIX, buildUpstreamUrl, isUpstreamHeaderName, isUpstreamHeaderValue, parseAllowedIps } from '../src/relay.js';
import { relayConfigurator } from './configure.js';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const usage = `Usage: npx cloudflare-edge [--dry-run]
       npx cloudflare-edge configure

Deploy an HTTPS API relay to Cloudflare Workers.
Use --dry-run to build without signing in, entering secrets, or deploying.
Use configure to select an existing relay and update its settings.`;
const workerNamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const accountIdPattern = /^[a-f0-9]{32}$/i;
const validToken = (value) => /^[!-~]+$/.test(value);
const plainText = (text) => ({ type: 'plain_text', text });
const secretText = (text) => ({ type: 'secret_text', text });

function wranglerPath() {
  const manifest = require.resolve('wrangler/package.json');
  return join(dirname(manifest), require(manifest).bin.wrangler);
}

function wranglerEnv() {
  return { ...process.env, WRANGLER_WRITE_LOGS: 'false', WRANGLER_LOG_SANITIZE: 'true' };
}

function runWrangler(args, { cwd, signal, env = wranglerEnv() }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wranglerPath(), ...args], { cwd, env, signal, stdio: 'inherit' });
    let error;
    child.once('error', (err) => { error = err; });
    child.once('close', (code, exitSignal) => {
      if (error) reject(error);
      else if (code === 0) resolve();
      else reject(new Error(`Wrangler exited with ${exitSignal ?? code}. See its output above for the cause.`));
    });
  });
}

async function wranglerJson(args, cwd, signal, options = {}) {
  try {
    const { stdout: output } = await execFileAsync(process.execPath, [wranglerPath(), ...args, '--json'], {
      cwd, env: wranglerEnv(), signal, timeout: 30_000,
    });
    return JSON.parse(output);
  } catch (error) {
    signal.throwIfAborted();
    if (options.allowSignedOut && error.stderr?.includes('Not logged in. Please run')) return null;
    if (options.allowUnavailable) return null;
    throw new Error(`Could not read Wrangler's ${options.label}. Run npm exec --package wrangler -- wrangler login and try again.`);
  }
}

async function cloudflareToken(directory, signal) {
  const fromEnv = process.env.CLOUDFLARE_API_TOKEN;
  if (fromEnv) {
    if (!validToken(fromEnv)) throw new Error('CLOUDFLARE_API_TOKEN must contain printable ASCII characters without spaces.');
    return fromEnv;
  }

  const args = ['auth', 'token'];
  const options = { label: 'Cloudflare session', allowSignedOut: true };
  let credentials = await wranglerJson(args, directory, signal, options);
  if (!credentials) {
    stdout.write('Sign in to Cloudflare in your browser.\n');
    await runWrangler(['login'], { cwd: directory, signal });
    credentials = await wranglerJson(args, directory, signal, options);
  }
  if (credentials?.type === 'api_key') {
    throw new Error('Configure supports Wrangler OAuth or CLOUDFLARE_API_TOKEN. Unset CLOUDFLARE_API_KEY and CLOUDFLARE_EMAIL to sign in through Wrangler.');
  }
  if (typeof credentials?.token !== 'string' || !validToken(credentials.token)) {
    throw new Error('Wrangler did not return a Cloudflare session. Complete browser sign-in and run configure again.');
  }
  return credentials.token;
}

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

function askUpstreamUrl(ask) {
  return ask('Upstream HTTPS URL (for example https://api.example.com/v2): ',
    (value) => buildUpstreamUrl(value, API_PREFIX, '') !== null,
    'Enter a valid HTTPS URL without credentials, a query, or a fragment.');
}

async function askUpstreamHeaders(ask, authMode) {
  const headers = new Map();
  for (;;) {
    const header = (await ask('Additional upstream header name (leave blank to finish): ',
      (value) => value === '' || (isUpstreamHeaderName(value, authMode) && !headers.has(value.toLowerCase())),
      'Enter a unique header name. Relay and connection headers are reserved. To set Authorization manually, skip Bearer auth.')).toLowerCase();
    if (!header) return JSON.stringify(Object.fromEntries(headers));
    const value = await ask(`Value for ${header}: `, isUpstreamHeaderValue,
      'Enter a single-line HTTP header value.', true);
    headers.set(header, value);
  }
}

async function askUpstreamAuth(ask, optional = true) {
  const apiKey = await ask(optional ? 'Upstream Bearer API key (leave blank and press Enter to skip): ' : 'Upstream Bearer API key: ',
    (value) => (optional && value === '') || validToken(value),
    'Enter a token using printable ASCII characters without spaces.', true);
  const authMode = apiKey ? 'bearer' : 'none';
  const headers = optional ? await askUpstreamHeaders(ask, authMode) : '{}';
  return { apiKey, authMode, headers };
}

async function askForDeployment(dryRun, controller) {
  return withPrompts(controller, async ({ ask, askWorkerName, askAllowlist, confirm }) => {
    const name = await askWorkerName();
    const domain = (await ask('Custom domain (leave blank for workers.dev): ', validHostname,
      'Enter a hostname such as relay.example.com, without a scheme, port, path, or wildcard.')).toLowerCase();
    const upstream = await askUpstreamUrl(ask);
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

    const { apiKey, authMode, headers } = await askUpstreamAuth(ask);
    config.vars.UPSTREAM_AUTH_MODE = authMode;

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
        UPSTREAM_HEADERS: headers,
        ...(apiKey ? { UPSTREAM_API_KEY: apiKey } : {}),
      },
      generatedToken: proxyToken === '',
    };
  });
}

async function chooseWorker(listWorkers, ask) {
  let page = 1;
  for (;;) {
    const { names, hasNext } = await listWorkers(page);
    if (!names.length && page === 1) throw new Error('No Workers found in this Cloudflare account. Deploy a relay first.');

    const choices = new Map(names.map((name, index) => [String(index + 1), name]));
    if (hasNext) choices.set('n', 'Next page');
    if (page > 1) choices.set('p', 'Previous page');
    choices.set('q', 'Cancel');
    stdout.write(`\nWorkers (page ${page})\n${[...choices].map(([key, name]) => `  ${key}. ${name}`).join('\n')}\n`);
    const selection = await ask('Select the Worker that hosts your relay: ',
      (value) => choices.has(value), 'Enter a listed option.');
    if (selection === 'q') return null;
    if (selection === 'n') page++;
    else if (selection === 'p') page--;
    else return choices.get(selection);
  }
}

async function chooseSettings(relay, { ask, askAllowlist }) {
  const { env, name } = relay;
  const authMode = env.UPSTREAM_AUTH_MODE?.text ?? 'bearer';
  const supportsOptionalAuth = env.UPSTREAM_AUTH_MODE?.type === 'plain_text' || env.UPSTREAM_HEADERS?.type === 'secret_text';
  const options = new Map([
    ['1', 'Caller IP allowlist'],
    ['2', 'Upstream HTTPS URL'],
    ['3', supportsOptionalAuth ? 'Upstream authentication and headers' : 'Upstream Bearer API key'],
    ...(supportsOptionalAuth ? [['4', 'Additional upstream headers']] : []),
    ['5', 'Relay token'],
    ['q', 'Cancel'],
  ]);
  stdout.write(`\nSettings for ${name}\n${[...options].map(([key, label]) => `  ${key}. ${label}`).join('\n')}\n`);
  const choice = await ask('Select a setting: ', (value) => options.has(value), 'Enter a listed option.');
  if (choice === 'q') return null;

  const label = options.get(choice);
  async function replacementAuth() {
    const { apiKey, authMode: nextMode, headers } = await askUpstreamAuth(ask, supportsOptionalAuth);
    return {
      UPSTREAM_API_KEY: apiKey ? secretText(apiKey) : null,
      ...(supportsOptionalAuth ? {
        UPSTREAM_AUTH_MODE: plainText(nextMode), UPSTREAM_HEADERS: secretText(headers),
      } : {}),
    };
  }

  switch (choice) {
    case '1': {
      const allowedIps = await askAllowlist('New complete IP allowlist (comma-separated addresses or CIDRs): ');
      return { label, changes: { ALLOWED_IPS: plainText(allowedIps) } };
    }
    case '2': {
      const currentUrl = env.UPSTREAM_BASE_URL.text;
      const previous = buildUpstreamUrl(currentUrl, API_PREFIX, '');
      if (previous) stdout.write(`Current upstream: ${currentUrl}\n`);
      const upstream = await askUpstreamUrl(ask);
      const changes = { UPSTREAM_BASE_URL: plainText(upstream) };
      if (!previous || new URL(previous).origin !== new URL(upstream).origin) {
        stdout.write('Changing the upstream origin requires entering its authentication and headers again.\n');
        Object.assign(changes, await replacementAuth());
      }
      return { label, changes };
    }
    case '3':
      return { label, changes: await replacementAuth() };
    case '4': {
      const headers = await askUpstreamHeaders(ask, authMode);
      return { label, changes: { UPSTREAM_HEADERS: secretText(headers) } };
    }
    case '5': {
      const token = await ask('New relay token (leave blank to generate one): ',
        (value) => value === '' || validToken(value), 'Enter a printable ASCII token without spaces.', true);
      const generatedToken = token ? null : randomBytes(32).toString('hex');
      return { label, changes: { PROXY_TOKEN: secretText(token || generatedToken) }, generatedToken };
    }
  }
}

async function configure(controller) {
  const configuredAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (configuredAccount && !accountIdPattern.test(configuredAccount)) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID must contain 32 hexadecimal characters.');
  }
  const directory = await mkdtemp(join(tmpdir(), 'cloudflare-edge-'));
  let token;
  let accounts = [];
  try {
    token = await cloudflareToken(directory, controller.signal);
    if (!configuredAccount) {
      const identity = await wranglerJson(['whoami'], directory, controller.signal, { allowUnavailable: true });
      if (Array.isArray(identity?.accounts)) {
        accounts = identity.accounts.filter((account) => typeof account?.id === 'string' && accountIdPattern.test(account.id));
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }

  const selection = await withPrompts(controller, async (prompts) => {
    const { ask, confirm } = prompts;
    let accountId = configuredAccount || accounts[0]?.id;
    if (!configuredAccount && accounts.length > 1) {
      const choices = new Map(accounts.map((account, index) => [String(index + 1), account]));
      stdout.write('\nCloudflare accounts\n');
      for (const [option, account] of choices) {
        const label = typeof account.name === 'string' ? stripVTControlCharacters(account.name).replace(/[\r\n]/g, ' ') : '';
        stdout.write(`  ${option}. ${label || account.id}\n`);
      }
      stdout.write('  q. Cancel\n');
      const option = await ask('Select a Cloudflare account: ', (value) => choices.has(value) || value === 'q', 'Enter a listed option.');
      if (option === 'q') return null;
      accountId = choices.get(option).id;
    }
    if (!accountId) {
      stdout.write('Wrangler could not list your accounts. You can enter the account ID directly.\n');
      accountId = await ask('Cloudflare Account ID (or q to cancel): ',
        (value) => accountIdPattern.test(value) || value === 'q', 'Enter the 32-character account ID shown in Cloudflare, or q.');
      if (accountId === 'q') return null;
    }
    const cloudflare = relayConfigurator({ accountId, token }, controller.signal);
    const name = await chooseWorker(cloudflare.listWorkers, ask);
    if (!name) return null;
    const relay = await cloudflare.getRelay(name);
    const settings = await chooseSettings(relay, prompts);
    if (!settings || !await confirm(`Update ${settings.label.toLowerCase()} on "${name}"?`)) return null;
    return { cloudflare, relay, settings };
  });
  if (!selection) {
    stdout.write('Configuration canceled.\n');
    return;
  }
  const { cloudflare, relay, settings } = selection;
  if (settings.generatedToken) stdout.write(`Save this relay token and send it as X-Proxy-Token: ${settings.generatedToken}\n`);
  const changed = await cloudflare.updateRelay(relay, settings.changes);
  stdout.write(changed ? `Updated ${settings.label.toLowerCase()} on "${relay.name}".\n` : 'The setting already has that value.\n');
}

async function deploy({ config, secrets, generatedToken }, signal) {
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
    await runWrangler(args, {
      cwd: directory, signal, env: { ...wranglerEnv(), WRANGLER_OUTPUT_FILE_PATH: outputFile },
    });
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
