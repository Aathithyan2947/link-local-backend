# syntax=docker/dockerfile:1
# Backend image for AWS (ECS Fargate, arm64). The same image runs the API (default command)
# and database migrations (`npx prisma migrate deploy`, run as a one-off task before a deploy).

# --- Build: compile TypeScript with all dependencies ---
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY src ./src
RUN npx prisma generate && npm run build

# --- Run: production dependencies (the Prisma CLI included) and the compiled app ---
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# ffmpeg: poster frames for uploaded videos (src/lib/storage.ts).
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates ffmpeg \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY prisma/schema.prisma ./prisma/schema.prisma
COPY prisma/migrations ./prisma/migrations
RUN npx prisma generate
COPY --from=build /app/dist ./dist
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
