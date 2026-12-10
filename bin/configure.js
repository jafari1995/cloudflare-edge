import { stripVTControlCharacters } from 'node:util';

export function relayConfigurator({ accountId, token }, signal, fetchRequest = fetch) {
  const accountUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers`;

  async function request(resource, method = 'GET', body) {
    const response = await fetchRequest(`${accountUrl}${resource}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const data = await response.json().catch(() => null);
    if (response.ok && data?.success === true) return data;

    const containsSecret = Object.values(body?.env ?? {}).some((binding) => binding?.type === 'secret_text');
    const apiError = data?.errors?.[0];
    const details = containsSecret ? null : apiError?.message;
    const message = typeof details === 'string'
      ? ` ${stripVTControlCharacters(details).replaceAll(token, '[redacted]')}`
      : '';
    const code = Number.isInteger(apiError?.code) ? ` (Cloudflare code ${apiError.code})` : '';
    throw new Error(`Cloudflare API ${method} ${resource.split('?')[0]} returned HTTP ${response.status}${code}.${message}`);
  }

  async function listWorkers(page) {
    const data = await request(`/workers?page=${page}&per_page=10&order_by=name&order=asc`);
    if (!Array.isArray(data.result)) throw new Error('Cloudflare did not return a Worker list.');
    return { names: data.result.map(({ name }) => name), hasNext: page < (data.result_info?.total_pages ?? 1) };
  }

  function workerPaths(name) {
    const workerName = encodeURIComponent(name);
    return { versions: `/workers/${workerName}/versions`, deployments: `/scripts/${workerName}/deployments` };
  }

  async function activeDeployment(deployments) {
    const { result } = await request(`${deployments}?per_page=1`);
    return result?.deployments?.[0];
  }

  async function getRelay(name) {
    const { versions, deployments } = workerPaths(name);
    const [{ result: versionList }, deployed] = await Promise.all([
      request(`${versions}?per_page=1`),
      activeDeployment(deployments),
    ]);
    const latest = versionList?.[0];
    if (!latest?.id || !Number.isInteger(latest.number) || !deployed?.id ||
        deployed.versions?.length !== 1 || deployed.versions[0].percentage !== 100 ||
        deployed.versions[0].version_id !== latest.id) {
      throw new Error('The latest Worker version must be serving 100% of traffic before this command can update it. Check Deployments in the Cloudflare dashboard.');
    }
    if (latest.env?.PROXY_TOKEN?.type !== 'secret_text' || latest.env?.UPSTREAM_BASE_URL?.type !== 'plain_text') {
      throw new Error('This Worker is missing the relay bindings PROXY_TOKEN and UPSTREAM_BASE_URL. Choose the Worker that hosts your relay.');
    }
    return { name, versionId: latest.id, versionNumber: latest.number, deploymentId: deployed.id, env: latest.env };
  }

  async function updateRelay(relay, changes) {
    const env = Object.fromEntries(Object.entries(changes).filter(([name, next]) => {
      const current = relay.env[name];
      if (next === null) return current !== undefined;
      return next.type !== 'plain_text' || current?.type !== 'plain_text' || next.text !== current.text;
    }));
    if (!Object.keys(env).length) return false;

    const current = await getRelay(relay.name);
    if (current.versionId !== relay.versionId || current.deploymentId !== relay.deploymentId) {
      throw new Error('The Worker changed while you were editing its settings. Run configure again to review the current deployment.');
    }
    const { versions, deployments } = workerPaths(relay.name);
    const { result: updated } = await request(`${versions}/latest?deploy=false`, 'PATCH', { env });
    if (!updated?.id || updated.number !== relay.versionNumber + 1) {
      throw new Error('The Worker version changed during the update. Review the versions in Cloudflare before deploying the new settings.');
    }
    try {
      const active = await activeDeployment(deployments);
      if (active?.id !== relay.deploymentId) throw new Error('The active deployment changed during the update.');
      await request(deployments, 'POST', {
        strategy: 'percentage',
        versions: [{ version_id: updated.id, percentage: 100 }],
      });
    } catch (error) {
      throw new Error(`Settings version ${updated.id} was created, but its deployment was not confirmed. Check Deployments before retrying. ${error.message}`);
    }
    return true;
  }

  return { listWorkers, getRelay, updateRelay };
}
