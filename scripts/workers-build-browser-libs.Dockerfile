FROM ubuntu:24.04

# Keep this list aligned with Playwright's ubuntu24.04-x64 Chromium dependencies.
# The image is only an extraction source for Workers Builds; it is not the DSH
# runtime image and receives no repository files or deployment configuration.
ARG PLAYWRIGHT_CHROMIUM_PACKAGES="libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2"

ENV DEBIAN_FRONTEND=noninteractive

RUN set -eu; \
    apt-get update; \
    apt-get install --yes --no-install-recommends ${PLAYWRIGHT_CHROMIUM_PACKAGES}; \
    mkdir -p /opt/playwright-libs; \
    for package in ${PLAYWRIGHT_CHROMIUM_PACKAGES}; do \
      dpkg-query -L "${package}"; \
    done \
      | awk '/\/[^/]+[.]so([.][^/]*)?$/ { print }' \
      | sort -u \
      > /tmp/playwright-direct-libraries; \
    { \
      cat /tmp/playwright-direct-libraries; \
      while IFS= read -r library; do \
        if [ -f "${library}" ]; then \
          ldd "${library}" 2>/dev/null \
            | awk '$2 == "=>" && $3 ~ /^\// { print $3 } $1 ~ /^\// { print $1 }'; \
        fi; \
      done < /tmp/playwright-direct-libraries; \
    } \
      | sort -u \
      > /tmp/playwright-library-closure; \
    while IFS= read -r library; do \
      [ -f "${library}" ] || continue; \
      name="$(basename "${library}")"; \
      case "${name}" in \
        ld-linux-*|libanl.so.*|libc.so.*|libcrypt.so.*|libdl.so.*|libgcc_s.so.*|libm.so.*|libnss_compat.so.*|libnss_dns.so.*|libnss_files.so.*|libnss_hesiod.so.*|libpthread.so.*|libresolv.so.*|librt.so.*|libstdc++.so.*|libutil.so.*|libz.so.*) \
          continue \
          ;; \
      esac; \
      cp -L "${library}" "/opt/playwright-libs/${name}"; \
    done < /tmp/playwright-library-closure; \
    test -f /opt/playwright-libs/libatk-1.0.so.0; \
    test -f /opt/playwright-libs/libatk-bridge-2.0.so.0; \
    test -f /opt/playwright-libs/libgbm.so.1; \
    test -f /opt/playwright-libs/libnss3.so; \
    rm -rf /var/lib/apt/lists/* /tmp/playwright-direct-libraries /tmp/playwright-library-closure

CMD ["true"]
