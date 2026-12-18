FROM mcr.microsoft.com/playwright:v1.63.0-jammy

# Xvfb supplies a private, virtual desktop for a standard headed browser.
# tini forwards shutdown signals to the process group and reaps child processes.
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb xauth tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ARG CACHEBUST=1

COPY package.json package-lock.json* ./
RUN npm ci

COPY . .

RUN npm run build

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV NODE_OPTIONS=--max-old-space-size=4096
ENV PA_SAINT_LUCIE_HEADED=true

RUN mkdir -p /dev/shm && chmod 777 /dev/shm

EXPOSE 3000
# applies to the service and any test command run in this container.
# Local X11 display only: no desktop or display port is exposed.
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "xvfb-run", "-a", "-s", "-screen 0 1600x1200x24 -nolisten tcp"]
CMD ["node", "dist/index.js"]
