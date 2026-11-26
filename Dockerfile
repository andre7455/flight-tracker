FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-alpine AS backend
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 SERVE_STATIC=false FOLLOWED_DATA_PATH=/app/storage/followed.json BOAT_DATA_PATH=/app/storage/boats.json
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node backend ./backend
COPY --from=deps --chown=node:node /app/node_modules/ws ./node_modules/ws
COPY --chown=node:node data ./data
RUN mkdir /app/storage && chown node:node /app/storage
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8080/api/health', {signal: AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "backend/server.mjs"]

FROM nginx:stable-alpine AS frontend
COPY public /usr/share/nginx/html
COPY --from=deps /app/node_modules/leaflet/dist/ /usr/share/nginx/html/vendor/leaflet/
COPY docker/nginx.conf /etc/nginx/nginx.conf
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD wget -q -T 2 -O /dev/null http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
