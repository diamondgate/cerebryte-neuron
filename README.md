# cerebryte-neuron

Zero-trust cloud mediator for Cerebryte — relays end-to-end-encrypted control traffic and push notifications between mobile clients and on-prem fleets; reference deployments for Cloudflare and generic hosts

## Contributing

After cloning, run once:

```sh
scripts/setup-dev.sh
```

It installs [gitleaks](https://github.com/gitleaks/gitleaks) (via Homebrew where available) and enables the repo's git hooks from `.githooks/`. The pre-commit hook blocks any commit whose staged changes contain a secret. The `gitleaks` GitHub Actions workflow runs the same check on every pull request and push to `main`, and GitHub push protection blocks known secret formats at push time.

When bumping gitleaks, keep the local version and `GITLEAKS_VERSION` in `.github/workflows/gitleaks.yml` in step.

### Development

`packages/core` is runtime-neutral and shared by the Cloudflare target (`targets/cloudflare`) and the planned generic binary.

```sh
nvm use            # Node version from .nvmrc
npm ci
npm run typecheck
npm run lint
npm run format:check
npm test
```

### Issues

Issues follow the Cerebryte project's [issue conventions](https://github.com/diamondgate/cerebryte/blob/main/CONTRIBUTING.md#issues): titles read `Area: plain sentence`, every issue carries one type label (`bug`, `enhancement` or `documentation`, plus `security`, `github-actions` or `deferred` where they fit), and the **Bug** and **Enhancement** forms set the body sections. Report security vulnerabilities privately through GitHub's vulnerability reporting, never in a public issue.
