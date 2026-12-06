FROM node:24.13.0-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4174 \
    DATA_DIR=/app/.data

# .dockerignore keeps tests and QA scripts out of this wildcard, so a new
# backend module is packaged without editing this file.
COPY package.json *.mjs ./
COPY client/ ./client/
RUN install -d -o node -g node -m 700 /app/.data

USER node
CMD ["node", "server.mjs"]
