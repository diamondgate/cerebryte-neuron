# cerebryte-neuron

Zero-trust cloud mediator for Cerebryte — relays end-to-end-encrypted control traffic and push notifications between mobile clients and on-prem fleets; reference deployments for Cloudflare and generic hosts

## Deploying

To run your own Neuron, follow the [Cloudflare self-deploy guide](docs/deploy-cloudflare.md), or the [generic self-host guide](docs/deploy-generic.md) for a host of your own.

### Generic binary

`targets/node` serves the same API and protocol as the Worker, on any host with Node.js 24, behind a reverse proxy that terminates TLS. It builds into one file, `targets/node/dist/neuron.mjs`, which needs nothing but Node to run, and takes its settings from the environment alone, and no secret. `targets/node/Dockerfile` and `targets/node/neuron.service` are an example image and an example systemd unit. The [generic self-host guide](docs/deploy-generic.md) has its settings, bounds and sizing, and how to run it, put a proxy in front and trust that proxy.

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
