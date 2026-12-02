FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends unzip python3 curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . /app
ENV NODE_ENV=production
ENV OPENMAUSBOT_DATA_DIR=/var/lib/rai2
EXPOSE 4190
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD curl -fsS http://127.0.0.1:4190/api/enterprise/healthz || exit 1
CMD ["node", "dist-server/index.js"]
