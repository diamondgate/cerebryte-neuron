# An example image of the generic binary: one file, dist/neuron.mjs, on Node 24. Build it from the
# repo root, which is its context (.dockerignore keeps that to what the build needs):
#
#   docker build -f targets/node/Dockerfile -t neuron .
#
# and run it as docs/deploy-generic.md says. This repo publishes no image: build your own, and in
# your own copy pin each base image by digest (node:24-slim@sha256:...) rather than by tag.

FROM node:24-slim AS build
WORKDIR /src
COPY . .
# The binary's workspace alone: no Worker tooling, and the lockfile as it is. The project's .npmrc
# holds settings alone: never put a registry token in it, or in any file the build copies, since
# an image keeps every layer. Should a registry need one, pass it as a build secret instead, as in
#   RUN --mount=type=secret,id=npmrc,target=/root/.npmrc npm ci ...
# with `docker build --secret id=npmrc,src=$HOME/.npmrc`.
RUN npm ci --workspace @cerebryte-neuron/target-node \
 && npm run bundle --workspace @cerebryte-neuron/target-node

FROM node:24-slim
WORKDIR /app
COPY --from=build /src/targets/node/dist/neuron.mjs /app/neuron.mjs
COPY LICENSE /app/LICENSE
# The image's own unprivileged user; the binary writes nothing to disk.
USER node
# Every interface of the container, IPv4: Docker publishes the port. NEURON_FLEETS has no default.
ENV NEURON_LISTEN=0.0.0.0:8080
EXPOSE 8080
# The operator listener stays on the container's own loopback, 127.0.0.1:9090, where only a
# process in the container's network namespace reaches it: this check, or `docker exec`.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:9090/status').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Node is PID 1, with no shell or init before it: it handles SIGTERM and SIGINT itself, stopping
# within its 5 s grace, and starts no child process that an init would have to reap.
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "/app/neuron.mjs"]
