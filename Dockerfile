FROM node:20-slim

# Instala o FFmpeg no servidor Linux
RUN apt-get update && \
    apt-get install -y ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copia dependências e instala
COPY package.json ./
RUN npm install --production

# Copia o código do servidor e o frontend
COPY server.js ./
COPY public ./public

# Cria pasta temporária para processamento e downloads
RUN mkdir -p /app/uploads /app/processed

EXPOSE 3000

CMD ["node", "server.js"]
