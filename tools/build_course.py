#!/usr/bin/env python3
"""
build_course.py — 一键把视频转换成 Hybrid Learning 平台的课程包

输入：
  - YouTube：--youtube <video_id> [--lang en|zh-Hans]   自动拉字幕
  - 本地/B 站：--srt <file.srt> --provider {bilibili|local} --video-id <bvid 或 mp4 路径>
  - 任何模式都需要：--course-id <slug> --topic '主题中文名'

输出：写入 ../data/courses/<course-id>/  以下文件
  video_meta.json / segments.json / proactive_prompts.json /
  quizzes.json / misconceptions.json / flashcards.json / whiteboard.json
并向 ../data/_courses_index.json 注册新课程。

示例：
  # YouTube 自动模式（需 pip install youtube-transcript-api）
  python3 tools/build_course.py --youtube d9PxFR8mz-U --course-id macro-econ-5 \\
      --topic '宏观经济学入门'

  # 本地 mp4 + 自备字幕
  python3 tools/build_course.py --srt notes.srt --provider local \\
      --video-id /static/videos/macro.mp4 --course-id macro-local --topic '宏观经济学'

  # B 站
  python3 tools/build_course.py --srt notes.srt --provider bilibili \\
      --video-id BV1xxxx --course-id ke-econ --topic '中国宏观经济'

需要环境变量（其中之一）：OPENAI_API_KEY [+ OPENAI_BASE_URL] [+ OPENAI_MODEL] / ANTHROPIC_API_KEY
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
COURSES = DATA / "courses"
INDEX = DATA / "_courses_index.json"


# ---------- 字幕拉取 / 解析 ----------
def fetch_youtube_transcript(video_id: str, lang: str):
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
    except ImportError:
        sys.exit("✗ 缺依赖：pip install youtube-transcript-api")
    langs = [lang, "en", "zh-Hans", "zh-CN"]
    items = YouTubeTranscriptApi.get_transcript(video_id, languages=langs)
    return [{"start": float(it["start"]), "duration": float(it.get("duration", 0)), "text": it["text"]} for it in items]


SRT_BLOCK = re.compile(
    r"(\d+)\s*\n(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*\n(.*?)(?:\n\n|\Z)",
    re.S,
)


def _srt_time_to_sec(s: str):
    s = s.replace(",", ".")
    h, m, rest = s.split(":")
    return int(h) * 3600 + int(m) * 60 + float(rest)


def parse_srt(path: Path):
    text = path.read_text(encoding="utf-8")
    # 同一份函数兼容 .srt / .vtt（vtt 没有数字行号，时间用 .）
    is_vtt = path.suffix.lower() == ".vtt" or text.lstrip().startswith("WEBVTT")
    out = []
    if is_vtt:
        # 提取所有时间戳块
        pattern = re.compile(
            r"(\d{2}:\d{2}:\d{2}[,.]\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}[,.]\d{3})[^\n]*\n(.*?)(?=\n\n|\Z)",
            re.S,
        )
        seen_text = set()
        for m in pattern.finditer(text):
            start = _srt_time_to_sec(m.group(1))
            end = _srt_time_to_sec(m.group(2))
            body = re.sub(r"<[^>]+>", "", m.group(3))
            body = re.sub(r"\s+", " ", body).strip()
            # YouTube 自动字幕会重复，按文本+大致时间去重
            key = (round(start), body)
            if not body or key in seen_text:
                continue
            seen_text.add(key)
            out.append({"start": start, "duration": end - start, "text": body})
    else:
        for m in SRT_BLOCK.finditer(text):
            start = _srt_time_to_sec(m.group(2))
            end = _srt_time_to_sec(m.group(3))
            body = re.sub(r"<[^>]+>", "", m.group(4)).strip().replace("\n", " ")
            out.append({"start": start, "duration": end - start, "text": body})
    return out


def transcript_to_text(transcript):
    """合并字幕成 [(start, end, text)] 段落形式（每段 ~30s）"""
    lines = []
    for t in transcript:
        ts = f"[{int(t['start']):>4}s] {t['text']}"
        lines.append(ts)
    return "\n".join(lines)


# ---------- LLM 调用 ----------
SYSTEM = """你是一名教学设计师助手。我会给你一段视频的字幕（每行前缀是时间戳，单位秒）和课程基本信息。
请输出**严格 JSON**，包含以下五个字段（字段名固定，不要省略，不要写注释，不要写 markdown 代码块包装）：

{
  "segments": [
    {
      "id": 1,
      "start": 0,
      "end": 60,
      "title": "一句话章节标题",
      "summary": "120-200 字的中文教学摘要，提炼这一段讲的核心概念、定义、关键例子。",
      "key_concepts": ["关键术语1", "关键术语2", "..."],
      "learning_objectives": ["这一段学完后能做的事1", "..."]
    }
    // 5–8 段；start/end 必须以秒为整数，覆盖整个视频，不重叠
  ],
  "proactive_prompts": [
    {
      "timestamp": 75,
      "segment_id": 1,
      "type": "concept_check | anti_misconception | application",
      "title": "弹窗标题（≤14 字）",
      "message": "在视频暂停时给学习者的引导问题（苏格拉底式、不直接给答案、≤80 字）"
    }
    // 每段 0–1 条，触发点放在该段中后部，避免视频开头/结尾
  ],
  "quizzes": {
    "1": [
      { "question": "题干", "options": ["A 选项", "B 选项", "C 选项", "D 选项"],
        "answer": 1, "explanation": "为什么是 B（≤80 字）" }
    ]
    // key 是 segment id 字符串；每段 1–2 题
  },
  "misconceptions": [
    {
      "id": "lower_snake_case_id",
      "trigger_keywords": ["关键词1", "关键词2"],
      "trigger_phrases": ["完整短语1", "短语2"],
      "misconception": "学生常见的错误理解（一句话）",
      "correction_hint": "苏格拉底式纠正策略：先问什么，再用什么反例引导，避免直接说错。"
    }
    // 3–6 条
  ],
  "flashcards": [
    { "front": "概念名", "back": "30-60 字的精炼定义/解释", "segment_id": 1 }
    // 6–12 张
  ]
}

约束：
1. 中文输出（除英文专有名词外），简洁、精准。
2. start/end 必须是整数秒，且段间不重叠不留白。
3. 不要输出 ```json``` 包裹，不要输出任何说明文字，只输出一个合法 JSON 对象。"""


def call_llm(prompt: str):
    if os.environ.get("OPENAI_API_KEY"):
        return _call_openai(prompt)
    if os.environ.get("ANTHROPIC_API_KEY"):
        return _call_anthropic(prompt)
    sys.exit("✗ 未设置 OPENAI_API_KEY 或 ANTHROPIC_API_KEY")


def _call_openai(prompt):
    from openai import OpenAI
    client = OpenAI(
        api_key=os.environ["OPENAI_API_KEY"],
        base_url=os.environ.get("OPENAI_BASE_URL") or None,
    )
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")
    print(f"→ 调用 OpenAI 兼容 API（model={model}）…", file=sys.stderr)
    resp = client.chat.completions.create(
        model=model,
        messages=[{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}],
        temperature=0.3,
        max_tokens=8192,
    )
    return resp.choices[0].message.content


def _call_anthropic(prompt):
    from anthropic import Anthropic
    client = Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"])
    model = os.environ.get("ANTHROPIC_MODEL", "claude-haiku-4-5-20251001")
    print(f"→ 调用 Anthropic（model={model}）…", file=sys.stderr)
    resp = client.messages.create(
        model=model,
        max_tokens=8192,
        temperature=0.3,
        system=SYSTEM,
        messages=[{"role": "user", "content": prompt}],
    )
    return resp.content[0].text


def extract_json(text: str):
    text = text.strip()
    # 去 markdown fence
    if text.startswith("```"):
        text = re.sub(r"^```(json)?\s*|\s*```$", "", text, flags=re.S)
    # 找首个 { ... } 平衡块
    i = text.find("{")
    if i < 0:
        sys.exit("✗ LLM 未返回 JSON：\n" + text[:400])
    depth = 0
    for j, ch in enumerate(text[i:], start=i):
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return json.loads(text[i:j + 1])
    sys.exit("✗ JSON 未闭合")


# ---------- 主流程 ----------
def main():
    p = argparse.ArgumentParser(formatter_class=argparse.RawDescriptionHelpFormatter, description=__doc__)
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--youtube", help="YouTube video id")
    src.add_argument("--srt", help="SRT 字幕文件路径")
    p.add_argument("--lang", default="en", help="YouTube 字幕优先语言")
    p.add_argument("--provider", choices=["youtube", "bilibili", "local"], default=None,
                   help="--srt 模式必填；--youtube 默认 youtube")
    p.add_argument("--video-id", help="对 bilibili=BV 号；local=mp4 文件 URL（如 /static/videos/x.mp4）；youtube 模式忽略")
    p.add_argument("--course-id", required=True, help="课程 slug，如 macro-econ-5")
    p.add_argument("--topic", required=True, help="课程主题中文名")
    p.add_argument("--title", help="课程标题（默认用 topic）")
    p.add_argument("--duration", type=int, default=0, help="视频总时长秒（local/bilibili 必填）")
    p.add_argument("--language", default="zh", help="视频原始语言：en/zh")
    p.add_argument("--dry-run", action="store_true", help="只打印生成的 JSON，不写盘")
    args = p.parse_args()

    # 字幕
    if args.youtube:
        provider = "youtube"
        video_id = args.youtube
        transcript = fetch_youtube_transcript(args.youtube, args.lang)
        duration = int(transcript[-1]["start"] + transcript[-1]["duration"]) if transcript else args.duration
    else:
        if not args.provider or not args.video_id:
            sys.exit("✗ --srt 模式必须指定 --provider 与 --video-id")
        provider = args.provider
        video_id = args.video_id
        transcript = parse_srt(Path(args.srt))
        duration = int(transcript[-1]["start"] + transcript[-1]["duration"]) if transcript else args.duration

    if not transcript:
        sys.exit("✗ 字幕为空")

    print(f"✓ 字幕：{len(transcript)} 行，约 {duration}s", file=sys.stderr)

    user_prompt = f"""课程基本信息：
- 课程主题: {args.topic}
- 视频时长: {duration} 秒
- 视频源: {provider}
- 视频 ID: {video_id}

字幕（带时间戳）:
{transcript_to_text(transcript)}

请按系统消息中的格式生成完整 JSON。"""

    raw = call_llm(user_prompt)
    course = extract_json(raw)

    # 校验
    for k in ("segments", "proactive_prompts", "quizzes", "misconceptions", "flashcards"):
        if k not in course:
            sys.exit(f"✗ LLM 输出缺少字段: {k}")

    # 组装 video_meta
    video_meta = {
        "course_id": args.course_id,
        "title": args.title or args.topic,
        "topic": args.topic,
        "language": args.language,
        "duration_seconds": duration,
        "channel": "",
        "description": "",
        "provider": provider,
        "video_id": video_id if provider != "local" else None,
        "video_url": video_id if provider == "local" else None,
    }

    bundle = {
        "video_meta.json": video_meta,
        "segments.json": course["segments"],
        "proactive_prompts.json": course["proactive_prompts"],
        "quizzes.json": course["quizzes"],
        "misconceptions.json": course["misconceptions"],
        "flashcards.json": course["flashcards"],
        "whiteboard.json": course.get("whiteboard", {}),  # 通用：留空，由教师后期补
    }

    if args.dry_run:
        print(json.dumps(bundle, ensure_ascii=False, indent=2))
        return

    target = COURSES / args.course_id
    target.mkdir(parents=True, exist_ok=True)
    for fname, content in bundle.items():
        (target / fname).write_text(json.dumps(content, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"  → {target.relative_to(ROOT)}/{fname}", file=sys.stderr)

    # 注册到课程索引
    idx = json.loads(INDEX.read_text(encoding="utf-8"))
    idx["courses"] = [c for c in idx["courses"] if c["id"] != args.course_id]
    idx["courses"].append({
        "id": args.course_id,
        "title": video_meta["title"],
        "topic": args.topic,
        "provider": provider,
        "language": args.language,
    })
    INDEX.write_text(json.dumps(idx, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✓ 课程 {args.course_id} 已生成并注册。访问：http://127.0.0.1:5050/?course={args.course_id}", file=sys.stderr)


if __name__ == "__main__":
    main()
