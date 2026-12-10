import { stripVTControlCharacters } from 'node:util';

export async function updateAllowlist({ accountId, name, token, allowedIps }, signal, fetchRequest = fetch) {
  const accountUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers`;
  const workerName = encodeURIComponent(name);
  const versions = `/workers/${workerName}/versions`;
  const deployments = `/scripts/${workerName}/deployments`;

  async function request(resource, method = 'GET', body) {
    const response = await fetchRequest(`${accountUrl}${resource}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.success === true) return data.result;

    const details = data?.errors?.[0]?.message;
    const message = typeof details === 'string'
      ? ` ${stripVTControlCharacters(details).replaceAll(token, '[redacted]')}`
      : '';
    throw new Error(`Cloudflare API ${method} ${resource.split('?')[0]} returned HTTP ${response.status}.${message}`);
  }

  const [versionList, active] = await Promise.all([
    request(`${versions}?per_page=1`),
    request(`${deployments}?per_page=1`),
  ]);
  const latest = versionList?.[0];
  const deployed = active?.deployments?.[0];
  if (!latest?.id || !Number.isInteger(latest.number) || !deployed?.id ||
      deployed.versions?.length !== 1 || deployed.versions[0].percentage !== 100 ||
      deployed.versions[0].version_id !== latest.id) {
    throw new Error('The latest Worker version must be serving 100% of traffic before this command can update it. Check Deployments in the Cloudflare dashboard.');
  }
  const upstreamAuthMode = latest.env?.UPSTREAM_AUTH_MODE?.text ?? 'bearer';
  if (latest.env?.PROXY_TOKEN?.type !== 'secret_text' ||
      (upstreamAuthMode !== 'none' && latest.env?.UPSTREAM_API_KEY?.type !== 'secret_text')) {
    throw new Error('The Worker is missing PROXY_TOKEN or the API key required for Bearer auth. Check the Worker name and account.');
  }
  if (latest.env?.ALLOWED_IPS?.type === 'plain_text' && latest.env.ALLOWED_IPS.text === allowedIps) return false;

  const updated = await request(`${versions}/latest?deploy=false`, 'PATCH', {
    env: { ALLOWED_IPS: { type: 'plain_text', text: allowedIps } },
  });
  if (!updated?.id || updated.number !== latest.number + 1) {
    throw new Error('The Worker version changed during the update. Review the versions in Cloudflare before deploying the new allowlist.');
  }
  try {
    const current = await request(`${deployments}?per_page=1`);
    if (current?.deployments?.[0]?.id !== deployed.id) {
      throw new Error('The active deployment changed during the update.');
    }
    await request(deployments, 'POST', {
      strategy: 'percentage',
      versions: [{ version_id: updated.id, percentage: 100 }],
    });
  } catch (error) {
    throw new Error(`Allowlist version ${updated.id} was created, but its deployment was not confirmed. Check Deployments before retrying. ${error.message}`);
  }
  return true;
}
