# Red Rooster — Docker image (Plan B: deploy on any Docker host)
# Use when Render asks for a card: Northflank, Cloady, Railway, Fly.io
# all accept a Dockerfile + the same two Turso env vars.
# Build:  docker build -t red-rooster .
# Run:    docker run -p 3000:3000 \
#           -e TURSO_DATABASE_URL='libsql://...' \
#           -e TURSO_AUTH_TOKEN='...' red-rooster
# Health: GET /api/health  ->  { "ok": true }
FROM oven/bun:1 AS app
WORKDIR /app

# Install deps first (cached unless package files change)
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
RUN bun install --frozen-lockfile

# Copy the rest and build the React client (client/dist)
COPY . .
RUN bun run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

# Serves client/dist + /api/* on $PORT; runs Turso migrations on start.
# Needs TURSO_DATABASE_URL + TURSO_AUTH_TOKEN at runtime (same values
# as the Render deploy — never bake the token into this image).
CMD ["bun", "run", "server/src/index.ts"]
