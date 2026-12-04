FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 g++ make ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# node:22-bookworm-slim includes built-in user `node` with UID 1000 (required by Hugging Face Spaces)
WORKDIR /app

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci

COPY --chown=node:node . .
RUN npm run build \
  && mkdir -p /app/data \
  && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    PORT=4175 \
    DATA_DIR=/app/data

EXPOSE 4175

CMD ["npm", "start"]
