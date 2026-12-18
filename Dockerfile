FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends iputils-ping iproute2 avahi-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY matter_cli.mjs ./

ENV PORT=8080
ENV HOST=0.0.0.0
EXPOSE 8080

CMD ["node", "--no-warnings=ExperimentalWarning", "src/server.mjs"]
