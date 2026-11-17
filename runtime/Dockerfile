ARG DSH_RUNTIME_BASE_IMAGE=dsh-office-runtime-base:local
FROM ${DSH_RUNTIME_BASE_IMAGE}
COPY packages/hosted-office/dist packages/hosted-office/dist
COPY packages/estate-agents/dist packages/estate-agents/dist
COPY packages/crm-tools/dist packages/crm-tools/dist
COPY packages/estate-agents/skills packages/estate-agents/skills
COPY runtime runtime
ARG DSH_ENABLE_BROWSER_PRODUCT_POLICY=0
RUN NODE_ENV=production node scripts/patch-picomatch.mjs --verify
RUN DSH_ENABLE_BROWSER_PRODUCT_POLICY=${DSH_ENABLE_BROWSER_PRODUCT_POLICY} node runtime/prepare.mjs
EXPOSE 8080
CMD ["node", "runtime/entry.mjs"]
