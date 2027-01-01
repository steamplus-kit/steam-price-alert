FROM node:22-alpine

# curl 供 HEALTHCHECK 使用；git 供 github: 依赖解析兜底使用
RUN apk add --no-cache curl git

WORKDIR /app
ENV NODE_ENV=production \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=19012 \
    DATA_DIR=/app/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# 非 root 运行，挂载数据卷后确保目录属主正确
RUN mkdir -p /app/data && chown -R node:node /app
USER node
VOLUME ["/app/data"]

EXPOSE 19012
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${HTTP_PORT:-19012}/health" || exit 1

CMD ["node", "src/index.mjs"]
