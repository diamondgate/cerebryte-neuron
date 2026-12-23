#!/usr/bin/env bash
# Checks the example unit, targets/node/neuron.service, on the CI runner: systemd-analyze verify
# finds nothing wrong with it, and, installed as docs/deploy-generic.md installs it, with all its
# sandboxing, it starts, serves, and stops with exit 0. Only ExecStart's node differs: the
# runner's Node 24, which is not at /usr/bin/node. Run it after `npm run bundle:check` for
# targets/node; it needs sudo, which the runner has.
set -euo pipefail

unit=targets/node/neuron.service
fleet=00000000-0000-4000-8000-000000000000
node=$(command -v node)
copy="$RUNNER_TEMP/neuron.service"
trap 'sudo systemctl stop neuron.service 2>/dev/null || true' EXIT

fail() {
  echo "check-systemd-unit: $1" >&2
  sudo journalctl -u neuron.service --no-pager >&2 || true
  exit 1
}

execstart='ExecStart=/usr/bin/node /opt/neuron/neuron.mjs'
grep -qx "$execstart" "$unit" || fail "$unit does not start /usr/bin/node /opt/neuron/neuron.mjs"
sed "s|^$execstart\$|ExecStart=$node /opt/neuron/neuron.mjs|" "$unit" > "$copy"

sudo install -D -m 0644 targets/node/dist/neuron.mjs /opt/neuron/neuron.mjs
sudo install -d -m 0755 /etc/neuron
# Unquoted, as the guide writes it, so that one file serves systemd and docker --env-file alike.
printf 'NEURON_FLEETS={"fleets":[{"id":"%s"}]}\nNEURON_TRUSTED_PROXIES=127.0.0.1, ::1\n' "$fleet" |
  sudo tee /etc/neuron/neuron.env >/dev/null
sudo chmod 0600 /etc/neuron/neuron.env

systemd-analyze verify "$copy"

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
systemctl show -p MemoryCurrent -p MemoryPeak -p TasksCurrent neuron.service

sudo systemctl stop neuron.service
result=$(systemctl show -p Result --value neuron.service)
status=$(systemctl show -p ExecMainStatus --value neuron.service)
[ "$result" = success ] && [ "$status" = 0 ] || fail "it stopped with $result, status $status"
sudo journalctl -u neuron.service --no-pager | grep -q 'neuron_stopping SIGTERM' ||
  fail 'it did not log its stop'
echo 'check-systemd-unit: the unit verifies, starts sandboxed, serves and stops with exit 0'
