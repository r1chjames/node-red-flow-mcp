# Built for linux/amd64 and linux/arm64 by .github/workflows/image.yml.
# Production dependencies are pure JS, so build and install natively on $BUILDPLATFORM
# to avoid slow or hanging QEMU emulation during npm ci.
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM --platform=$BUILDPLATFORM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./

RUN apk add --no-cache git
RUN addgroup -g 10001 -S app \
  && adduser -u 10001 -S -G app -h /data app \
  && mkdir -p /data && chown app:app /data

# Named non-root user keeps a numeric uid so Kubernetes can enforce runAsNonRoot,
# while giving os.homedir() and runtime writes a writable home directory.
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD sh -c 'wget -qO- "http://127.0.0.1:${PORT:-3000}/healthz" >/dev/null || exit 1'
CMD ["node", "dist/index.js"]
