"""
Hybrid Learning Platform — Demo Backend (multi-course + multi-LLM)

基于论文 arXiv:2604.15334v1《Beyond Passive Viewing》的方法骨架，
融合 OpenMAIC（THU-MAIC/OpenMAIC）的多 Agent / 白板 / AI 主动操控 UI / 完成页等灵感。

支持：
- 多课程（data/courses/<course_id>/）
- 多 LLM provider（OpenAI 兼容 / Anthropic）
- 多视频源（前端处理：YouTube / Bilibili / Local mp4）
"""
import json
import os
import re
from pathlib import Path
from flask import Flask, jsonify, render_template, request, send_from_directory

ROOT = Path(__file__).parent
DATA = ROOT / "data"
COURSES_DIR = DATA / "courses"

app = Flask(
    __name__,
    static_folder=str(ROOT / "static"),
    template_folder=str(ROOT),
)

# ---------- 共享数据 ----------
def _read(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


COURSES_INDEX = _read(DATA / "_courses_index.json")
AGENTS = _read(DATA / "agents.json")
AGENT_BY_ID = {a["id"]: a for a in AGENTS}

DEFAULT_COURSE = COURSES_INDEX.get("default") or COURSES_INDEX["courses"][0]["id"]


# ---------- 课程级数据加载（带缓存） ----------
_course_cache = {}


def load_course_data(course_id: str):
    if course_id in _course_cache:
        return _course_cache[course_id]
    cdir = COURSES_DIR / course_id
    if not cdir.is_dir():
        raise FileNotFoundError(f"course not found: {course_id}")
    files = ["video_meta", "segments", "proactive_prompts",
             "quizzes", "misconceptions", "flashcards", "whiteboard"]
    data = {f: _read(cdir / f"{f}.json") for f in files}
    _course_cache[course_id] = data
    return data


def get_course_id():
    cid = request.args.get("course") or DEFAULT_COURSE
    if not (COURSES_DIR / cid).is_dir():
        cid = DEFAULT_COURSE
    return cid


# ---------- Timeline-RAG ----------
def find_segment(segments, current_time: float):
    for seg in segments:
        if seg["start"] <= current_time < seg["end"]:
            return seg
    return segments[-1] if current_time >= segments[-1]["end"] else segments[0]


def detect_misconception(misconceptions, message: str):
    msg = message.lower()
    for m in misconceptions:
        for phrase in m.get("trigger_phrases", []):
            if phrase.lower() in msg:
                return m
        hits = sum(1 for kw in m.get("trigger_keywords", []) if kw.lower() in msg)
        if hits >= 2:
            return m
    return None


def build_system_prompt(segment, agent, course_meta, whiteboard_keys, misconception=None):
    parts = [
        f"# 角色\n{agent['persona']}",
        "",
        "# 任务",
        f"你嵌入在视频讲座播放器里，为用户提供实时辅导。本节课主题：{course_meta.get('topic', '未指定')}。",
        "回答语言：简体中文。回答风格：简洁、口语化、单条不超过 4 段。",
        "",
        "## 当前视频片段（学生此刻正在观看）",
        f"标题：{segment['title']}（{segment['start']}s–{segment['end']}s）",
        f"摘要：{segment['summary']}",
        f"关键概念：{', '.join(segment['key_concepts'])}",
    ]
    if segment.get("learning_objectives"):
        parts.append("学习目标：" + "；".join(segment["learning_objectives"]))

    parts += [
        "",
        "## 对话准则",
        "1. 学生提问时，先判断是否在当前片段范围内；如超出范围，简要点出，再用学生已知的概念衔接。",
        "2. 不要堆砌定义。先问一个引导性问题，根据学生回答再深入。",
        "3. 鼓励用具体例子来检验抽象概念。",
        "4. 出现错误概念时，先肯定学生的思考方向，再用反例或类比让学生自己发现矛盾。",
        "",
        "## 可用动作标记（在回复任意位置插入，前端会解析后渲染）",
    ]
    if whiteboard_keys:
        parts.append(f"- `[DRAW:<key>]` 唤起白板，可用 key：{', '.join(whiteboard_keys)}")
    parts += [
        "- `[FOCUS:flashcards]` / `[FOCUS:quiz]` / `[FOCUS:timestamps]` 引导学生切换右侧面板",
        "- `[SEEK:120]` 建议视频跳到第 120 秒（仅用户明确表示想回看时使用）",
        "动作标记尽量克制；只在能显著辅助理解时使用，且每条回复最多 1 个动作。",
    ]

    if misconception:
        parts += [
            "",
            "## ⚠️ 检测到常见误解",
            f"误解类型：{misconception['misconception']}",
            "纠正策略（必须严格执行）：",
            misconception["correction_hint"],
            "重要：不要直接说'你错了'。按照上面的策略用提问引导学生自己发现矛盾。",
        ]
    return "\n".join(parts)


ACTION_PATTERN = re.compile(r"\[(DRAW|FOCUS|SEEK):([^\]]+)\]")


def parse_actions(text: str):
    actions = [{"type": m.group(1).lower(), "target": m.group(2).strip()}
               for m in ACTION_PATTERN.finditer(text)]
    cleaned = ACTION_PATTERN.sub("", text).strip()
    return cleaned, actions


# ---------- LLM 调用层（双 provider） ----------
def get_llm_config():
    """返回 (provider, ready: bool) 元组。"""
    provider = os.environ.get("LLM_PROVIDER", "").lower()
    if not provider:
        if os.environ.get("OPENAI_API_KEY"):
            provider = "openai"
        elif os.environ.get("ANTHROPIC_API_KEY"):
            provider = "anthropic"
        else:
            provider = "mock"
    if provider == "openai":
        ready = bool(os.environ.get("OPENAI_API_KEY"))
    elif provider == "anthropic":
        ready = bool(os.environ.get("ANTHROPIC_API_KEY"))
    else:
        ready = True
    return provider, ready


def call_llm(system_prompt, history, user_message):
    provider, ready = get_llm_config()
    if provider == "mock" or not ready:
        return mock_response(user_message, system_prompt)
    if provider == "openai":
        return _call_openai(system_prompt, history, user_message)
    if provider == "anthropic":
        return _call_anthropic(system_prompt, history, user_message)
    return mock_response(user_message, system_prompt, note=f"(unknown provider {provider})")


def _call_openai(system_prompt, history, user_message):
    """OpenAI 兼容 API（默认 OpenAI；通过 OPENAI_BASE_URL 指向其他兼容服务，如火山方舟 ARK）。"""
    try:
        from openai import OpenAI
    except ImportError:
        return mock_response(user_message, system_prompt, note="(未安装 openai SDK)")

    client = OpenAI(
        api_key=os.environ["OPENAI_API_KEY"],
        base_url=os.environ.get("OPENAI_BASE_URL") or None,
    )
    messages = [{"role": "system", "content": system_prompt}]
    for turn in history[-6:]:
        messages.append({"role": turn["role"], "content": turn["content"]})
    messages.append({"role": "user", "content": user_message})

    try:
        resp = client.chat.completions.create(
            model=os.environ.get("OPENAI_MODEL", "gpt-4o-mini"),
            messages=messages,
            temperature=0.3,
            max_tokens=512,
        )
        return resp.choices[0].message.content or ""
    except Exception as e:
        return mock_response(user_message, system_prompt, note=f"(OpenAI 兼容 API 调用失败: {e})")


def _call_anthropic(system_prompt, history, user_message):
    try:
        from anthropic import Anthropic
    except ImportError:
        return mock_response(user_message, system_prompt, note="(未安装 anthropic SDK)")

    client = Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"])
    messages = []
    for turn in history[-6:]:
        messages.append({"role": turn["role"], "content": turn["content"]})
    messages.append({"role": "user", "content": user_message})

    try:
        resp = client.messages.create(
            model=os.environ.get("ANTHROPIC_MODEL", "claude-haiku-4-5-20251001"),
            max_tokens=512,
            temperature=0.3,
            system=system_prompt,
            messages=messages,
        )
        return resp.content[0].text
    except Exception as e:
        return mock_response(user_message, system_prompt, note=f"(Anthropic API 调用失败: {e})")


def mock_response(user_message, system_prompt, note=""):
    msg_lower = user_message.lower()
    seg_line = next((l for l in system_prompt.split("\n") if l.startswith("标题：")), "")
    is_misc = "⚠️ 检测到常见误解" in system_prompt
    is_clara = "你是 Clara" in system_prompt

    if is_misc:
        body = (
            "嗯，我注意到一个值得停下来想一想的地方。先别急着判断对错——你能不能换个角度问自己：\n"
            "如果你刚才说的那个理解是对的，会得出什么推论？这个推论符合常识吗？\n"
            "（试着把你的思考写出来，我们再一步一步检验。）"
        )
    elif "gdp" in msg_lower or "公式" in msg_lower:
        body = (
            "好问题。在我直接讲公式之前——你先猜：一个国家的产出主要由谁'买走'？\n"
            "想到几类买家就说几类。\n[DRAW:gdp_formula]"
        )
    elif "周期" in msg_lower or "衰退" in msg_lower:
        body = (
            "我先给你画一个经济周期的样子，你看着图回答我：\n"
            "图上'谷底'之后，是直接进入下一个'顶点'，还是中间还有一个阶段？\n[DRAW:business_cycle]"
        )
    elif "财政" in msg_lower or "货币" in msg_lower:
        body = (
            "我把两套工具画在白板上，请你做个分类小练习：\n"
            "'央行降息''政府发消费券''提高存款准备金率'各属于哪一类？\n[DRAW:policy_tools]"
        )
    elif "卡片" in msg_lower or "复习" in msg_lower:
        body = "想巩固刚才几个概念吗？右侧 Flashcards 我帮你打开。\n[FOCUS:flashcards]"
    elif is_clara:
        body = (
            f"嘿，我也在看{seg_line.replace('标题：', '')}这一段。\n"
            "你刚才那个理解我觉得有意思——但我有点犯迷糊：你能不能用一个生活例子帮我想清楚？\n"
            "我们可以一起琢磨。"
        )
    else:
        body = (
            f"好问题。我们正看到的是 {seg_line.replace('标题：', '')}。\n"
            "在我直接展开之前——你先告诉我，你目前是怎么理解这个概念的？\n"
            "哪怕只是一句话或者举个生活中的例子也好。基于你的起点，我才能给你更合适的解释。"
        )

    if note:
        body += f"\n\n_[Mock 模式 {note}]_"
    elif get_llm_config()[0] == "mock":
        body += "\n\n_[Mock 模式：未配置 API Key，演示用预设回复]_"
    return body


# ---------- 路由 ----------
@app.route("/")
def index():
    return render_template("index.html")


@app.route("/static/<path:p>")
def static_files(p):
    return send_from_directory(str(ROOT / "static"), p)


@app.route("/api/courses")
def api_courses():
    return jsonify(COURSES_INDEX)


@app.route("/api/meta")
def api_meta():
    cid = get_course_id()
    d = load_course_data(cid)
    return jsonify({
        "course_id": cid,
        "video": d["video_meta"],
        "segments": d["segments"],
        "proactive": d["proactive_prompts"],
        "flashcards": d["flashcards"],
        "agents": AGENTS,
        "available_courses": COURSES_INDEX["courses"],
    })


@app.route("/api/segment")
def api_segment():
    cid = get_course_id()
    t = float(request.args.get("t", 0))
    d = load_course_data(cid)
    return jsonify(find_segment(d["segments"], t))


@app.route("/api/quiz")
def api_quiz():
    cid = get_course_id()
    d = load_course_data(cid)
    sid = request.args.get("segment_id")
    return jsonify(d["quizzes"].get(str(sid), []))


@app.route("/api/whiteboard/<key>")
def api_whiteboard(key):
    cid = get_course_id()
    d = load_course_data(cid)
    item = d["whiteboard"].get(key)
    if not item:
        return jsonify({"error": "not found"}), 404
    return jsonify(item)


@app.route("/api/chat", methods=["POST"])
def api_chat():
    body = request.get_json(force=True)
    msg = (body.get("message") or "").strip()
    cur_t = float(body.get("current_time") or 0)
    history = body.get("history") or []
    agent_id = body.get("agent") or "mike"
    cid = body.get("course") or DEFAULT_COURSE
    if not (COURSES_DIR / cid).is_dir():
        cid = DEFAULT_COURSE
    if not msg:
        return jsonify({"error": "empty message"}), 400

    agent = AGENT_BY_ID.get(agent_id, AGENT_BY_ID["mike"])
    d = load_course_data(cid)
    seg = find_segment(d["segments"], cur_t)
    misc = detect_misconception(d["misconceptions"], msg)
    sp = build_system_prompt(seg, agent, d["video_meta"],
                             list(d["whiteboard"].keys()), misc)
    raw = call_llm(sp, history, msg)
    text, actions = parse_actions(raw)

    return jsonify({
        "reply": text,
        "actions": actions,
        "agent": agent_id,
        "course": cid,
        "segment": {"id": seg["id"], "title": seg["title"]},
        "misconception_detected": misc["id"] if misc else None,
        "current_time": cur_t,
    })


@app.route("/api/summary", methods=["POST"])
def api_summary():
    body = request.get_json(force=True)
    cid = body.get("course") or DEFAULT_COURSE
    if not (COURSES_DIR / cid).is_dir():
        cid = DEFAULT_COURSE
    d = load_course_data(cid)
    misconceptions = d["misconceptions"]

    stats = body.get("stats", {})
    chat_count = stats.get("chat_count", 0)
    quiz_correct = stats.get("quiz_correct", 0)
    quiz_total = stats.get("quiz_total", 0)
    seconds_active = stats.get("seconds_active", 0)
    misconceptions_hit = stats.get("misconceptions_hit", [])

    accuracy = (quiz_correct / quiz_total * 100) if quiz_total else 0
    minutes = seconds_active // 60

    if chat_count >= 8 and accuracy >= 80:
        verdict = "🌟 高度活跃 + 高准确率：你像论文中 AI 增强组的代表用户，建议继续保持对话式学习。"
    elif chat_count >= 8:
        verdict = "💬 活跃但答题准确率有提升空间。建议复习触发误解的几个点。"
    elif accuracy >= 80:
        verdict = "🎯 测验表现优秀，但与 AI 互动较少。试试在不熟的概念上多问几句。"
    else:
        verdict = "🌱 还在热身。建议挑一个掌握度低的章节用 Mike 教练的引导提问重看一遍。"

    miscon_note = []
    for mid in set(misconceptions_hit):
        m = next((x for x in misconceptions if x["id"] == mid), None)
        if m:
            miscon_note.append(m["misconception"])

    return jsonify({
        "verdict": verdict,
        "minutes_active": minutes,
        "chat_count": chat_count,
        "quiz_accuracy": round(accuracy, 1),
        "misconceptions_corrected": miscon_note,
        "next_steps": [
            "回到 Timestamps 标签，挑一个'掌握度低'的章节重看",
            "切换到 Clara 同伴模式，把刚学的内容向她'讲一遍'",
            "完成所有章节的 Quiz，目标准确率 ≥ 90%",
        ],
    })


@app.route("/api/import", methods=["POST"])
def api_import():
    """流式调用 tools/import_video.sh，把过程作为 SSE 推给前端。
    Body: {url: <YouTube URL/id>, course_id, topic, title}
    """
    import shlex
    import subprocess
    from flask import Response, stream_with_context

    body = request.get_json(force=True)
    url = (body.get("url") or "").strip()
    course_id = (body.get("course_id") or "").strip()
    topic = (body.get("topic") or "").strip()
    title = (body.get("title") or topic).strip()
    if not (url and course_id and topic):
        return jsonify({"error": "url, course_id, topic 必填"}), 400
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", course_id):
        return jsonify({"error": "course_id 仅允许小写字母数字和短横线"}), 400

    script = ROOT / "tools" / "import_video.sh"
    cmd = ["bash", str(script), url, course_id, topic, title]

    def gen():
        # 先 set env (.env.local 已由 run.sh 注入到当前进程)
        proc = subprocess.Popen(
            cmd, cwd=str(ROOT),
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, bufsize=1,
        )
        yield f"data: {json.dumps({'log': '→ 启动导入流程: ' + ' '.join(shlex.quote(c) for c in cmd)})}\n\n"
        try:
            for line in proc.stdout:
                yield f"data: {json.dumps({'log': line.rstrip()})}\n\n"
            proc.wait()
            ok = proc.returncode == 0
            # 清缓存让新课程立即可用
            global _course_cache, COURSES_INDEX
            _course_cache = {}
            COURSES_INDEX = _read(DATA / "_courses_index.json")
            yield f"data: {json.dumps({'done': True, 'ok': ok, 'course_id': course_id})}\n\n"
        except Exception as e:
            yield f"data: {json.dumps({'done': True, 'ok': False, 'error': str(e)})}\n\n"

    return Response(stream_with_context(gen()), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/api/health")
def api_health():
    provider, ready = get_llm_config()
    model = "—"
    if provider == "openai":
        model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")
    elif provider == "anthropic":
        model = os.environ.get("ANTHROPIC_MODEL", "claude-haiku-4-5-20251001")
    return jsonify({
        "ok": True,
        "provider": provider,
        "ready": ready,
        "model": model,
        "base_url": os.environ.get("OPENAI_BASE_URL", "(default)") if provider == "openai" else "—",
        "default_course": DEFAULT_COURSE,
        "courses": [c["id"] for c in COURSES_INDEX["courses"]],
        "agents": [a["id"] for a in AGENTS],
    })


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5050))
    p, ready = get_llm_config()
    print(f"\n  Hybrid Learning Demo")
    print(f"  → http://127.0.0.1:{port}")
    print(f"  LLM provider: {p} (ready={ready})")
    print(f"  Default course: {DEFAULT_COURSE}\n")
    app.run(host="127.0.0.1", port=port, debug=True)
