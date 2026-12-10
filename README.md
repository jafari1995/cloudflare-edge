# cloudflare-edge

Deploy a server-to-server HTTPS API relay to your Cloudflare account with one interactive command.

```sh
npx cloudflare-edge
```

Use Node.js 22.12 or later and run the command in an interactive terminal. Have a Cloudflare account with Workers access, an upstream API bearer token, and the public outbound IP addresses of the servers that will call the relay.

## Set up and deploy

1. **Name the Worker.** Choose a new name for a new relay, or use the existing name to update a relay.
2. **Choose the public hostname.** Leave it blank for a `workers.dev` address, or [use your own domain](#use-your-own-domain).
3. **Enter the upstream HTTPS URL.** Include its base path if it has one, such as `https://api.example.com/v2`.
4. **Allow callers by IP.** Enter their public IPv4 or IPv6 addresses or CIDR ranges, separated by commas.
5. **Set the credentials.** Enter the upstream API key. Leave the relay token blank to generate one, or enter your existing token to keep your callers working. Both prompts hide typed credentials. Save the generated relay token when the CLI displays it.
6. **Confirm the deployment.** Type `yes` and press Enter. Wrangler uses your Cloudflare session or opens your browser to sign in. It prints the Worker URL after deploying.

To validate your settings and build the Worker without entering credentials or signing in, run:

```sh
npx cloudflare-edge --dry-run
```

If version `0.1.0` prints `Deployment canceled.` immediately after `[y/N]`, run it again and type `yes` at the final prompt. In that version, pressing Enter alone declines the deployment. If Wrangler has already started, check the message above the cancellation for the Cloudflare error or confirmation it stopped at.

## Use your own domain

Run `npx cloudflare-edge` and enter a hostname at the custom-domain prompt. Use the hostname by itself, without `https://`, a port, a path, or a wildcard.

```text
Custom domain (leave blank for workers.dev): relay.example.com
```

The domain must belong to an active Cloudflare zone in the account you deploy to. For a new binding, choose a hostname with no conflicting DNS record. Cloudflare rejects a Custom Domain if the hostname already has a CNAME record. [Cloudflare Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

Wrangler binds the hostname to your Worker and disables its `workers.dev` address for that deployment. Cloudflare provisions the DNS record and TLS certificate. When redeploying, enter the custom hostname again to keep using it.

Once the hostname is active, test it from an allowlisted server.

```sh
curl 'https://relay.example.com/api/v1/items?limit=10' \
  -H 'X-Proxy-Token: YOUR_RELAY_TOKEN'
```

## Call your relay

From an allowlisted server, send a request to the Worker URL printed by Wrangler with the relay token in `X-Proxy-Token`. If you entered a custom domain, use that hostname in the request.

```sh
curl 'https://your-worker.your-subdomain.workers.dev/api/v1/items?limit=10' \
  -H 'X-Proxy-Token: YOUR_RELAY_TOKEN'
```

With `https://api.example.com/v2` as the upstream, this request goes to `https://api.example.com/v2/items?limit=10`. The relay replaces the inbound `/api/v1` prefix with the upstream base path and forwards the query. If the upstream URL has no base path, `/api/v1` maps to `/`. The relay adds the upstream bearer credential to the forwarded request.

## Add the relay to an existing Worker

Install the package in your Workers project.

```sh
npm install cloudflare-edge
```

To use the relay as the Worker’s entry point, re-export the default Worker.

```js
export { default } from 'cloudflare-edge';
```

If your Worker handles other routes, import `handleRequest` from `cloudflare-edge` and call `handleRequest(request, env)` for `/api/v1` and its subpaths. Pass the original request to preserve the path and query.

Set the following bindings in your Worker's **Settings → Variables and Secrets** before sending traffic. The interactive CLI sets these when it deploys a Worker for you.

| Binding | Type | Value |
| --- | --- | --- |
| `UPSTREAM_BASE_URL` | Variable | Fixed HTTPS URL, including its base path if needed. Omit credentials, query strings, and fragments. |
| `ALLOWED_IPS` | Variable | Comma-separated public caller IPs or CIDRs. Empty lists, invalid entries, and `/0` ranges are rejected. |
| `PROXY_TOKEN` | Secret | Shared token that callers send in `X-Proxy-Token`. Generate one with `openssl rand -hex 32`. |
| `UPSTREAM_API_KEY` | Secret | Upstream credential sent as `Authorization: Bearer <key>`. |

## Change the IP allowlist

For a deployed relay, run:

```sh
npx cloudflare-edge configure
```

Enter the existing Worker name, the **complete replacement list** of public caller IPs or CIDRs, your Cloudflare Account ID, and a Cloudflare API token with **Workers Scripts Write** access to that account. The token prompt hides input. The command also accepts `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` from your environment.

After you confirm, the command deploys a new version with the updated `ALLOWED_IPS` binding. It keeps the Worker code, hostname, upstream URL, and other bindings. The latest version must already be serving 100% of traffic. [Cloudflare Worker versions API](https://developers.cloudflare.com/api/workers/versions/latest/methods/edit/)

You can also edit `ALLOWED_IPS` and the other relay settings from your Worker's **Settings → Variables and Secrets** in the Cloudflare dashboard.

## Run from the GitHub source

Clone this repository and run the interactive command from its root.

```sh
npm ci
node bin/cloudflare-edge.js
```

To develop locally, run `npm test` and `npm run check`. Copy `.dev.vars.example` to `.dev.vars`, fill in your test settings, and run `npx wrangler dev --local-protocol https`. Use the HTTPS URL Wrangler prints and add `--insecure` to the example curl command for the local development certificate. Git ignores `.dev.vars`.

For manual deployment, use `npx wrangler login`, `npm run dry-run`, and `npm run deploy`. You can set secrets in the dashboard or run `npm run secret:proxy` and `npm run secret:api`. To use a custom domain, set `workers_dev` to `false` and add your Custom Domain in `wrangler.jsonc`.

## Relay behavior

The relay checks the caller token and Cloudflare’s `CF-Connecting-IP` header. It forwards the request method, body, and the `Accept`, `Content-Type`, and `Content-Encoding` headers. Upstream responses stream back with their status and applicable headers such as `Retry-After`. The relay strips cookies and connection-specific headers and returns redirects to the caller.

The request body limit is 10 MiB and the upstream timeout is 25 seconds. Browser CORS preflight returns `405` on API paths. Relay-generated errors include an `error.code` and `error.message` in the JSON body.

| Status | Meaning |
| --- | --- |
| `401` | The relay token is missing or invalid. |
| `403` | The caller IP is outside the allowlist. |
| `413` | The request body exceeds 10 MiB. |
| `502` | The relay could not reach the upstream API. |
| `503` | Required relay configuration is missing or invalid. |
| `504` | The upstream request timed out. |
