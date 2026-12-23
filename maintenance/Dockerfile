FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM postgres:18-bookworm
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY run.mjs ./run.mjs
USER postgres
ENTRYPOINT []
CMD ["node", "/app/run.mjs"]
