# THE HOLDER'S PROVER (private-scripture W4) — a Cloudflare Container beside the agent runtime. Why a container: the OpenAC 1k
# Prepare PROVING key is 274 MB; a Worker cannot hold it. wrangler builds this image on `deploy --env faithnet`
# ([[env.faithnet.containers]] in ../agent-runtime/wrangler.toml). Build context = this directory: server.mjs, package.json,
# keys/ (the 1k proving AND
# verifying keys, ≈560 MB, copied from `~/.cache/openac-5.0.0` — gitignored).
FROM node:22-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5
WORKDIR /prover
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
COPY keys/1k_prepare_proving.key keys/1k_prepare_verifying.key keys/1k_show_proving.key keys/1k_show_verifying.key /keys/
COPY keys.sha256 /keys.sha256
RUN cd /keys && sha256sum -c /keys.sha256
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY server.mjs ./
ENV NODE_ENV=production PORT=8080 OPENAC_KEYS_DIR=/keys NODE_OPTIONS=--max-old-space-size=6656
EXPOSE 8080
CMD ["node", "server.mjs"]
