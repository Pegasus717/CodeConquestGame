FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 g++ make ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build \
  && mkdir -p /app/data

ENV NODE_ENV=production \
    PORT=4175 \
    DATA_DIR=/app/data

EXPOSE 4175

CMD ["npm", "start"]
