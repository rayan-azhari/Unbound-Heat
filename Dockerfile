FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

RUN apt-get update \
  && apt-get install -y --no-install-recommends iproute2 iputils-ping \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/data /data \
  && chown node:node /app/data /data \
  && chmod 700 /app/data /data

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY matter_cli.mjs ./
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh \
  && chmod -R a-w /app/package.json /app/src /app/public /app/matter_cli.mjs

ENV HOST=0.0.0.0
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD sh -c 'JS="const fs=require(\"node:fs\");let p=process.env.PORT||8080;try{if(fs.existsSync(\"/data/options.json\")){const o=JSON.parse(fs.readFileSync(\"/data/options.json\",\"utf8\"));if(o.port)p=o.port;}}catch{}fetch(\"http://127.0.0.1:\"+p+\"/healthz\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; if [ "$(id -u)" = "0" ]; then exec setpriv --reuid=node --regid=node --init-groups -- node -e "$JS"; else exec node -e "$JS"; fi'

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--no-warnings=ExperimentalWarning", "src/server.mjs"]
