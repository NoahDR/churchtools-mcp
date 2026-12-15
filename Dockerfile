# Pin both base images by digest before the first deploy, so a rebuild cannot pull a changed image:
#   docker buildx imagetools inspect node:26-alpine
#   docker buildx imagetools inspect gcr.io/distroless/nodejs26-debian13:nonroot
# then write `image:tag@sha256:...`. Dependabot can keep the digests current.

FROM node:26-alpine AS build
WORKDIR /app
# .npmrc sets ignore-scripts: no dependency runs code at install.
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm ci --omit=dev

# No shell, no npm, no package manager; the image runs as the unprivileged user `nonroot`.
FROM gcr.io/distroless/nodejs26-debian13:nonroot
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
ENV NODE_ENV=production
USER nonroot
EXPOSE 8080
# The heap stays below the 256 MB of the Fly machine; the rest is for Node itself.
CMD ["--max-old-space-size=160", "dist/http.js"]
