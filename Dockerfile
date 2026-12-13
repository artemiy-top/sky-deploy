FROM oven/bun:1-debian
WORKDIR /app
USER root
COPY package.json ./
COPY tsconfig.json ./
COPY src ./src
RUN mkdir -p /data
ENV PORT=3000
EXPOSE 3000
CMD ["bun", "src/server/index.ts"]