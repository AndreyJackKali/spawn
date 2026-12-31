# What a room gets when it tests a page, draws a part, maps a place or tries a circuit:
# everything in media, a browser, a CAD program and slicer, map tools and a chip simulator.
#
# Debian packages come from Debian's own archive as it stood at one moment.
FROM docker.io/library/node:24.24.0-trixie-slim@sha256:b44e0a7ec392495ac86efbc9de372f1924e45c4921257ff8692af039930cd2bb

ARG SOURCE_DATE_EPOCH
ENV DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1

RUN set -eu; \
    printf '%s\n' \
      'Types: deb' 'URIs: http://snapshot.debian.org/archive/debian/20261219T000000Z' 'Suites: trixie trixie-updates' 'Components: main' \
      'Check-Valid-Until: no' 'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' '' \
      'Types: deb' 'URIs: http://snapshot.debian.org/archive/debian-security/20261219T000000Z' 'Suites: trixie-security' 'Components: main' \
      'Check-Valid-Until: no' 'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' \
      > /etc/apt/sources.list.d/debian.sources; \
    apt-get -o Acquire::Retries=5 update; \
    apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      build-essential ca-certificates curl file git jq less nano patch pkg-config procps \
      python3 python3-pip python3-venv ripgrep rsync sudo tzdata unzip xz-utils zip \
      aubio-tools ffmpeg fonts-dejavu-core fonts-liberation fonts-noto-core graphviz imagemagick \
      libimage-exiftool-perl librsvg2-bin pandoc poppler-utils python3-matplotlib python3-numpy \
      python3-openpyxl python3-pil sox tesseract-ocr weasyprint \
      avr-libc chromium chromium-sandbox gcc-avr gdal-bin openscad prusa-slicer python3-gdal simavr; \
    # A machine takes its packages from where Debian keeps them today.
    printf '%s\n' \
      'Types: deb' 'URIs: https://deb.debian.org/debian' 'Suites: trixie trixie-updates' 'Components: main' \
      'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' '' \
      'Types: deb' 'URIs: https://deb.debian.org/debian-security' 'Suites: trixie-security' 'Components: main' \
      'Signed-By: /usr/share/keyrings/debian-archive-keyring.pgp' \
      > /etc/apt/sources.list.d/debian.sources; \
    # The room's own user, in place of the one that the Node.js image brings.
    groupmod -n room node; \
    usermod -l room -d /home/room -m -s /bin/bash -c 'Backroom' node; \
    # What the room runs as root has to find the way out as well.
    printf '%s\n' 'room ALL=(ALL) NOPASSWD:ALL' \
      'Defaults:room env_keep += "http_proxy https_proxy no_proxy HTTP_PROXY HTTPS_PROXY NO_PROXY NODE_USE_ENV_PROXY SPAWN_GATEWAY"' > /etc/sudoers.d/room; \
    chmod 0440 /etc/sudoers.d/room; \
    install -d -o room -g room -m 0755 /workspace; \
    # Not used, and one license less.
    rm -rf /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg; \
    # Whatever says when or where it was built, or would be the same in every machine made from it.
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/* /var/log/* /tmp/* /var/tmp/* /root/.npm /root/.cache; \
    rm -f /etc/machine-id /var/lib/dbus/machine-id /var/lib/systemd/random-seed /etc/ssh/ssh_host_*; \
    find / -xdev -name __pycache__ -type d -prune -exec rm -rf {} +; \
    : > /etc/machine-id

COPY --chmod=0755 smoke.sh /usr/local/lib/spawn/smoke.sh

ENV PYTHONDONTWRITEBYTECODE=
WORKDIR /workspace
CMD ["sleep", "infinity"]
