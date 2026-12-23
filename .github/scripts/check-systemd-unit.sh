#!/usr/bin/env bash
# Checks the example unit, targets/node/neuron.service, on the CI runner's systemd: that
# systemd-analyze verify finds no warning in it (no unknown section or directive, no invalid
# value, an ExecStart that can run), and that, installed as docs/deploy-generic.md installs it,
# with all its sandboxing, it starts, serves, and stops with exit 0. Only ExecStart's node
# differs: the runner's Node 24, which is not at /usr/bin/node. It proves the unit on this one
# systemd version alone. Run it after `npm run bundle:check` for targets/node; it needs sudo,
# which the runner has.
set -euo pipefail

unit=targets/node/neuron.service
fleet=00000000-0000-4000-8000-000000000000
node=$(command -v node)
# Directories of their own: verify prefers any other unit file beside the one it checks.
copy="$RUNNER_TEMP/unit/neuron.service"
broken="$RUNNER_TEMP/unit-broken/neuron.service"
trap 'sudo systemctl stop neuron.service 2>/dev/null || true' EXIT

fail() {
  echo "check-systemd-unit: $1" >&2
  sudo journalctl -u neuron.service --no-pager >&2 || true
  exit 1
}

# --recursive-errors=no exits non-zero on a warning in the unit itself, and only then: a warning
# in a unit it depends on, which is the runner's, does not fail the check. systemd 250 added it.
version=$(systemd-analyze --version | sed -n 's/^systemd \([0-9]*\).*/\1/p')
[ "${version:-0}" -ge 250 ] || fail "systemd ${version:-unknown} is older than 250"
verify() { systemd-analyze verify --recursive-errors=no --man=no "$1"; }

execstart='ExecStart=/usr/bin/node /opt/neuron/neuron.mjs'
grep -qx "$execstart" "$unit" || fail "$unit does not start /usr/bin/node /opt/neuron/neuron.mjs"
mkdir -p "$(dirname "$copy")" "$(dirname "$broken")"
sed "s|^$execstart\$|ExecStart=$node /opt/neuron/neuron.mjs|" "$unit" > "$copy"

sudo install -D -m 0644 targets/node/dist/neuron.mjs /opt/neuron/neuron.mjs
sudo install -d -m 0755 /etc/neuron
# Unquoted, as the guide writes it, so that one file serves systemd and docker --env-file alike.
printf 'NEURON_FLEETS={"fleets":[{"id":"%s"}]}\nNEURON_TRUSTED_PROXIES=127.0.0.1, ::1\n' "$fleet" |
  sudo tee /etc/neuron/neuron.env >/dev/null
sudo chmod 0600 /etc/neuron/neuron.env

# With the bundle and its settings in place, as on a host. The check itself first: a directive
# systemd does not know must fail it.
{ cat "$copy"; printf 'NoSuchDirective=yes\n'; } > "$broken"
if verify "$broken" 2>/dev/null; then fail 'verify let an unknown directive through'; fi
verify "$copy" || fail "systemd-analyze verify warned of $unit"

sudo install -m 0644 "$copy" /etc/systemd/system/neuron.service
sudo systemctl daemon-reload
sudo systemctl start neuron.service

served=false
for _ in $(seq 50); do
  [ "$(systemctl is-active neuron.service)" != failed ] || fail 'the unit failed'
  if curl -fsS http://127.0.0.1:9090/status 2>/dev/null | grep -q "\"id\":\"$fleet\""; then
    served=true && break
  fi
  sleep 0.2
done
[ "$served" = true ] || fail 'the operator listener never served the status'
[ "$(curl -fsS http://127.0.0.1:8080/health)" = '{"status":"ok"}' ] || fail '/health is not ok'

systemd-analyze security --no-pager neuron.service || true
systemctl show -p MemoryMax -p MemorySwapMax -p MemoryCurrent -p MemoryPeak -p TasksCurrent \
  neuron.service

sudo systemctl stop neuron.service
result=$(systemctl show -p Result --value neuron.service)
status=$(systemctl show -p ExecMainStatus --value neuron.service)
[ "$result" = success ] && [ "$status" = 0 ] || fail "it stopped with $result, status $status"
logs=$(sudo journalctl -u neuron.service --no-pager)
grep -q 'neuron_stopping SIGTERM' <<< "$logs" || fail 'it did not log its stop'
echo "check-systemd-unit: the unit verifies on systemd $version, starts sandboxed, serves and stops with exit 0"
