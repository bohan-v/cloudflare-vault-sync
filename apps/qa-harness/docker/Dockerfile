FROM debian:bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    dbus-x11 \
    fonts-liberation \
    libasound2 \
    libatspi2.0-0 \
    libdrm2 \
    libgbm1 \
    libgtk-3-0 \
    libnotify4 \
    libnss3 \
    libxshmfence1 \
    libxss1 \
    libxtst6 \
    procps \
    socat \
    xauth \
    xdg-utils \
    xvfb \
  && rm -rf /var/lib/apt/lists/*

ARG OBSIDIAN_LINUX_VERSION=1.15.1

RUN mkdir -p /opt/obsidian \
  && curl -fsSL "https://github.com/obsidianmd/obsidian-releases/releases/download/v${OBSIDIAN_LINUX_VERSION}/obsidian-${OBSIDIAN_LINUX_VERSION}-arm64.tar.gz" \
    -o /tmp/obsidian.tar.gz \
  && tar -xzf /tmp/obsidian.tar.gz --strip-components=1 -C /opt/obsidian \
  && rm -f /tmp/obsidian.tar.gz /opt/obsidian/chrome-sandbox \
  && test -x /opt/obsidian/obsidian

RUN useradd --create-home --shell /bin/bash --uid 1000 qa \
  && mkdir -p /qa/user-data /qa/vault /tmp/.X11-unix \
  && chown -R qa:qa /qa \
  && chmod 1777 /tmp/.X11-unix

COPY --chmod=0755 entrypoint.sh /usr/local/bin/ocs-qa-entrypoint.sh

USER qa
WORKDIR /qa
ENV HOME=/home/qa
EXPOSE 9222

ENTRYPOINT ["/usr/local/bin/ocs-qa-entrypoint.sh"]
