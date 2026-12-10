# cloudflare-edge

Deploy a server-to-server HTTPS API relay to your Cloudflare account with one interactive command.

```sh
npx cloudflare-edge
```

Use Node.js 22.12 or later and run the command in an interactive terminal. Have a Cloudflare account with Workers access, the public outbound IP addresses of the servers that will call the relay, and any credentials your upstream API requires.

Optional Bearer authentication and custom upstream headers require **`0.1.2` or later**. If npm installs `0.1.1`, which requires a Bearer token, [run the CLI from the GitHub source](#run-from-the-github-source) to use the newer prompts.

## Set up and deploy

1. **Name the Worker.** Choose a new name for a new relay, or use the existing name to update a relay.
2. **Choose the public hostname.** Leave it blank for a `workers.dev` address, or [use your own domain](#use-your-own-domain).
3. **Enter the upstream HTTPS URL.** Include its base path if it has one, such as `https://api.example.com/v2`.
4. **Allow callers by IP.** Enter their public IPv4 or IPv6 addresses or CIDR ranges, separated by commas.
5. **Configure upstream authentication.** Enter your Bearer token. With `0.1.2` or later, you can leave it blank and press Enter to skip Bearer auth, then [add upstream headers](#upstream-authentication-and-headers) as needed.
6. **Set the relay token.** Leave this prompt blank to generate a caller token, or enter your existing one. Save the generated token when the CLI displays it.
7. **Confirm the deployment.** Type `yes` and press Enter. Wrangler uses your Cloudflare session or opens your browser to sign in. It prints the Worker URL after deploying.

To validate your inputs and build the Worker locally, run:

```sh
npx cloudflare-edge --dry-run
```

Cloudflare checks account access and custom-domain availability during deployment.

If version `0.1.0` prints `Deployment canceled.` immediately after `[y/N]`, run it again and type `yes` at the final prompt. In that version, pressing Enter alone declines the deployment. If Wrangler has already started, check the message above the cancellation for the Cloudflare error or confirmation it stopped at.

## Upstream authentication and headers

These options are available in `0.1.2` or later.

- **Bearer token.** Enter the token at the first upstream authentication prompt. The Worker sends it as `Authorization: Bearer <token>`.
- **API key header or another authorization scheme.** Leave the Bearer token blank. At the header prompts, enter a name such as `X-API-Key`, then its value. For an API that uses another `Authorization` scheme, enter `Authorization` as the header name and supply the full value, including the scheme.
- **Upstream without authentication.** Leave the Bearer token blank and press Enter at the header-name prompt to finish.

Add headers one at a time. Press Enter at the next header-name prompt when you’re done. You can also add headers alongside Bearer authentication. Enter each header name once. The CLI hides token and header values and stores them as Worker secrets. Callers still use `X-Proxy-Token` to authenticate to the relay.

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

With `https://api.example.com/v2` as the upstream, this request goes to `https://api.example.com/v2/items?limit=10`. The relay replaces the inbound `/api/v1` prefix with the upstream base path and forwards the query. If the upstream URL has no base path, `/api/v1` maps to `/`. The relay adds any configured upstream authentication and headers.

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
| `UPSTREAM_AUTH_MODE` | Variable | Available in `0.1.2` or later. Defaults to `bearer`. Set to `none` to skip automatic Bearer authorization. |
| `UPSTREAM_API_KEY` | Secret | Required in `bearer` mode and on `0.1.1`. Sent as `Authorization: Bearer <key>`. |
| `UPSTREAM_HEADERS` | Secret | Available in `0.1.2` or later. Optional JSON object with string values, such as `{"X-API-Key":"your-key","X-Api-Version":"2026-01"}`. Set `UPSTREAM_AUTH_MODE=none` to supply a manual `Authorization` header. Use `{}` to clear the extra headers. |

## Manage an existing relay

Use the configuration menu in `0.1.3` or later. Run `npx cloudflare-edge configure`, or run it from a [GitHub checkout](#run-from-the-github-source):

```sh
node bin/cloudflare-edge.js configure
```

Starting with `0.1.4`, `configure` reuses your Wrangler sign-in or opens your browser when you need to sign in. It selects a single Cloudflare account automatically and lets you choose if you have several. [Wrangler authentication](https://developers.cloudflare.com/workers/wrangler/commands/general/#auth-token)

If you already use an API token with **Workers Scripts Write** access, set `CLOUDFLARE_API_TOKEN` in your environment. Set `CLOUDFLARE_ACCOUNT_ID` to select an account directly. The CLI asks for an account ID if Wrangler cannot list accounts. In `0.1.3`, the menu asks for both values unless they are set in your environment.

Choose your relay's Worker from the account list, then select a setting:

- **Caller IP allowlist.** Enter the complete replacement list of public IPs or CIDR ranges.
- **Upstream HTTPS URL.** When changing the origin, enter the new API's credentials and headers so the old credentials stay with the old origin.
- **Upstream authentication and headers.** Replace the token and header list. On Workers set up with the older Bearer-only CLI, this option replaces the Bearer key.
- **Additional upstream headers.** Replace the list while keeping the current authentication mode and Bearer key. This option is available for Workers set up with optional upstream auth.
- **Relay token.** Enter a new `X-Proxy-Token` value or leave it blank to generate one. Update callers to use it after the change deploys.

After confirmation, the CLI deploys a version with the edited bindings. The latest Worker version must already be serving 100% of traffic. [Cloudflare Worker versions API](https://developers.cloudflare.com/api/workers/versions/latest/methods/edit/)

In `0.1.1` and `0.1.2`, `npx cloudflare-edge configure` asks for the Worker name and updates the IP allowlist. The Cloudflare dashboard also lets you edit the relay bindings under **Settings → Variables and Secrets**.

## Run from the GitHub source

Clone this repository and run the interactive CLI from its root.

```sh
git clone https://github.com/jafari1995/cloudflare-edge.git
cd cloudflare-edge
npm ci
node bin/cloudflare-edge.js
```

For local development, copy `.dev.vars.example` to `.dev.vars` and fill in your test settings. Git ignores `.dev.vars`.

```sh
npm test
npm run check
npx wrangler dev --local-protocol https
```

Use the HTTPS address Wrangler prints. This example uses the default local port and `--insecure` for the local development certificate.

```sh
curl --insecure 'https://localhost:8787/api/v1/items' \
  -H 'X-Proxy-Token: YOUR_LOCAL_RELAY_TOKEN'
```

For manual deployment, set your Worker name in `wrangler.jsonc`, then run `npx wrangler login`, `npm run dry-run`, and `npm run deploy`. Add the [Worker bindings](#add-the-relay-to-an-existing-worker) in the Cloudflare dashboard before sending traffic. For a custom domain, add the hostname to `routes` with `custom_domain: true` and set `workers_dev` to `false`.

## Relay behavior

The relay checks the caller token and Cloudflare’s `CF-Connecting-IP` header. It forwards the request method, body, and the client’s `Accept`, `Content-Type`, and `Content-Encoding` headers. A configured header takes precedence over a client header with the same name. The relay reserves headers such as `Host`, `Connection`, `Cookie`, and `X-Proxy-Token`. Upstream responses stream back with their status and applicable headers such as `Retry-After`. The relay strips cookies and connection-specific response headers and returns redirects to the caller.

The request body limit is 10 MiB and the upstream timeout is 25 seconds. Browser CORS preflight returns `405` on API paths. Relay-generated errors include an `error.code` and `error.message` in the JSON body.

| Status | Meaning |
| --- | --- |
| `401` | The relay token is missing or invalid. |
| `403` | The caller IP is outside the allowlist. |
| `413` | The request body exceeds 10 MiB. |
| `502` | The relay could not reach the upstream API. |
| `503` | Required relay configuration is missing or invalid. |
| `504` | The upstream request timed out. |
