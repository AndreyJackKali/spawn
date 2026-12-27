# The gateway as a virtax host service. Build it from the repository's root:
#   docker buildx build -f services/computer-gateway/Dockerfile --output type=oci,dest=gateway.tar .
#
# virtax unpacks the image and starts the program in that folder without
# changing its root, so:
#   - paths are relative to the image's top folder
#   - Node.js finds its C and C++ libraries on the server (libstdc++6)
# The files keep their places in the repository, because they name each other by path.
FROM docker.io/library/node:24.24.0-trixie-slim@sha256:b44e0a7ec392495ac86efbc9de372f1924e45c4921257ff8692af039930cd2bb AS made
WORKDIR /app/services/computer-gateway
COPY services/computer-gateway/package.json services/computer-gateway/package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev

FROM scratch
COPY --from=made /usr/local/bin/node /usr/local/bin/node
COPY --from=made /app/services/computer-gateway /app/services/computer-gateway
COPY services/computer-gateway/src /app/services/computer-gateway/src
COPY services/computer-host/package.json /app/services/computer-host/package.json
COPY services/computer-host/src/providers/virtax-labels.ts /app/services/computer-host/src/providers/virtax-labels.ts
COPY protocol/spawn-backend/src/core/room-computer.ts /app/protocol/spawn-backend/src/core/room-computer.ts
ENTRYPOINT ["/usr/local/bin/node", "app/services/computer-gateway/src/main.ts"]
