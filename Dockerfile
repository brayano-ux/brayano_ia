# Image unique : le serveur (API, agent WhatsApp) ET le site / tableau de bord, à la même adresse.
# Construite depuis la racine du dépôt (Render : dockerContext « . », voir render.yaml ; docker-compose.yml).
FROM node:22-alpine

# ffmpeg : encodage des réponses en note vocale (OGG/Opus, voir apps/backend/src/ai/voice/voice-encoding.ts).
RUN apk add --no-cache ffmpeg

WORKDIR /app

ENV DATABASE_URL=postgresql://build:build@localhost:5432/build
ENV WHATSAPP_AUTH_DIR=/data/wa-session
# Le serveur sert ce dossier : page d'accueil sur « / », tableau de bord sur « /app/ ».
ENV DASHBOARD_DIR=/app/public

RUN mkdir -p /data/wa-session

COPY apps/backend/package*.json ./
RUN npm ci

COPY apps/backend/ ./
COPY apps/dashboard/ ./public/

RUN npx prisma generate
RUN npm run build

EXPOSE 3000

CMD ["npm", "start"]
