FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
ARG GUEST_UID=1000
ARG GUEST_GID=1000

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    curl \
    git \
    jq \
    less \
    locales \
    nano \
    openssh-client \
    procps \
    python3 \
    python3-pip \
    python3-venv \
    ripgrep \
    tar \
    tzdata \
    unzip \
    vim-tiny \
    zip \
  && rm -rf /var/lib/apt/lists/* \
  && locale-gen en_US.UTF-8

RUN set -eux; \
  existing_group="$(getent group "${GUEST_GID}" | cut -d: -f1 || true)"; \
  if [ -n "${existing_group}" ]; then \
    groupmod -n guest "${existing_group}"; \
  else \
    groupadd -g "${GUEST_GID}" guest; \
  fi; \
  existing_user="$(getent passwd "${GUEST_UID}" | cut -d: -f1 || true)"; \
  if [ -n "${existing_user}" ]; then \
    usermod -l guest -d /home/guest -m -s /bin/bash -g "${GUEST_GID}" "${existing_user}" || \
    usermod -l guest -d /home/guest -s /bin/bash -g "${GUEST_GID}" "${existing_user}"; \
  else \
    useradd -m -u "${GUEST_UID}" -g "${GUEST_GID}" -d /home/guest -s /bin/bash guest; \
  fi; \
  mkdir -p /home/guest /workspace /opt/cloudagent /opt/node; \
  chown -R "${GUEST_UID}:${GUEST_GID}" /home/guest /workspace

COPY entrypoint.sh /usr/local/bin/cloudagent-guest-entrypoint.sh
RUN chmod 0755 /usr/local/bin/cloudagent-guest-entrypoint.sh

ENV LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8 \
    HOME=/home/guest \
    USER=guest \
    PATH=/usr/local/bin:/opt/node/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /workspace
EXPOSE 3001

ENTRYPOINT ["/usr/local/bin/cloudagent-guest-entrypoint.sh"]
