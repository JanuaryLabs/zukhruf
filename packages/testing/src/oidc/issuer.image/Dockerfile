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
CMD ["node", "host.mjs"]
