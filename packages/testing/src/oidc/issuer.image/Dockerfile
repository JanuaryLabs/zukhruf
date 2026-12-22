# The test OIDC issuer of @zukhruf/testing/oidc: oidc-provider 9.16.2 behind
# host.mjs. Node's LTS line on Alpine by digest; a new digest, a new lockfile
# or a new host program changes the hash in the tag of the built image. The
# build context is this folder, which the build of the package copies to
# dist/oidc/issuer.image, so a compose file builds it with `build: <folder>`.
# The image's manifest is image.package.json, not package.json, so that lint
# never reads it as a manifest of the package.
FROM node:lts-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
WORKDIR /issuer
COPY image.package.json package.json
COPY image.package-lock.json package-lock.json
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY host.mjs host.mjs
USER node
EXPOSE 8080 8443
# Healthy when the issuer serves discovery, at the container's own origin,
# which host.mjs makes before it listens and keeps out of the cap of origins.
# The image, not the service of OidcIssuer, holds it, so a compose file that
# builds this folder gets it too: `up --wait` and `condition:
# service_healthy` wait on it. busybox wget fails on a refused connection and
# on a status of 400 or more. A check every 500 ms until the first success.
HEALTHCHECK --start-period=60s --start-interval=500ms --interval=10s --timeout=3s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/.well-known/openid-configuration"]
CMD ["node", "host.mjs"]
