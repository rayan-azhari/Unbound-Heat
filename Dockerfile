FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends iputils-ping iproute2 avahi-utils \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/data /data \
  && chown -R node:node /app /data

WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node matter_cli.mjs ./

ENV PORT=8080
ENV HOST=0.0.0.0
EXPOSE 8080

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--no-warnings=ExperimentalWarning", "src/server.mjs"]
