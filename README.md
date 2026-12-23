# cerebryte-neuron

Zero-trust cloud mediator for Cerebryte — relays end-to-end-encrypted control traffic and push notifications between mobile clients and on-prem fleets; reference deployments for Cloudflare and generic hosts

## Deploying

To run your own Neuron, follow the [Cloudflare self-deploy guide](docs/deploy-cloudflare.md), or run the generic binary on a host of your own.

### Generic binary

`targets/node` serves the same API and protocol as the Worker, on any host with Node.js 24. Build it, with core, and run it with `node`:

```sh
npm ci
npm run typecheck   # builds targets/node/dist
NEURON_FLEETS='{"fleets":[{"id":"<fleet UUID, lowercase>"}]}' node targets/node/dist/main.js
```

It takes its settings from the environment alone, and no secret:

| Variable                 | Default          | Meaning                                                                                                                                                |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NEURON_FLEETS`          | required         | The fleets it serves, the JSON the Worker's `NEURON_FLEETS` takes.                                                                                     |
| `NEURON_LISTEN`          | `127.0.0.1:8080` | The public listener, an IP address and a port, IPv6 in brackets. `0.0.0.0:8080` or `[::]:8080` listens on every interface, as in a container.          |
| `NEURON_OPERATOR_LISTEN` | `127.0.0.1:9090` | The operator listener, which must be a loopback address (127.0.0.0/8 or `::1`).                                                                        |
| `NEURON_TRUSTED_PROXIES` | none             | The proxies trusted to forward the client's address: IPv4 and IPv6 addresses and CIDR blocks, separated by commas, such as `127.0.0.1, 2001:db8::/32`. |
| `NEURON_MAX_CONNECTIONS` | `1024`           | The most connections the public listener holds at once, an integer from 1 to 16384.                                                                    |

An empty variable is taken as unset. One that is missing or invalid stops the binary before it listens, exiting 1 with a line that names the variable and never quotes its value. As it starts, it logs the number of fleets and where each listener listens; on SIGTERM or SIGINT it stops taking connections, closes those with no request in flight, lets the requests in flight finish for up to 5 seconds, and exits 0. A second signal while it stops exits 1 at once.

**Plain HTTP.** The binary speaks HTTP/1.1 without TLS. Put a reverse proxy or a tunnel that terminates TLS in front of it, for example one on the same host forwarding `https://neuron.example.com` to `127.0.0.1:8080`, and have it keep idle connections to the binary for under 5 seconds, the binary's keep-alive timeout. The proxy must also send the binary one framing of each body it forwards, normalizing `Transfer-Encoding`, so that the two never read one request two ways.

**Bounds.** The public listener closes a connection past `NEURON_MAX_CONNECTIONS` as it accepts it. The body bytes it holds for the edge are held to 128 MiB in all. A body is charged its bytes as they arrive, never the length it declares, so a client that sends nothing holds nothing, and its bytes are returned once the edge has answered it. Past 128 MiB, a body waits, its connection no longer read, and every body waiting is let on again as soon as the bytes held fall below 128 MiB. The body that has held bytes longest never waits, so some body always completes: a body waits only while the bodies holding the budget are read and answered, each within the 60 seconds any request may take to arrive. `neuron_http_errors_total` counts a connection past the cap as `connection_cap` and each body made to wait as `body_budget`, and `neuron_http_body_held_bytes` gives the bytes held.

**Sizing.** Besides the 128 MiB of bodies, and the edge's buffers for them, which can reach about twice that, count about 192 KiB for each connection: about 128 KiB for what Node reads of a connection it has stopped reading, and up to one 64 KiB chunk for each body being read past the budget. At the default of 1024 connections, that is about 192 MiB more.

**Client addresses.** The rate limits count by the client's address. That is the socket's peer, unless the peer is listed in `NEURON_TRUSTED_PROXIES`. From a listed peer, the binary reads `X-Forwarded-For`, every instance in order, from the right: it skips listed addresses and takes the first that is not listed. An entry that is not a plain IP address (with a port, a host name, `unknown`) stops it at the last listed hop, and a chain of listed addresses alone, or no header, gives the leftmost listed hop: a proxy's clients then share its allowance, and are never left unlimited. No other header, `Forwarded`, `X-Real-IP` or any other, is read. List only proxies that append the address they saw to `X-Forwarded-For`, since a listed proxy that passes on the header as its client sent it lets that client choose its own address; a block wider than /8 for IPv4 or /7 for IPv6, such as `0.0.0.0/0` or `::/0`, is refused for that reason. That is a sanity floor, not a rule for what to list: list your proxies' own addresses, or the narrowest blocks that hold them. With none listed, every client of a proxy on the same host shares the proxy's allowance, and the binary warns once, by the variable's name, when a request comes from loopback.

**Operator listener.** `GET /status` gives the status the Worker serves at `/v1/operator/status`, and `GET /metrics` every metric in the Prometheus text format. Loopback is its gate, so it takes no token, and the public listener serves neither. It answers 404 to a request whose `Host` is not its own address and port or `localhost` and its port (either without the port when it is 80), so that a web page whose name is rebound to loopback cannot read it.

## Contributing

After cloning, run once:

```sh
scripts/setup-dev.sh
```

It installs [gitleaks](https://github.com/gitleaks/gitleaks) (via Homebrew where available) and enables the repo's git hooks from `.githooks/`. The pre-commit hook blocks any commit whose staged changes contain a secret. The `gitleaks` GitHub Actions workflow runs the same check on every pull request and push to `main`, and GitHub push protection blocks known secret formats at push time.

When bumping gitleaks, keep the local version and `GITLEAKS_VERSION` in `.github/workflows/gitleaks.yml` in step.

### Development

`packages/core` is runtime-neutral and shared by the Cloudflare target (`targets/cloudflare`) and the generic binary (`targets/node`).

`packages/conformance` is the black-box conformance suite: the edge's contract, checked through requests and answers alone, against the engine's vectors. `npm test` runs it against core's edge in process (`packages/core/src/conformance.test.ts`), against the Worker inside workerd (`targets/cloudflare/test/conformance.test.ts`) and against the generic binary over sockets (`targets/node/test/conformance.test.ts`); a new target runs it too. The generic binary's tests build it first, and run `targets/node/dist/main.js` as it ships.

```sh
nvm use            # Node version from .nvmrc
npm ci
npm run typecheck
npm run lint
npm run format:check
npm test
npm run spec:check   # spec/engine matches the pinned engine commit
npm run types:check --workspace @cerebryte-neuron/target-cloudflare    # Worker types match wrangler.jsonc
npm run bundle:check --workspace @cerebryte-neuron/target-cloudflare   # the Worker bundles from source
npm run bundle:check --workspace @cerebryte-neuron/target-node         # the binary bundles into one file, and runs
```

CI runs all of these. After changing `targets/cloudflare/wrangler.jsonc` or bumping wrangler, regenerate the Worker types with `npm run types --workspace @cerebryte-neuron/target-cloudflare` and commit `worker-configuration.d.ts`. The `types` and `types:check` scripts pass wrangler `--env-file /dev/null`, so the types never take a name from a local `.dev.vars` or `.env`.

The Worker's one secret, `NEURON_OPERATOR_TOKEN`, guards the read-only operator status at `/v1/operator/status`; without it, or with an invalid one, that path answers as one Neuron does not serve, and the relay keeps running. For `wrangler dev`, copy `targets/cloudflare/.dev.vars.example` to `.dev.vars`, which git ignores, and generate a token as it says. A deployment sets it with `wrangler secret put`, never in `wrangler.jsonc`.

The API is OpenAPI-first: `openapi/neuron.openapi.json` is the committed document the app serves at `/openapi.json`, and `npm test` fails when the two differ. After changing a route, run `npm run openapi:write` and commit the result.

The engine's protocol test vectors are vendored in `spec/engine/`, pinned to an engine commit; move the pin with `node scripts/sync-engine-spec.mjs <commit>`.

The Worker bundles and tests `packages/core` from its TypeScript source, so neither needs a build first; `npm run typecheck` builds `dist/` for consumers that need compiled output.

Install scripts run only for packages approved in `allowScripts` in `package.json` (`strict-allow-scripts` in `.npmrc`). A new dependency with an install script fails `npm ci` until it is reviewed and approved with `npm approve-scripts <package>`.

### Issues

Issues follow the Cerebryte project's [issue conventions](https://github.com/diamondgate/cerebryte/blob/main/CONTRIBUTING.md#issues): titles read `Area: plain sentence`, every issue carries one type label (`bug`, `enhancement` or `documentation`, plus `security`, `github-actions` or `deferred` where they fit), and the **Bug** and **Enhancement** forms set the body sections. Report security vulnerabilities privately through GitHub's vulnerability reporting, never in a public issue.
