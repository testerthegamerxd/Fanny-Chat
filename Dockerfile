FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4173
ENV DATA_DIR=/data

COPY package.json ./
COPY index.html app.js styles.css server.mjs ./
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 4173
CMD ["npm", "start"]
