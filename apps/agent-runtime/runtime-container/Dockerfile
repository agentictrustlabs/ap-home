# Spec 400 W1c. The standard runtime member serves the ACP stub.
# An optional operator-provided image is outside this build. See README.md.
FROM node:22-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
WORKDIR /host
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
 && test -x node_modules/.bin/ap-runtime \
 && test -f node_modules/@agenticprimitives/acp/bin/acp-stub-agent.mjs \
 && printf '#!/bin/sh\nexec node /host/node_modules/@agenticprimitives/acp/bin/acp-stub-agent.mjs "$@"\n' > /usr/local/bin/acp-stub-agent \
 && chmod +x /usr/local/bin/acp-stub-agent \
 && ln -s /host/node_modules/.bin/ap-runtime /usr/local/bin/ap-runtime
COPY LICENSE serve.sh ./
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["sh", "/host/serve.sh"]
