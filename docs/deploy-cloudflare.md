# Deploy your own Neuron on Cloudflare

Neuron is a zero-trust relay: it routes ciphertext and routing metadata only, and never decrypts, originates or modifies control traffic. A fully compromised Neuron costs availability, never control. Neuron is optional: on the LAN or the operator's own VPN, clients talk to the fleet directly over the same protocol.

## What a deployment does today

A deployment today proves the edge only: routing, the checks on paths, sizes and structure, rate limits, metrics and operator status.

- The coordinator link is not built yet, so every relay route answers `503 fleet_link_down` with `Retry-After: 5`.
- To run Neuron on a host of your own instead, see the [generic self-host guide](deploy-generic.md).
- Push notifications are not built yet.
- This repo has no deploy CI, by design. You deploy from your own environment.

## 1. Prerequisites

- A Cloudflare account, and an active zone (domain) owned by that account.
- A hostname in that zone for Neuron, such as `neuron.example.com`, with no existing CNAME record. A custom domain cannot sit on a hostname that has one.
- git, npm and Node 24 (the version in `.nvmrc`).
- Cloudflare credentials for wrangler, either of:
  - Option 1 (simplest): `npx wrangler login`, run from inside the checkout after the install in step 2, so that the pinned wrangler is used.
  - Option 2: an API token, set as shown below.
- Creating or deleting a Worker needs Admin-level access in the Cloudflare dashboard's role model.

For Option 2, give the token Account > Workers Scripts > Edit, and Zone > Workers Routes > Edit (also called Write) scoped to your zone. `wrangler tail` also needs Account > Workers Tail > Read. Alternatively, start from the "Edit Cloudflare Workers" token template, restricted to your account and zone.

Set the token in the shell you deploy from only after step 2's `npm ci` and checks, so that install scripts and tests never see it. To keep it out of your shell history, run this line alone, then paste the token and press Enter:

```sh
read -rs CLOUDFLARE_API_TOKEN
```

Then export it, along with your account ID:

```sh
export CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID=...
```

When you are done, run `unset CLOUDFLARE_API_TOKEN`. When you update (step 8), run `npm ci` and the checks before you set it again.

Check that your plan covers the two bindings Neuron uses:

- **Workers Analytics Engine** is available on Workers Free, capped at 100,000 data points written and 10,000 read queries a day. Paid includes 10 million writes and 1 million reads a month. Retention is three months. Neuron writes one point per request.
- **Rate limiting binding** is generally available. Its docs say nothing about plans.

Workers Free also caps requests at 100,000 a day per account. Over the cap, requests fail with Cloudflare error 1027.

If a binding is refused at deploy, you can remove it from your config, at a cost:

- Without `NEURON_METRICS`, no metrics are recorded.
- Without a `NEURON_LIMIT_*` binding, that limit lets everything through. This is a real loss of abuse resistance.

## 2. Get the code

No release tags exist yet, so pin a commit.

```sh
git clone https://github.com/diamondgate/cerebryte-neuron
cd cerebryte-neuron
COMMIT=...
git checkout "$COMMIT"
npm ci
```

`npm ci` runs install scripts only for packages approved in `allowScripts`, if your npm supports that setting. Check your npm version before you rely on it. `scripts/setup-dev.sh` is for contributors, and a deployment does not need it.

Optionally, run the checks:

```sh
npm test
npm run bundle:check --workspace @cerebryte-neuron/target-cloudflare
```

## 3. Make your config

`targets/cloudflare/wrangler.jsonc` is the reference config, with placeholders. Do not edit it in place. Copy it somewhere outside the checkout, such as your own private configuration repo, and edit the copy. Add `.wrangler/` to that repo's `.gitignore`, because wrangler writes temporary bundles next to the config.

| Field                                  | What to set                            |
| -------------------------------------- | -------------------------------------- |
| `main`                                 | Path to the checkout's `src/worker.ts` |
| `name`                                 | The Worker's name in your account      |
| `routes`                               | Your custom domain (see below)         |
| `vars.NEURON_FLEETS`                   | The fleets you serve (see below)       |
| `analytics_engine_datasets[0].dataset` | Your own dataset name                  |
| `ratelimits[*].namespace_id`           | Your own ids, unique in your account   |

**Paths.** `main` resolves relative to the config file's directory. Point it at `<checkout>/targets/cloudflare/src/worker.ts`, relative to your copy or as an absolute path. `$schema` is used only by editors, so drop it or fix its path.

**Route.** Add `routes`. Keep `workers_dev` and `preview_urls` at `false`, so the Worker has no `*.workers.dev` URL.

```jsonc
"routes": [{ "pattern": "neuron.example.com", "custom_domain": true }],
```

**Fleets.** Each fleet id is a lowercase UUID that comes from the fleet's vault or roster (engine side). You can list up to 64. Unknown fields are refused, and Cloudflare refuses to upload a version with an invalid value (see [If Cloudflare refuses an upload](#if-cloudflare-refuses-an-upload)). Every value here is public.

```jsonc
"vars": {
  "NEURON_FLEETS": "{\"fleets\":[{\"id\":\"00000000-0000-4000-8000-000000000000\"}]}",
},
```

**Dataset.** Two deployments that share a dataset have their counts summed.

**Rate limits.** Each `namespace_id` is a positive integer written as a string; the reference uses `1001` to `1003`. Bindings that share an id share counters, across Workers too. Keep the starting limits unless you have a reason to change them:

- 120 requests per 60 s per client address.
- 10 hellos per 60 s per address.
- 120 hellos per 60 s per fleet.

Each `period` must be 10 or 60. Counts are per Cloudflare location and approximate, so a burst can at first get more through than the limit.

**Leave these alone:**

- `compatibility_date` and `compatibility_flags`. `webcrypto_modern_algorithms` is needed for ML-DSA.
- The whole `observability` block and `logpush: false`. Workers Logs, invocation logs, traces, Issues and Logpush could each keep request URLs (which carry the fleet id), headers or client IPs, so Neuron keeps them off.

Those settings cover the Worker only. Your zone's HTTP analytics, Security Events and zone Logpush are separate, and `wrangler.jsonc` cannot turn them off. If that matters to you, review your zone settings.

## 4. First deploy

Run wrangler from `targets/cloudflare` inside the checkout, so that the checkout's own wrangler is used and `git rev-parse` sees the checkout. The commands in the rest of this guide assume that directory and this variable:

```sh
cd /path/to/cerebryte-neuron/targets/cloudflare
NEURON_CONFIG=/path/to/your/wrangler.jsonc
npx wrangler deploy --config "$NEURON_CONFIG" --message "neuron $(git rev-parse HEAD)"
```

`wrangler deploy` deletes variables set in the dashboard unless you pass `--keep-vars`. Neuron keeps all of its variables in the config.

### If Cloudflare refuses an upload

Neuron checks `NEURON_FLEETS` as it starts, and Cloudflare runs that startup when `wrangler deploy` uploads a new version. Cloudflare documents the result: a version with an invalid value is refused with error 10021, the version already live keeps serving, and on a first deploy nothing is deployed. wrangler ends like this:

```text
✘ [ERROR] A request to the Cloudflare API (/accounts/<account-id>/workers/scripts/<worker-name>…) failed.
  Uncaught ConfigError: fleet configuration: fleets.0.id is not valid (invalid_format)
  … [code: 10021]
```

The message names what is wrong, never the value:

| Message                                              | Cause                                                                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `fleet configuration is not JSON`                    | `NEURON_FLEETS` is not JSON                                                                                                                |
| `fleet configuration: <field> is not valid (<code>)` | A field is missing, unknown or mistyped, or a fleet id is not a lowercase UUID. More than 64 fleets gives `fleets is not valid (too_big)`. |
| `fleet configuration: fleets.<n>.id is listed twice` | A fleet is listed twice                                                                                                                    |

`wrangler deploy --dry-run` doesn't run the startup, so it doesn't catch these.

`wrangler secret put` does not run that startup check, so Cloudflare does not refuse an invalid operator token. Neuron does not stop for one either: it switches the operator status off, so that path answers 404 like an unknown path, even to the token you stored, and keeps relaying. While it lasts, every request is counted in `edge_config_errors_total{setting="operator_token"}`, which is `double5` in Analytics Engine (step 7). Step 5 checks the format before the upload.

## 5. Set the operator token

### What it guards

`NEURON_OPERATOR_TOKEN` is a Worker secret that guards `GET /v1/operator/status`. It grants reading that status and nothing else. It is not admission, and it gives no access to any fleet or its traffic.

The token is optional. Without it, or with an invalid one, the path answers everyone with 404, like an unknown path.

### Generate one

Use either command. The first prints 64 hex characters, and the second 43 base64url characters.

```sh
openssl rand -hex 32
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Save the result in your password manager before you set it. Never put it in `wrangler.jsonc`, a repo, a CI log or a shell history file. `.dev.vars` is only for local `wrangler dev`.

### Format rules

- 43 to 512 base64url characters: `A-Z`, `a-z`, `0-9`, `-`, `_`.
- A token that is all hex needs at least 64 characters.
- No whitespace and no `=` padding. wrangler trims trailing whitespace before it uploads; whitespace anywhere else makes the token invalid.

Neither Cloudflare nor Neuron refuses an invalid token. Neuron switches the operator status off instead: the path answers 404, as with no token, while the relay keeps running and `edge_config_errors_total{setting="operator_token"}` counts every request. So check the format before you put the token, as Option 1 below does.

### Set it

Deploy first (step 4), then put the secret. If the Worker doesn't exist yet, `secret put` creates a placeholder Worker. At a terminal it asks first, but when the input is piped it does so without asking.

Do not add a `vars` entry named `NEURON_OPERATOR_TOKEN` to your config. A `vars` entry with the same name as the secret replaces the secret and deletes it.

Never set secrets while running wrangler with `WRANGLER_LOG=debug` together with `WRANGLER_LOG_SANITIZE=false`, because the request body is then logged to wrangler's log directory.

Keep the token out of your shell history with either option.

Option 1: read it into a variable without echo, then pipe it in. Run this line alone, then paste the token and press Enter:

```sh
read -rs NEURON_OPERATOR_TOKEN
```

Then check its format and pipe it to wrangler. This works in bash and zsh:

```sh
if [[ "$NEURON_OPERATOR_TOKEN" =~ ^[A-Za-z0-9_-]+$ && ${#NEURON_OPERATOR_TOKEN} -ge 43 && ${#NEURON_OPERATOR_TOKEN} -le 512 && ( ! "$NEURON_OPERATOR_TOKEN" =~ ^[0-9A-Fa-f]+$ || ${#NEURON_OPERATOR_TOKEN} -ge 64 ) ]]; then
  printf %s "$NEURON_OPERATOR_TOKEN" | npx wrangler secret put NEURON_OPERATOR_TOKEN --config "$NEURON_CONFIG"
else
  echo 'Not a valid operator token: nothing was uploaded.' >&2
fi
```

If it prints `Not a valid operator token`, nothing was uploaded. Check that you pasted the whole token, or generate a new one as above, and run both steps again.

Option 2: run the command by itself and paste the token at the hidden prompt. This checks nothing before the upload, so check the status afterwards.

```sh
npx wrangler secret put NEURON_OPERATOR_TOKEN --config "$NEURON_CONFIG"
```

> **Warning:** when stdin is piped and empty, `wrangler secret put` sends an empty token, with only a warning. That empty token switches the operator status off, as any invalid token does, until you put a valid one. The format check in Option 1 prevents this.

The secret takes effect as soon as Cloudflare serves the new version: `secret put` makes a new version and deploys it. Later deploys do not delete it. After any `secret put`, check `/health`, then the status with the token (below). A 404 from the status while `/health` answers means the stored token is invalid or is not the one you hold (see [If you get a 404](#if-you-get-a-404)).

### Use it

If the variable is no longer set, run this line alone, then paste the token and press Enter:

```sh
read -rs NEURON_OPERATOR_TOKEN
```

Then request the status:

```sh
printf 'Authorization: Bearer %s\n' "$NEURON_OPERATOR_TOKEN" | curl -sS -H @- https://neuron.example.com/v1/operator/status
```

`printf` is built into the shell, so the token never shows in a process list. The header has exactly one space after `Bearer`. The scheme name is case-insensitive. When you are done, run `unset NEURON_OPERATOR_TOKEN`.

### Read the response

The response is sent with `Cache-Control: no-store`. For example:

```json
{
  "neuron": { "version": "0.0.0" },
  "engine": { "commit": "<40 hex digits>" },
  "fleets": [{ "id": "00000000-0000-4000-8000-000000000000", "link": "down" }],
  "limits": { "address": "bound", "addressSignIn": "bound", "fleetSignIn": "bound" },
  "metrics": "bound"
}
```

- `neuron.version` is the package version. It stays at `0.0.0` until releases exist, so it doesn't tell commits apart; the commit is in each deploy's `--message`.
- `engine.commit` is the commit of the engine specification Neuron is built against. It is not a Neuron commit.
- `fleets` lists the fleets from `NEURON_FLEETS`. `link` stays `down` until the coordinator link ships.
- Each entry in `limits`, and `metrics`, is `bound` or `unbound`. `unbound` means that binding is missing from your config, so the limit lets everything through, or no metrics are recorded.

### If you get a 404

Every authentication mistake returns a plain 404, identical to an unknown path, on purpose. Check these:

1. `secret put` ended with `Success! Uploaded secret NEURON_OPERATOR_TOKEN`, not an error, and the `--config` you passed names the Worker behind this hostname.
2. Your config has no `vars` entry named `NEURON_OPERATOR_TOKEN`, which would have replaced and deleted the secret.
3. The variable in your shell is not empty, and matches the token in your password manager.
4. The header is `Authorization: Bearer <token>`: the scheme in any case, exactly one space, then the token and nothing else.
5. The method is `GET` or `HEAD`.
6. The URL is your hostname followed by exactly `/v1/operator/status`, with no trailing slash and nothing percent-encoded. A query string is ignored.
7. You have not rolled back since you set the token. A rollback brings back the token the older version had, or none (step 9).
8. The stored token is valid. An invalid one switches the status off, so every request to it gets a 404, while the relay keeps running. You can see this in the metrics: `edge_config_errors_total{setting="operator_token"}` (`double5`, step 7) counts every request while it lasts. Put a valid token, checked as in [Set it](#set-it).

If `/health` fails too, the problem is not the token. Check the route: the hostname must be the one in your config's `routes`, it must point at the Worker you deployed and not the placeholder `secret put` can create, and a new custom domain can take a few minutes to get its certificate. On Workers Free, the account's 100,000 requests a day may be spent (Cloudflare error 1027).

### Rate limit

The limit is 120 requests a minute per address (an IPv6 address counts by its /64), counted per Cloudflare location and approximately, so a burst can at first get more through. Over the limit, every path except `/health` and `/openapi.json` gets 429 `{"reason":"rate_limited"}` with `Retry-After: 10`, before the token is checked.

### Rotate or remove it

To rotate:

1. Generate a new token.
2. Run `secret put` with it, checking its format as in [Set it](#set-it). The old token stops working as soon as Cloudflare serves the new version. An invalid new token does not stop the relay, but the status stays off until you put a valid one.
3. Update your password manager.
4. Check the status with the new token.

To remove it, after which the path answers 404 again:

```sh
npx wrangler secret delete NEURON_OPERATOR_TOKEN --config "$NEURON_CONFIG"
```

### If it leaks

Rotate it. The holder can read the operator status: the Neuron version, the engine commit, the fleet ids you serve, their link state, and which bindings are present. They get no access to any fleet or its traffic.

## 6. Smoke test

| Request                                             | Expected answer                                          |
| --------------------------------------------------- | -------------------------------------------------------- |
| `GET /health`                                       | `{"status":"ok"}`                                        |
| `GET /openapi.json`                                 | The API document                                         |
| `GET /v1/fleets/<fleet-uuid>/sessions/responder`    | 503 `{"reason":"fleet_link_down"}` with `Retry-After: 5` |
| The same, with a fleet id that is not in the config | 404 `{"reason":"not_found"}`                             |

Set `FLEET_ID` to a fleet id from your config:

```sh
FLEET_ID=...
curl -sS https://neuron.example.com/health
curl -sS https://neuron.example.com/openapi.json
curl -i "https://neuron.example.com/v1/fleets/$FLEET_ID/sessions/responder"
```

The 503 is expected until the coordinator link exists. Right after a first deploy on a new custom domain, Cloudflare can answer error 1104 for a few seconds; retry. Then check the operator status as in step 5.

To debug, stream live events:

```sh
npx wrangler tail --config "$NEURON_CONFIG"
```

The events are not stored, but they show request details in your terminal.

## 7. Metrics

Neuron writes one Analytics Engine data point per answered request. [`targets/cloudflare/src/metrics.ts`](../targets/cloudflare/src/metrics.ts) defines the columns. `double5` is 1 on each point answered while the operator token is invalid, so `SUM(_sample_interval * double5)` (`edge_config_errors_total`) above 0 over the last few minutes means the stored token needs replacing. Over a longer window it stays above 0 for a while after a valid token is put back, so check a fix over a window that starts after it.

To query them, you need an API token with Account > Account Analytics > Read. This example counts requests by operation and status over the last day. Replace `neuron_metrics` with your dataset name.

Run this line alone, then paste the API token and press Enter:

```sh
read -rs CF_API_TOKEN
```

Then run the query:

```sh
ACCOUNT_ID=...
curl -sS "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  -H @<(printf 'Authorization: Bearer %s\n' "$CF_API_TOKEN") \
  --data-binary @- <<'SQL'
SELECT blob1 AS operation, blob2 AS status, SUM(_sample_interval * double1) AS requests
FROM neuron_metrics
WHERE timestamp > NOW() - INTERVAL '1' DAY
GROUP BY operation, status
ORDER BY requests DESC
SQL
```

## 8. Update

1. From the checkout root, note the current commit, then fetch and check out the newer one, install and check:

   ```sh
   OLD=$(git rev-parse HEAD)
   git fetch
   NEW_COMMIT=...
   git checkout "$NEW_COMMIT"
   npm ci
   npm test
   npm run bundle:check --workspace @cerebryte-neuron/target-cloudflare
   ```

2. Compare the reference config between the two commits, and copy any new field into yours. A binding or variable that your copy lacks leaves that feature off.

   ```sh
   git diff "$OLD" HEAD -- targets/cloudflare/wrangler.jsonc
   ```

3. Deploy again as in step 4.
4. Check the operator status. Its `bound` and `unbound` values show missing bindings.

## 9. Roll back

List your deployments to find the version ID:

```sh
npx wrangler deployments list --config "$NEURON_CONFIG"
```

Then roll back to it:

```sh
VERSION_ID=...
npx wrangler rollback "$VERSION_ID" --config "$NEURON_CONFIG"
```

The chosen version becomes the active deployment at once. Keep in mind:

- A rollback brings back that version's code, `NEURON_FLEETS` and bindings.
- If a secret has changed since that version, wrangler asks for confirmation. Confirming restores that version's token. After a token leak, don't confirm; deploy a fixed commit instead.
- After a rollback, `secret put` and `secret delete` fail until you deploy again. Check out the commit you mean to serve first.
- Bound resources are not rolled back.
- Only the 100 most recent versions can be rolled back to.

## 10. Remove

```sh
npx wrangler delete --config "$NEURON_CONFIG"
```

This deletes the Worker, and its secrets with it. wrangler may print a warning about a missing Memberships permission and still delete the Worker; to confirm, run `npx wrangler deployments list --config "$NEURON_CONFIG"`, which should no longer find it. If the hostname afterwards answers Cloudflare error 1016, a DNS record still points somewhere: check the zone for a leftover record. Cloudflare does not document whether the Analytics Engine dataset survives. The dataset is not scoped to the Worker, so assume the data stays until its three-month retention runs out.
