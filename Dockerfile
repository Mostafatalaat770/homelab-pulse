FROM oven/bun:1-alpine
WORKDIR /app

ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}
ENV PORT=3000

COPY package.json tsconfig.json ./
COPY src ./src

EXPOSE 3000
USER bun
CMD ["bun", "run", "src/index.ts"]
