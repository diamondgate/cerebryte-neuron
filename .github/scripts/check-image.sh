#!/usr/bin/env bash
# Builds the example image of the generic binary, targets/node/Dockerfile, and runs it as
# docs/deploy-generic.md does: it must become healthy, serve the edge on a port published on the
# host's loopback, take the client's address from a proxy there by the Docker network's gateway,
# and exit 0 once stopped. Nothing is pushed and no registry is logged in to. Pulls and the build
# retry on a registry transport error alone, so an outage heals and a real failure fails.
set -euo pipefail

image=neuron-check:ci
name=neuron-check
port=18080
fleet=00000000-0000-4000-8000-000000000000
transport='code (ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|E50[234]|FETCH_ERROR)|socket hang up|TLS handshake timeout|i/o timeout|connection reset by peer|503 Service Unavailable|429 Too Many Requests'
log=$(mktemp)
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -f "$log"' EXIT

retrying() {
  for attempt in 1 2 3; do
    if "$@" 2>&1 | tee "$log"; then return 0; fi
    grep -qE "$transport" "$log" && [ "$attempt" -lt 3 ] || return 1
    echo "$1 hit a transport error (attempt $attempt); retrying in $((attempt * 15)) s" >&2
    sleep $((attempt * 15))
  done
}

fail() {
  echo "check-image: $1" >&2
  docker logs "$name" >&2 || true
  exit 1
}

retrying docker pull node:24-slim
retrying docker build -f targets/node/Dockerfile -t "$image" .
docker run --rm --entrypoint ls "$image" /app/LICENSE /app/neuron.mjs >/dev/null ||
  fail 'the image lacks /app/LICENSE or /app/neuron.mjs'

# A proxy on the host reaches the container through Docker, so the peer the binary sees is the
# bridge network's gateway, which the guide says to list, and so only while the port is published
# on 127.0.0.1 alone, as here.
gateway=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
# The settings as the guide writes them, unquoted, for systemd and docker --env-file alike.
env="$RUNNER_TEMP/neuron.env"
printf 'NEURON_FLEETS={"fleets":[{"id":"%s"}]}\nNEURON_TRUSTED_PROXIES=%s\n' "$fleet" "$gateway" > "$env"
docker run -d --name "$name" --read-only --cap-drop ALL --security-opt no-new-privileges \
  --memory 768m --memory-swap 768m --health-interval 2s -p "127.0.0.1:$port:8080" --env-file "$env" \
  "$image" >/dev/null

health=starting
for _ in $(seq 60); do
  [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || fail 'the container stopped'
  health=$(docker inspect -f '{{.State.Health.Status}}' "$name")
  [ "$health" = starting ] || break
  sleep 1
done
[ "$health" = healthy ] || fail "the container is $health, not healthy"

[ "$(curl -fsS "http://127.0.0.1:$port/health")" = '{"status":"ok"}' ] || fail '/health is not ok'

# The address limit allows 120 requests a minute, refilled as it goes: one client spends its
# allowance, and another, forwarded by the same peer, still has its own, which holds only if the
# peer is trusted.
relay="http://127.0.0.1:$port/v1/fleets/$fleet/sessions/responder"
status() { curl -sS -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: $1" "$relay"; }
limited=false
for _ in $(seq 400); do
  code=$(status 203.0.113.7)
  if [ "$code" = 429 ]; then limited=true && break; fi
  [ "$code" = 503 ] || fail "the relay route answered $code, not 503 fleet_link_down"
done
[ "$limited" = true ] || fail 'a client was never limited'
[ "$(status 203.0.113.8)" = 503 ] ||
  fail "a second client shared the first's allowance: the peer is not the gateway $gateway"

docker stop "$name" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ] || fail 'it did not exit 0 once stopped'
logs=$(docker logs "$name" 2>&1)
grep -qx 'neuron_stopping SIGTERM' <<< "$logs" || fail 'it did not log its stop'
echo "check-image: the image builds, becomes healthy, serves, trusts $gateway and stops"
