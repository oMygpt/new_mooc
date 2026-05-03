#!/usr/bin/env bash
# import_video.sh — 一键导入视频开关
#
# 把 YouTube/B站 视频 → 下载本地 mp4 → 拉字幕 → LLM 生成全套课程数据 → 注册
#
# 用法：
#   ./tools/import_video.sh <YouTube URL 或 video id> <course-id> '<topic>' [video title]
#
# 例子：
#   ./tools/import_video.sh d8uTB5XorBw macro-econ-5 '宏观经济学入门'
#   ./tools/import_video.sh https://youtu.be/PHe0bXAIuk0 econ-machine '经济机器是如何运行的'
#
# 需要：
#   - yt-dlp（自动跳过下载已存在的文件）
#   - .env.local 含 LLM 配置（OPENAI_* 或 ANTHROPIC_*）
#
# 行为：
#   1. 用 yt-dlp 下载 mp4 → demo/static/videos/<course-id>.mp4
#   2. 用 yt-dlp 拉自动字幕 → /tmp/<videoid>.en.vtt
#   3. 调 build_course.py，--provider local，自动生成 segments/quiz/误解/flashcards
#   4. 提示用户重启 server（或自动重启）
#
# Tip: 已存在的视频/字幕/课程会复用，不会重新下/重新生成。--force 可强制重跑。

set -e

usage() {
  cat <<EOF
Usage: $0 <YouTube URL or video id> <course-id> '<topic>' [title] [--force]
  e.g.  $0 d8uTB5XorBw macro-econ-5 '宏观经济学入门'
EOF
  exit 1
}

# ---- 参数解析 ----
[[ "$1" == "" || "$2" == "" || "$3" == "" ]] && usage
URL_OR_ID="$1"
COURSE_ID="$2"
TOPIC="$3"
TITLE="${4:-$TOPIC}"
FORCE=0
[[ "${5:-}" == "--force" || "${4:-}" == "--force" ]] && FORCE=1

# ---- 路径 ----
DEMO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VIDEOS_DIR="$DEMO_DIR/static/videos"
COURSE_DIR="$DEMO_DIR/data/courses/$COURSE_ID"
mkdir -p "$VIDEOS_DIR" "$COURSE_DIR"

# 提取 YouTube video id（接受完整 URL 或纯 id）
YT_ID=$(echo "$URL_OR_ID" | sed -E 's#.*[?&]v=([A-Za-z0-9_-]{11}).*#\1#; s#.*youtu\.be/([A-Za-z0-9_-]{11}).*#\1#')
if [[ ! "$YT_ID" =~ ^[A-Za-z0-9_-]{11}$ ]]; then
  echo "✗ 无法识别 YouTube ID：$URL_OR_ID（仅支持 11 位 ID 或标准 URL）"
  exit 2
fi

VIDEO_FILE="$VIDEOS_DIR/$COURSE_ID.mp4"
SUB_FILE="/tmp/$YT_ID.en.vtt"

cd "$DEMO_DIR"

# ---- venv + env ----
if [[ ! -d ".venv" ]]; then
  echo "→ 首次运行：创建 .venv"
  python3 -m venv .venv
  ./.venv/bin/pip install -q -r requirements.txt
fi
# shellcheck disable=SC1091
source .venv/bin/activate

if [[ -f ".env.local" ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env.local
  set +a
fi

if [[ -z "$OPENAI_API_KEY$ANTHROPIC_API_KEY" ]]; then
  echo "✗ 未配置 LLM API Key（OPENAI_API_KEY 或 ANTHROPIC_API_KEY）。先填 .env.local"
  exit 3
fi

# ---- Step 1: 下载视频（已存在则跳过） ----
if [[ -f "$VIDEO_FILE" && $FORCE -eq 0 ]]; then
  echo "→ [1/3] 视频已存在：$VIDEO_FILE（跳过下载，加 --force 强制重下）"
else
  echo "→ [1/3] 下载视频 → $VIDEO_FILE"
  yt-dlp -f "best[ext=mp4][height<=720]/best[height<=720]/best" \
         --merge-output-format mp4 \
         --no-playlist \
         -o "$VIDEO_FILE" \
         "https://www.youtube.com/watch?v=$YT_ID"
fi

# ---- Step 2: 拉字幕（人工 > 自动） ----
if [[ -f "$SUB_FILE" && $FORCE -eq 0 ]]; then
  echo "→ [2/3] 字幕已存在：$SUB_FILE（跳过）"
else
  echo "→ [2/3] 下载字幕 → $SUB_FILE"
  cd /tmp
  yt-dlp --write-auto-sub --write-sub --sub-lang "en.*,en" \
         --skip-download -o "%(id)s.%(ext)s" \
         "https://www.youtube.com/watch?v=$YT_ID" 2>&1 | grep -E "Writing|ERROR" | head -5
  cd "$DEMO_DIR"
  if [[ ! -f "$SUB_FILE" ]]; then
    # 兜底：找任何 en* 字幕
    SUB_FILE=$(ls /tmp/${YT_ID}.en*.vtt 2>/dev/null | head -1)
    if [[ -z "$SUB_FILE" ]]; then
      echo "✗ 未拉到字幕。可能此视频无字幕，或者要手动提供 SRT。"
      exit 4
    fi
  fi
fi

# ---- 计算视频时长 ----
DURATION=$(python3 -c "import re,sys; t=open('$SUB_FILE',encoding='utf-8').read(); m=re.findall(r'(\d{2}):(\d{2}):(\d{2})[,.]\d{3}\s*-->',t); m=m[-1] if m else ('0','0','0'); print(int(m[0])*3600+int(m[1])*60+int(m[2]))")

# ---- Step 2.5: 复制字幕到 static/videos/ ----
LOCAL_SUB="$VIDEOS_DIR/$COURSE_ID.en.vtt"
cp "$SUB_FILE" "$LOCAL_SUB"
echo "  → 字幕复制到 $LOCAL_SUB"

# ---- Step 3: LLM 生成课程包 ----
echo "→ [3/3] 调用 LLM 生成课程包（time≈30-90s）…"
python3 tools/build_course.py \
  --srt "$SUB_FILE" \
  --provider local \
  --video-id "/static/videos/$COURSE_ID.mp4" \
  --duration "$DURATION" \
  --course-id "$COURSE_ID" \
  --topic "$TOPIC" \
  --title "$TITLE" \
  --language en

# 注入字幕到 video_meta
python3 - <<PYEOF
import json
from pathlib import Path
p = Path("$COURSE_DIR/video_meta.json")
m = json.loads(p.read_text(encoding="utf-8"))
m["subtitles"] = [{"src": "/static/videos/$COURSE_ID.en.vtt", "lang": "en", "label": "English", "default": True}]
p.write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
PYEOF

# ---- 提示热更新 ----
echo
echo "✓ 课程已就绪：$COURSE_DIR"
if pgrep -f "python3 server.py" > /dev/null; then
  echo "→ 检测到 server 在运行，触发热更新…"
  # Flask debug 模式监控 .py，但 JSON 不会触发；这里 touch server.py 强制 reload
  touch "$DEMO_DIR/server.py"
  echo "✓ 已 touch server.py 触发 Flask reload"
else
  echo "  启动 server：./run.sh"
fi
echo
echo "→ 浏览器访问：http://127.0.0.1:5050/?course=$COURSE_ID"
