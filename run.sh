#!/usr/bin/env bash
# 一键启动脚本：自动 source .env.local
set -e
cd "$(dirname "$0")"

if [ ! -d ".venv" ]; then
  echo "→ 创建虚拟环境 .venv"
  python3 -m venv .venv
fi
source .venv/bin/activate

echo "→ 安装依赖"
pip install -q -r requirements.txt

# 加载本地环境变量（含 API Key）
if [ -f ".env.local" ]; then
  set -a
  # shellcheck disable=SC1091
  source .env.local
  set +a
  echo "→ 已加载 .env.local（provider=${LLM_PROVIDER:-auto}, model=${OPENAI_MODEL:-${ANTHROPIC_MODEL:-mock}})"
elif [ -z "$OPENAI_API_KEY" ] && [ -z "$ANTHROPIC_API_KEY" ]; then
  echo "⚠ 未检测到 LLM API Key（OPENAI_API_KEY/ANTHROPIC_API_KEY），将以 Mock 模式运行。"
  echo "  复制 .env.example → .env.local 并填入 key，或自行 export。"
fi

PORT=${PORT:-5050}
exec python3 server.py
