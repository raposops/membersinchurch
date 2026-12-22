FROM node:20-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3030

# Instala apenas dependências de produção
COPY package*.json ./
RUN npm ci --omit=dev

# Copia código da aplicação
COPY . .

# Garante pastas de upload graváveis no container
RUN mkdir -p public/uploads/cifras public/uploads/certificados uploads

EXPOSE 3030

CMD ["node", "server.js"]
