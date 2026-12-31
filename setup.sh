#!/bin/bash
# Cài thư viện cho máy đang dùng. Chạy: bash setup.sh
#
# Chạy lại khi: cắm ổ sang máy khác, hoặc package.json thay đổi.
# Thư viện nằm ở ổ trong máy (~/.aipippip-digital) và được nối vào project bằng
# symlink, vì ổ di động đọc hàng chục nghìn file nhỏ rất chậm.
set -euo pipefail

cd "$(dirname "$0")"
STORE="$HOME/.aipippip-digital"

if ! command -v npm >/dev/null; then
  echo "Chưa có Node.js. Cài bản 20 trở lên tại https://nodejs.org rồi chạy lại." >&2
  exit 1
fi

mkdir -p "$STORE"
cp package.json package-lock.json "$STORE/"
(cd "$STORE" && npm ci --no-audit --no-fund)

# "npm install" chạy nhầm trong project sẽ tạo thư mục thật ở đây.
if [ -d node_modules ] && [ ! -L node_modules ]; then
  echo "Đang xoá node_modules cũ trên ổ di động, có thể mất vài phút..."
  rm -rf node_modules
fi
ln -sfn "$STORE/node_modules" node_modules

echo "Xong. Chạy thử: npm run dev"
