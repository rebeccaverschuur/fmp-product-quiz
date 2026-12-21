FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY scripts/read-questions /usr/local/bin/quiz-questions
COPY *.js questions.json ./
COPY lib/ lib/
RUN node -e "require('./lib/questions').validateQuiz(require('./questions.json')); require('./server')"
COPY public/ public/
USER node
CMD ["node","server.js"]
