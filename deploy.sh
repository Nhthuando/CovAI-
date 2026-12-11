#!/bin/bash
set -e

echo "🚀 BẮT ĐẦU TRIỂN KHAI DỰ ÁN COVAI (PROD)"

COMPOSE_FILE="docker-compose.yml"
if [ -f "docker-compose.prod.yml" ]; then
    COMPOSE_FILE="docker-compose.prod.yml"
fi
echo "📄 Sử dụng Compose file: $COMPOSE_FILE"

if [ -d ".git" ]; then
    echo "📦 Đang kéo code mới từ Git..."
    git pull origin main
fi

echo "🔨 Đang build image mới trước khi khởi động lại..."
docker compose -f "$COMPOSE_FILE" build

echo "🚀 Đang cập nhật services (minimal downtime)..."
docker compose -f "$COMPOSE_FILE" up -d --remove-orphans

echo "⏳ Đang chờ backend sẵn sàng tại /api/health..."
HEALTH_OK=0
for i in $(seq 1 30); do
    if docker compose -f "$COMPOSE_FILE" exec -T server node -e "fetch('http://127.0.0.1:5000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
        HEALTH_OK=1
        break
    fi
    sleep 2
done

if [ "$HEALTH_OK" -ne 1 ]; then
    echo "❌ Backend không phản hồi /api/health sau 60s!"
    docker compose -f "$COMPOSE_FILE" logs --tail=50 server || true
    exit 1
fi

echo "🗄️ Đang đồng bộ Prisma Client & additive SQL migration..."
docker compose -f "$COMPOSE_FILE" exec -T server npx prisma generate
if [ -f "server/scripts/applyVersionControlMigration.mjs" ]; then
    docker compose -f "$COMPOSE_FILE" exec -T server node scripts/applyVersionControlMigration.mjs --apply
fi
if [ "${RUN_PRISMA_DB_PUSH:-false}" = "true" ]; then
    docker compose -f "$COMPOSE_FILE" exec -T server npx prisma db push
fi

echo "📊 TRẠNG THÁI HỆ THỐNG:"
docker compose -f "$COMPOSE_FILE" ps

echo "✅ TRIỂN KHAI THÀNH CÔNG!"
echo "🌐 Truy cập giao diện tại: https://covai.tech"
echo "📜 Để xem log server: docker compose -f docker-compose.prod.yml logs -f server"
echo "💾 Để xem tình trạng server: docker stats --no-stream"
echo "❌ Để tắt server: docker compose -f $COMPOSE_FILE down"
