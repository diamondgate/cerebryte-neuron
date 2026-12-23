# Deploy your own Neuron on a host of your own

Neuron is a zero-trust relay: it routes ciphertext and routing metadata only, and never decrypts, originates or modifies control traffic. A fully compromised Neuron costs availability, never control. Neuron is optional: on the LAN or the operator's own VPN, clients talk to the fleet directly over the same protocol.

The generic binary serves the same API and protocol as the [Cloudflare Worker](deploy-cloudflare.md), with the same limits, on any host with Node.js 24. It is one JavaScript file, run under systemd or in a container, behind a reverse proxy that terminates TLS.

## What a deployment does today

A deployment today proves the edge only: routing, the checks on paths, sizes and structure, rate limits, metrics and operator status.

- The coordinator link is not built yet, so every relay route answers `503 fleet_link_down` with `Retry-After: 5`.
- Push notifications are not built yet.
- The binary keeps its rate-limit counts and metrics in memory, and writes nothing to disk. A restart starts them again.
- This repo publishes no image, package or release, and has no deploy CI, by design. You build the bundle, and the image if you want one, yourself.

## 1. Prerequisites

- A Linux host, with Node.js 24 to run the bundle under systemd (step 5), or Docker to run the example image (step 6). The bundle is plain JavaScript with no native code, so it runs wherever Node.js 24 runs; systemd and Docker are the examples this repo's CI checks.
- To build: git, npm and Node.js 24 (the version in `.nvmrc`). You can build on another machine and copy one file to the host.
- A hostname for Neuron, such as `neuron.example.com`, whose DNS records point at the host, for example `192.0.2.10` and `2001:db8::10`.
- A reverse proxy that terminates TLS for that hostname, on the same host: step 7 has examples for Caddy and nginx. Only the proxy's ports need to be reachable from outside: 443, and 80 if the certificate is proved over ACME's HTTP-01 challenge (step 7). The binary listens on loopback.
- About 768 MiB of memory for Neuron at the default of 1024 connections (see [Sizing](#sizing)).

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

Optionally, run the tests:

```sh
npm test
```

## 3. Build the bundle

```sh
npm run bundle:check --workspace @cerebryte-neuron/target-node
```

This writes `targets/node/dist/neuron.mjs`, then runs it once as a smoke check: it must listen, answer the edge's routes and the operator status, stop on SIGTERM with exit 0, and refuse an invalid setting. `npm run bundle --workspace @cerebryte-neuron/target-node` builds it without the check.

`neuron.mjs` is the whole binary: Neuron, its shared core and their dependencies in one ES module file of about 1 MB, not minified, so you can read it. It imports nothing but Node's built-in modules, and the build fails if it would. Neuron's own licence, Apache-2.0, and those of the third-party packages in it are at its end. Copy that one file to the host; it needs no `node_modules`.

## 4. Configure

The binary takes its settings from the environment alone, and no secret:

| Variable                 | Default          | Meaning                                                                                                                                                |
| ------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NEURON_FLEETS`          | required         | The fleets it serves, the JSON the Worker's `NEURON_FLEETS` takes.                                                                                     |
| `NEURON_LISTEN`          | `127.0.0.1:8080` | The public listener, an IP address and a port, IPv6 in brackets. `0.0.0.0:8080` or `[::]:8080` listens on every interface, as in a container.          |
| `NEURON_OPERATOR_LISTEN` | `127.0.0.1:9090` | The operator listener, which must be a loopback address (127.0.0.0/8 or `::1`).                                                                        |
| `NEURON_TRUSTED_PROXIES` | none             | The proxies trusted to forward the client's address: IPv4 and IPv6 addresses and CIDR blocks, separated by commas, such as `127.0.0.1, 2001:db8::/32`. |
| `NEURON_MAX_CONNECTIONS` | `1024`           | The most connections the public listener holds at once, an integer from 1 to 16384.                                                                    |

**Fleets.** Each fleet id is a lowercase UUID that comes from the fleet's vault or roster (engine side). You can list up to 64. Unknown fields are refused. Every value here is public.

Steps 5 and 6 read the settings from one file, `/etc/neuron/neuron.env`. For example, for a proxy on the same host:

```sh
NEURON_FLEETS={"fleets":[{"id":"00000000-0000-4000-8000-000000000000"}]}
NEURON_TRUSTED_PROXIES=127.0.0.1, ::1
```

Write each value unquoted, as above, with no backslash in it and no space or tab after it. systemd's `EnvironmentFile=` and `docker run --env-file` then both take each line as it is written. They differ otherwise: Docker keeps quotes and trailing spaces as part of the value, where systemd strips them, and systemd reads a backslash as an escape, where Docker keeps it. Nothing in the file is secret; keep it owned by root and writable by root alone.

An empty variable is taken as unset. One that is missing or invalid stops the binary before it listens, exiting 1 with a line that names the variable and never quotes its value, such as `neuron_config_error NEURON_FLEETS: fleet configuration is not JSON`. As it starts, it logs the number of fleets and where each listener listens; on SIGTERM or SIGINT it stops taking connections, closes those with no request in flight, lets the requests in flight finish for up to 5 seconds, and exits 0. A second signal while it stops exits 1 at once. It logs nothing of the requests it serves.

### Bounds

The public listener closes a connection past `NEURON_MAX_CONNECTIONS` as it accepts it. The body bytes it holds for the edge are held to 128 MiB in all. A body is charged its bytes as they arrive, never the length it declares, so a client that sends nothing holds nothing, and its bytes are returned once the edge has answered it. Past 128 MiB, a body waits, its connection no longer read, and every body waiting is let on again as soon as the bytes held fall below 128 MiB. The body that has held bytes longest never waits, so some body always completes: a body waits only while the bodies holding the budget are read and answered, each within the 60 seconds any request may take to arrive. `neuron_http_errors_total` counts a connection past the cap as `connection_cap` and each body made to wait as `body_budget`, and `neuron_http_body_held_bytes` gives the bytes held.

### Sizing

Besides the 128 MiB of bodies, and the edge's buffers for them, which can reach about twice that, count about 192 KiB for each connection: about 128 KiB for what Node reads of a connection it has stopped reading, and up to one 64 KiB chunk for each body being read past the budget. At the default of 1024 connections, that is about 192 MiB more. With Node's own memory, about 80 MiB, that is about 530 MiB at the worst.

- **Memory.** Cap the process at 768 MiB, with no swap: `MemoryMax=768M` and `MemorySwapMax=0` in the example unit, `--memory 768m --memory-swap 768m` for a container (the same figure twice gives it no swap). Raise both by about 192 MiB for each 1024 connections more. Past the cap, with no swap to spill into, the kernel kills the process, and systemd or Docker starts it again.
- **Open files.** Each connection is one, so give the process well more than `NEURON_MAX_CONNECTIONS`: the example unit sets `LimitNOFILE=4096`. Node raises its own soft limit to the hard limit as it starts.

### Operator listener

`GET /status` gives the status the Worker serves at `/v1/operator/status`, and `GET /metrics` every metric in the Prometheus text format. Loopback is its gate, so it takes no token, and the public listener serves neither. It answers 404 to a request whose `Host` is not its own address and port or `localhost` and its port (either without the port when it is 80), so that a web page whose name is rebound to loopback cannot read it. `NEURON_OPERATOR_LISTEN` refuses any address but a loopback one.

## 5. Run under systemd

`targets/node/neuron.service` is an example unit. It runs `/usr/bin/node /opt/neuron/neuron.mjs` with the settings in `/etc/neuron/neuron.env`. If `command -v node` on your host is not `/usr/bin/node`, change `ExecStart=` in your copy; check that `node --version` there is 24.

From the checkout, after step 3, and with `/etc/neuron/neuron.env` written as in step 4:

```sh
sudo install -D -m 0644 targets/node/dist/neuron.mjs /opt/neuron/neuron.mjs
sudo install -m 0644 targets/node/neuron.service /etc/systemd/system/neuron.service
sudo systemctl daemon-reload
sudo systemctl enable --now neuron.service
systemctl status neuron.service
journalctl -u neuron.service
```

The unit runs the binary as a user systemd makes for each run (`DynamicUser=yes`), with no capabilities, since its ports are above 1024, a read-only view of the system, and a system call filter. It restarts it on failure, and gives it 15 seconds to stop, past its 5-second grace. It leaves out `MemoryDenyWriteExecute=`: V8 compiles JavaScript to machine code as it runs, which that setting forbids. `systemd-analyze security neuron.service` shows what the sandbox covers.

CI checks the unit on its Ubuntu runner: `systemd-analyze verify --recursive-errors=no` must find no warning in it (an unknown directive, an invalid value, an `ExecStart=` that cannot run), and, installed as above with only `ExecStart=`'s path to node changed, the bundle must start under its sandbox, serve, and stop with exit 0. That proves the unit on that runner's systemd alone: run `systemd-analyze verify --recursive-errors=no neuron.service` on your own host too.

## 6. Run in a container

`targets/node/Dockerfile` is an example image: it builds the bundle and runs only `neuron.mjs`, with Neuron's `LICENSE` beside it, on `node:24-slim`, as the image's unprivileged `node` user. Build it from the checkout's root, which is its build context; the root `.dockerignore` lets in only what the build needs, and never a file named as a secret. The build copies the project's `.npmrc` for its settings alone: never write a registry token into it, since an image keeps every layer; the Dockerfile shows how to pass one as a build secret instead.

```sh
docker build -f targets/node/Dockerfile -t neuron .
```

In your own copy of the Dockerfile, pin `node:24-slim` by digest. Then run it, publishing its port on the host's loopback for a proxy on the host:

```sh
docker run -d --name neuron --restart unless-stopped \
  --read-only --cap-drop ALL --security-opt no-new-privileges --memory 768m --memory-swap 768m \
  -p 127.0.0.1:8080:8080 --env-file /etc/neuron/neuron.env \
  neuron
```

- **Listener.** The image sets `NEURON_LISTEN=0.0.0.0:8080`, every IPv4 interface of the container. On a Docker network with IPv6, set `[::]:8080` instead (see [Dual stack](#dual-stack)).
- **Trusted proxies.** A proxy on the host reaches the container through Docker, so the peer the binary sees is not `127.0.0.1` but, with Docker's default bridge network, the bridge's gateway. List that address in `NEURON_TRUSTED_PROXIES`, and only while the port is published on `127.0.0.1` alone, as above. This prints it:

  ```sh
  docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'
  ```

  On a network of your own, list that network's gateway instead, on the same terms.

  **Never publish the port on every address (`-p 8080:8080`), or on an IPv6 address of the host, while the gateway is listed.** With Docker's default userland proxy, a client that reaches such a port over IPv6 is carried to an IPv4-only container by that proxy, and arrives from the gateway: trusted, it then names its own address in `X-Forwarded-For`, and escapes its limit. Even with the port on loopback alone, every process on the host arrives as the gateway, just as it arrives as `127.0.0.1` at a binary outside a container. Listing the gateway, or loopback, trusts every process on the host.

  For a proxy in another container on a user-defined network shared with Neuron, list the proxy container's own address instead, fixed with `docker run --ip`, or a subnet that holds no container but proxies; never the gateway. Neuron's port then needs no publishing at all.

- **Stopping.** The binary is PID 1, with no shell or init before it; it handles SIGTERM itself and starts no child process. `docker stop` sends SIGTERM and waits 10 seconds by default, past the 5-second grace.
- **Health.** The image's health check fetches the operator status from inside the container every 30 seconds. `docker inspect --format '{{.State.Health.Status}}' neuron` shows the result.
- **Operator listener.** It listens on the container's own loopback, so it is reachable only from inside the container's network namespace. Publishing its port (`-p 127.0.0.1:9090:9090`) does not work: Docker forwards a published port to the container's network interface, where nothing listens, and the binary refuses a non-loopback `NEURON_OPERATOR_LISTEN`. Read it with `docker exec`:

  ```sh
  docker exec neuron node -e "fetch('http://127.0.0.1:9090/status').then((r) => r.text()).then(console.log)"
  ```

  To scrape metrics, run the scraper in the container's network namespace (`docker run --network container:neuron ...`), or run Neuron with `--network host`. With host networking the container's loopback is the host's: set `NEURON_LISTEN=127.0.0.1:8080`, since the image's `0.0.0.0:8080` would then listen on every interface of the host, leave out `-p`, and list `127.0.0.1, ::1` as for a proxy on the host.

CI builds this image and runs it as above, its port on `127.0.0.1` alone, and checks that it becomes healthy, serves the edge, takes a client's address from a proxy on the host through the bridge's gateway, and exits 0 when stopped.

## 7. Put a TLS proxy in front

The binary speaks plain HTTP/1.1. A reverse proxy or tunnel that terminates TLS must sit in front of it, and must:

1. **Keep idle connections to the binary for under 5 seconds**, the binary's keep-alive timeout, so that it never sends a request on a connection the binary is closing.
2. **Append the address it saw to `X-Forwarded-For`**, so that the binary can limit each client by its own address (step 8).
3. **Send the binary one framing of each body**, normalizing `Transfer-Encoding`, so that the two never read one request two ways.

Both examples below forward `https://neuron.example.com` to the binary on `127.0.0.1:8080`, so `NEURON_TRUSTED_PROXIES=127.0.0.1, ::1`. For a binary in a container, point them at the published port as they are, and list the bridge's gateway instead (step 6). They are examples, written against the proxies' documentation; this repo's CI does not run them.

### Caddy

```caddy
neuron.example.com {
	reverse_proxy 127.0.0.1:8080 {
		transport http {
			versions 1.1
			keepalive 4s
		}
	}
}
```

- Caddy gets and renews the site's certificate itself, over ACME's HTTP-01 challenge on port 80 or its TLS-ALPN-01 challenge on 443, both enabled by default; keep both ports reachable, or at least 443.
- `keepalive 4s` keeps idle connections under the binary's 5 seconds. Caddy's default is 2 minutes, and its documentation warns that a keep-alive longer than the upstream's fails requests with "connection reset by peer": Go retries idempotent ones, and Caddy answers 502 to the rest.
- `versions 1.1`: the binary speaks HTTP/1.1 alone.
- `X-Forwarded-For`: from a client it does not trust, which by default is every client, Caddy ignores the header the client sent and sends the address it saw alone. From a proxy listed in its `trusted_proxies`, it appends the address it saw to what that proxy sent. Either way, the rightmost entry is the address Caddy saw.
- Framing: Caddy runs on Go's HTTP server, which accepts one `Transfer-Encoding` only, `chunked`, takes it over any `Content-Length`, and refuses conflicting `Content-Length` values. Caddy then frames the request it sends the binary itself.

### nginx

```nginx
upstream neuron {
    server 127.0.0.1:8080;
    keepalive 16;
    keepalive_timeout 4s;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name neuron.example.com;
    ssl_certificate     /etc/nginx/tls/neuron.example.com.crt;
    ssl_certificate_key /etc/nginx/tls/neuron.example.com.key;

    # The largest body the edge takes is a session frame of 4 195 471 bytes.
    client_max_body_size 5m;

    location / {
        proxy_pass http://neuron;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

- Point `ssl_certificate` and `ssl_certificate_key` at the certificate and key for the hostname, kept current by your ACME client. A client that proves the hostname over ACME's HTTP-01 challenge, as certbot does with nginx, needs port 80 reachable too, with a server block on it that serves the challenge.
- `keepalive_timeout 4s` in the `upstream` block keeps idle connections to the binary under its 5 seconds; nginx's default is 60 seconds. `keepalive`, HTTP/1.1 to the upstream and an empty `Connection` header are nginx's defaults from 1.29.7 on, and needed before it.
- `client_max_body_size 5m`: nginx's default of 1 MiB would refuse the largest frames before the binary saw them. A body past the edge's own limit reaches the binary, which answers it.
- `X-Forwarded-For`: nginx sends none unless told to. `$proxy_add_x_forwarded_for` is the header the client sent with the address nginx saw appended, or that address alone. An entry a client forged is left of it, and the binary never reads past the address nginx saw.
- Framing: nginx refuses a request with both `Content-Length` and `Transfer-Encoding` (since 1.21.1), and an HTTP/1.0 request with `Transfer-Encoding` (since 1.21.2). It never passes on the client's framing: it sets `Content-Length` or `Transfer-Encoding: chunked` on the request to the binary itself, from the body it read. By default it reads the whole body before it sends the request.
- If you use nginx's realip module (`set_real_ip_from`), `$remote_addr` becomes the address from the header, and nginx appends that instead of its peer. Leave it off for Neuron, and list the proxies in front in `NEURON_TRUSTED_PROXIES` instead.

### A CDN or load balancer in front of the proxy

The binary walks `X-Forwarded-For` from the right, past every listed address, so each proxy in the chain must append, and each must be listed:

- If the CDN or load balancer appends the address it saw, add its published address ranges to `NEURON_TRUSTED_PROXIES`, beside your own proxy's address. With Caddy, list them in its `servers` option too, so that Caddy appends to the header rather than replacing it:

  ```caddy
  {
  	servers {
  		trusted_proxies static 198.51.100.0/24 2001:db8:100::/48
  	}
  }
  ```

  nginx appends whatever it received, and needs nothing more.

- If it does not append, or you do not list it, the binary takes the CDN's own address as the client's: the clients behind each CDN address then share one allowance. They are limited too much, never too little.

## 8. Trusted proxies

The rate limits count by the client's address. That is the socket's peer, unless the peer is listed in `NEURON_TRUSTED_PROXIES`. From a listed peer, the binary reads `X-Forwarded-For`, every instance in order, from the right: it skips listed addresses and takes the first that is not listed. An entry that is not a plain IP address (with a port, a host name, `unknown`) stops it at the last listed hop, and a chain of listed addresses alone, or no header, gives the leftmost listed hop: a proxy's clients then share its allowance, and are never left unlimited. No other header, `Forwarded`, `X-Real-IP` or any other, is read.

List only proxies that append the address they saw to `X-Forwarded-For`, since a listed proxy that passes on the header as its client sent it lets that client choose its own address. A block wider than /8 for IPv4 or /7 for IPv6, such as `0.0.0.0/0` or `::/0`, is refused for that reason. That is a sanity floor, not a rule for what to list: list your proxies' own addresses, or the narrowest blocks that hold them.

| Setup                                                                         | `NEURON_TRUSTED_PROXIES`                                                                                         |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A proxy on the same host, the binary under systemd                            | `127.0.0.1, ::1`                                                                                                 |
| A proxy on the host, the binary in a container, its port on `127.0.0.1` alone | The Docker network's gateway (step 6)                                                                            |
| A proxy on the host, the binary in a container with host networking           | `127.0.0.1, ::1`                                                                                                 |
| A proxy in another container, on a user-defined network with the binary       | The proxy container's address, fixed with `--ip`, or a subnet that holds proxies alone; not the gateway (step 6) |
| Any of these, behind a CDN or load balancer that appends                      | The above, and the CDN's or load balancer's published ranges                                                     |

With none listed, every client of a proxy on the same host shares the proxy's allowance, and the binary warns once, by the variable's name, when a request comes from loopback.

### Dual stack

`NEURON_LISTEN=[::]:8080` listens on IPv6 and IPv4 alike. Node asks for that itself: libuv, under it, turns `IPV6_V6ONLY` off on the socket, so the host's `net.ipv6.bindv6only` setting does not change it. Node then gives an IPv4 client's address as an IPv4-mapped one, such as `::ffff:192.0.2.1`. The binary takes a mapped address as its IPv4 address everywhere: as the peer, in `X-Forwarded-For`, and in the list. So `127.0.0.1` or `192.0.2.0/24` in the list matches such a peer, and a client is limited as the same client whichever form its address comes in. Where the host has no IPv6, `[::]` cannot listen, and the binary exits with `neuron_listen_error` and the system's error code; use `0.0.0.0:8080`.

## 9. Smoke test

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

The 503 is expected until the coordinator link exists. Then read the operator status on the host, or with `docker exec` for a container (step 6):

```sh
curl -sS http://127.0.0.1:9090/status
```

It is the status the Cloudflare guide describes in [Read the response](deploy-cloudflare.md#read-the-response), with each limit and `metrics` always `bound`.

## 10. Metrics

`GET /metrics` on the operator listener gives every metric in the Prometheus text format, version 0.0.4. Counters start from zero when the binary starts, which `neuron_start_time_seconds` gives. A Prometheus on the same host scrapes it with:

```yaml
scrape_configs:
  - job_name: neuron
    static_configs:
      - targets: ['127.0.0.1:9090']
```

For a container, see step 6. Among the metrics: `neuron_edge_requests_total`, by operation and status; `neuron_http_errors_total`, the requests refused before the edge and the bounds of step 4, by kind; and `neuron_http_body_held_bytes`. None carries a request's content, a client's address or anything else of a client.

## 11. Update

1. From the checkout root, note the current commit, then fetch and check out the newer one, install and build:

   ```sh
   OLD=$(git rev-parse HEAD)
   git fetch
   NEW_COMMIT=...
   git checkout "$NEW_COMMIT"
   npm ci
   npm test
   npm run bundle:check --workspace @cerebryte-neuron/target-node
   ```

2. Compare the examples and this guide between the two commits, and carry any change into your copies:

   ```sh
   git diff "$OLD" HEAD -- targets/node/neuron.service targets/node/Dockerfile docs/deploy-generic.md
   ```

3. Keep the bundle you run now for a rollback, install the new one and restart:

   ```sh
   sudo cp /opt/neuron/neuron.mjs /opt/neuron/neuron.mjs.previous
   sudo install -m 0644 targets/node/dist/neuron.mjs /opt/neuron/neuron.mjs
   sudo systemctl restart neuron.service
   ```

   For a container, build the image under a new tag, such as `neuron:$NEW_COMMIT`, then remove the old container and run the new image as in step 6. Keep the old image for a rollback.

4. Check the operator status and the smoke test (step 9).

A restart gives the requests in flight 5 seconds to finish, and starts the rate limits and counters again.

## 12. Roll back

The binary keeps no state, so a rollback is the older bundle or image alone:

```sh
sudo install -m 0644 /opt/neuron/neuron.mjs.previous /opt/neuron/neuron.mjs
sudo systemctl restart neuron.service
```

For a container, remove the current one and run the older image as in step 6. If the older commit's example unit or settings differ from yours, use that commit's.

## 13. Remove

Under systemd:

```sh
sudo systemctl disable --now neuron.service
sudo rm -f /etc/systemd/system/neuron.service /opt/neuron/neuron.mjs /opt/neuron/neuron.mjs.previous /etc/neuron/neuron.env
sudo systemctl daemon-reload
```

`DynamicUser=yes` leaves no user behind. For a container:

```sh
docker rm -f neuron
docker image rm neuron
```

Then remove the hostname from your proxy's configuration, and its DNS records.
