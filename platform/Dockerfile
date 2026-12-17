FROM node:24-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53
WORKDIR /opt/platform
COPY package*.json ./
RUN npm ci --ignore-scripts --omit=dev --no-fund --no-audit && npm cache clean --force
COPY *.mjs ./
COPY public ./public
ENV NODE_ENV=production
USER node
CMD ["node","start.mjs"]
