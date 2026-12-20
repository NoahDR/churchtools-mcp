# Both base images are pinned by the digest of their multi-platform index, so a rebuild cannot pull a
# changed image. Dependabot (docker) proposes new digests; to check one by hand:
#   docker buildx imagetools inspect node:26-alpine

FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /app
# .npmrc sets ignore-scripts: no dependency runs code at install.
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm ci --omit=dev

# No shell, no npm, no package manager; the image runs as the unprivileged user `nonroot`.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production
USER nonroot
EXPOSE 8080
# The heap stays below the 256 MB of the Fly machine; the rest is for Node itself.
CMD ["--max-old-space-size=160", "dist/http.js"]
