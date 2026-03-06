FROM node:24-bookworm

WORKDIR /app

# Enable pnpm via Corepack
RUN corepack enable

# Install dependencies with cache-friendly order
COPY package.json pnpm-lock.yaml* ./
RUN pnpm install

# Copy source
COPY . .

EXPOSE 9467

CMD ["pnpm", "dev"]