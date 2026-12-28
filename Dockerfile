# Shunter — zero-dependency AI gateway.
#
# Build:  docker build -t shunter .
# Run:    docker run -p 8787:8787 \
#           -v "$PWD/config.json:/app/config.json:ro" \
#           -v shunter-data:/data \
#           shunter
#
# config.json is gitignored on purpose (it holds secrets): mount it read-only.
# Point "usage.file" at /data/usage.jsonl in the config to persist usage.
FROM node:22-alpine

WORKDIR /app

# Only runtime files: no tests, no dev dependencies.
COPY package.json ./
COPY src ./src
COPY public ./public
COPY config.example.json ./

# Unprivileged runtime user; /data is the writable volume for usage data.
RUN addgroup -S shunter \
  && adduser -S shunter -G shunter \
  && mkdir -p /data \
  && chown -R shunter:shunter /app /data
USER shunter

ENV SHUNTER_CONFIG=/app/config.json
EXPOSE 8787
VOLUME ["/data"]

CMD ["node", "src/index.js"]
