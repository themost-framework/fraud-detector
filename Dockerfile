# build the package
FROM node:22-alpine AS build
WORKDIR /usr/src/app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json rollup.config.js ./
COPY src ./src
RUN npm run build && npm pack --pack-destination /tmp

# install the package with its dependencies and peer dependencies
FROM node:22-alpine
ENV NODE_ENV=production
RUN --mount=type=bind,from=build,source=/tmp,target=/tmp/pkg \
    npm install --global /tmp/pkg/themost-fraud-detector-*.tgz \
    && npm cache clean --force
WORKDIR /app
# settings e.g. settings/fraudDetector/redis are read from /app/config/app.json
COPY docker/config ./config
USER node
# the server reads HOST, PORT and CONFIG_PATH, unless --host, --port or --config are given
ENV HOST=0.0.0.0 \
    PORT=3000 \
    CONFIG_PATH=/app/config
EXPOSE 3000
ENTRYPOINT ["fraud-detector"]
