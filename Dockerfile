# Production Dockerfile for Render / Koyeb / Hugging Face / Cloud Run (Node/Express + Vite + WebSocket Bridge)
FROM node:22-slim AS builder
WORKDIR /app
COPY package*.json .npmrc* ./
RUN if [ -f package-lock.json ]; then npm ci --legacy-peer-deps --no-audit --no-fund; else npm install --legacy-peer-deps --no-audit --no-fund; fi
COPY . .
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=10000
COPY --from=builder /app/package*.json ./
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/vercel.json ./vercel.json
COPY --from=builder /app/render.yaml ./render.yaml
COPY --from=builder /app/.env.example ./.env.example
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/server ./server
RUN mkdir -p /app/data
EXPOSE 10000
CMD ["./node_modules/.bin/tsx", "server.ts"]
