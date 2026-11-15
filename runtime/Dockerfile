FROM python:3.14.10-slim-bookworm AS python-runtime

FROM node:24.22.3-bookworm-slim
COPY --from=python-runtime /usr/local /usr/local
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-liberation fonts-dejavu-core libnss3 libxinerama1 libxrandr2 libxrender1 libsm6 libice6 libdbus-1-3 libx11-6 libxcb1 libcups2 libfontconfig1 libfreetype6 libgdbm6 libharfbuzz-subset0 libncursesw6 libpango-1.0-0 libpangoft2-1.0-0 libreadline8 libsqlite3-0 libssl3 netbase git && rm -rf /var/lib/apt/lists/*
RUN python3 -c "import _curses, _ssl, bz2, ctypes, dbm.gnu, lzma, readline, sqlite3, ssl, venv"
WORKDIR /opt/office
COPY package.json package-lock.json ./
COPY runtime/package.json runtime/package.json
COPY packages/hosted-office/package.json packages/hosted-office/package.json
COPY packages/estate-agents/package.json packages/estate-agents/package.json
COPY packages/crm-tools/package.json packages/crm-tools/package.json
RUN npm ci --omit=dev --no-audit --no-fund
COPY packages/hosted-office/dist packages/hosted-office/dist
COPY packages/estate-agents/dist packages/estate-agents/dist
COPY packages/crm-tools/dist packages/crm-tools/dist
COPY packages/estate-agents/skills packages/estate-agents/skills
COPY runtime/requirements.lock.txt runtime/requirements.lock.txt
RUN python3 -m venv --copies /opt/primary-runtime/dependencies/python && /opt/primary-runtime/dependencies/python/bin/pip install --no-cache-dir -r runtime/requirements.lock.txt
COPY runtime runtime
ARG DSH_ENABLE_BROWSER_PRODUCT_POLICY=0
RUN DSH_ENABLE_BROWSER_PRODUCT_POLICY=${DSH_ENABLE_BROWSER_PRODUCT_POLICY} node runtime/prepare.mjs
ENV NODE_ENV=production DSH_HOME=/data/dsh DSH_PRIMARY_RUNTIME=/opt/primary-runtime PATH=/opt/primary-runtime/dependencies/python/bin:/usr/local/bin:/usr/bin:/bin
EXPOSE 8080
CMD ["node", "runtime/entry.mjs"]
