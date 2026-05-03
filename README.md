# AI 增强视频学习平台 · Demo

基于论文 **arXiv:2604.15334v1**《Beyond Passive Viewing: A Pilot Study of a Hybrid Learning Platform Augmenting Video Lectures with Conversational AI》的方法骨架，融合 [THU-MAIC/OpenMAIC](https://github.com/THU-MAIC/OpenMAIC) 的多 Agent / 主动操控 UI / 完成页 / 暗黑沉浸等设计。

支持：
- **多课程**：`data/courses/<course_id>/`，URL `?course=xxx` 切换
- **多视频源**：YouTube / Bilibili / 本地 mp4
- **多 LLM provider**：OpenAI 兼容（OpenAI / 火山方舟 ARK / DeepSeek / 自托管 vLLM 等）/ Anthropic / Mock
- **一键自动化**：`tools/build_course.py` 把视频 URL → 完整课程包

---

## 一、复现论文方法

| 论文 §  | 方法                              | 实现                                                              |
| ------ | --------------------------------- | ----------------------------------------------------------------- |
| §3.2.1 | Timeline-Augmented RAG            | `find_segment(t)` — 按时间戳定位 segments                          |
| §3.2.1 | LLM 配置：温度 0.3、max 512 tokens | `call_llm` 全部 provider 都按此参数                                |
| §3.2.1 | 误解检测                          | `detect_misconception` 关键词/短语匹配 + 苏格拉底纠正提示             |
| §3.2 ① | Proactive Intervention            | `proactive_prompts.json` 时间戳触发暂停弹窗                        |
| §3.2 ② | Adaptive Formative Assessment     | `quizzes.json` + 章节自动加载 + 即时反馈                            |
| §3.2 ③ | Conversational Scaffolding        | 多轮 history 维持 + 苏格拉底 system prompt                         |
| §3.2 ④ | Misconception Detection           | 同上                                                               |
| Fig.1  | 4 Tab UI + Character Selection    | Tutor / Chat / Flashcards / Timestamps + Mike/Clara Agent 切换 |
| §4.2   | Behavioral Analytics              | 前端 stats → `/api/summary` 输出报告                              |

## 二、OpenMAIC 灵感融合

| 亮点 | 实现 |
| --- | --- |
| 多 Agent 课堂 | `agents.json` 定义 Mike 教练（苏格拉底）+ Clara 同学（peer），右上角一键切换 |
| AI 主动操控 UI | LLM 输出 `[DRAW:xxx]` `[FOCUS:tab]` `[SEEK:120]` 标记，前端解析 |
| 白板（Whiteboard）| `whiteboard.json` 预制概念图，AI 用 `[DRAW:key]` 唤起 |
| 完成页 + 学习总结 | 视频结束自动弹出，`/api/summary` 基于行为指标给评估 |
| 沉浸 / 暗黑模式 | 顶栏一键切换 |
| 语音输入 | Web Speech API |
| 课堂记录导出 | Markdown 笔记 |

## 三、目录结构

```
demo/
├── README.md
├── run.sh                              # 一键启动（自动 source .env.local）
├── requirements.txt
├── .env.example                        # 配置模板
├── .env.local                          # 本地实际配置（gitignore）
├── server.py                           # Flask 后端 — 多课程 + 多 LLM provider
├── index.html
├── static/
│   ├── style.css
│   ├── app.js                          # 多视频源适配（YouTube / Bilibili / Local）
│   └── videos/                         # 本地 mp4 放这里（gitignore）
├── data/
│   ├── _courses_index.json             # 课程注册表
│   ├── agents.json                     # 跨课通用：Mike + Clara
│   └── courses/
│       └── macro-econ-5/               # 一个课程一个目录
│           ├── video_meta.json
│           ├── segments.json
│           ├── proactive_prompts.json
│           ├── quizzes.json
│           ├── misconceptions.json
│           ├── flashcards.json
│           └── whiteboard.json
└── tools/
    └── build_course.py                 # 课程包自动生成工具
```

## 四、配置 LLM

复制模板：
```bash
cp .env.example .env.local
```

按下面任选一种填入 `.env.local`：

### A. 火山方舟 ARK（OpenAI 兼容）
```env
LLM_PROVIDER=openai
OPENAI_API_KEY=你的_key
OPENAI_BASE_URL=https://ark.cn-beijing.volces.com/api/coding/v3
OPENAI_MODEL=MiniMax-M2.7
```

### B. OpenAI 官方
```env
OPENAI_API_KEY=sk-...
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
```

### C. Anthropic
```env
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-haiku-4-5-20251001
```

### D. 任意 OpenAI 兼容服务
（DeepSeek / Qwen / Together / OpenRouter / 自托管 vLLM 等）按 A 模板替换即可。

## 五、运行

```bash
cd demo
./run.sh
```

打开 → http://127.0.0.1:5050

> 顶栏 status 会显示当前 provider/model；未配置 key 会自动落到 Mock 模式。

## 六、新增课程（三种方式）

### 方式 1：自动 — YouTube 视频
```bash
source .env.local && \
python3 tools/build_course.py \
  --youtube d9PxFR8mz-U \
  --lang en \
  --course-id macro-econ-5 \
  --topic '宏观经济学入门'
```
脚本会：① 拉字幕 → ② 调 LLM 生成 5 份 JSON → ③ 写 `data/courses/<id>/` → ④ 注册到索引。

### 方式 2：本地 mp4 + 自备字幕
```bash
# 把视频放到 demo/static/videos/macro.mp4
python3 tools/build_course.py \
  --srt notes.srt \
  --provider local \
  --video-id /static/videos/macro.mp4 \
  --course-id macro-local \
  --topic '宏观经济学（本地课）'
```
> SRT 可用 [Whisper](https://github.com/openai/whisper) 离线生成：`whisper macro.mp4 --model medium --language zh --output_format srt`

### 方式 3：B 站视频
```bash
python3 tools/build_course.py \
  --srt downloaded.srt \
  --provider bilibili \
  --video-id BV1xxxxxxxxx \
  --course-id ke-econ \
  --topic '中国宏观经济'
```
> B 站字幕可在 B 站登录后从字幕设置里下载，或用 [bili-cli-rs](https://github.com/yuv-x/bili-cli-rs) 之类工具。

生成完成后浏览器访问 `http://127.0.0.1:5050/?course=<course-id>`，或在顶栏下拉切换。

## 七、视频源对比

| Provider   | 时间戳监听  | 章节跳转 | 完成检测 | 备注                                   |
| ---------- | ----------- | -------- | -------- | -------------------------------------- |
| `youtube`  | ✅ 精确     | ✅       | ✅ 原生   | 推荐；YouTube IFrame API                |
| `local`    | ✅ 精确     | ✅       | ✅ 原生   | HTML5 `<video>`                        |
| `bilibili` | ⚠️ 估算     | ✅       | ⚠️ 按时长 | iframe 跨域无法读 currentTime，本地估算 |

## 八、API

| 路由                                | 说明                                        |
| ----------------------------------- | ------------------------------------------- |
| `GET /api/courses`                  | 列出所有课程                                |
| `GET /api/meta?course=xxx`          | 当前课程的视频元数据 + segments + agents     |
| `GET /api/segment?t=&course=`       | 按时间戳查询章节                            |
| `GET /api/quiz?segment_id=&course=` | 取章节 quiz                                 |
| `GET /api/whiteboard/<key>?course=` | 白板 SVG 资源                               |
| `POST /api/chat`                    | `{message, current_time, history, agent, course}` |
| `POST /api/summary`                 | 课程总结，基于前端 stats                     |
| `GET /api/health`                   | 后端 + LLM 配置状态                         |

## 九、安全提醒

- `.env.local` 已加入 `.gitignore`，不会被 commit
- 切勿把含 key 的命令贴到公开 issue
- 部署到公网时建议加 ACCESS_CODE / 反向代理鉴权

## 十、与论文的差异（明确说明）

- **RAG**：论文用 `text-embedding-004` 向量检索；demo 用时间戳直接定位（语义等价于"timestamp-based dynamic context retrieval"）
- **误解检测**：论文用 embedding 语义匹配；demo 用关键词+短语（生产化时可换向量检索）
- **LLM**：论文用 Gemini 1.5 Flash + Multimodal Live API；demo 默认 OpenAI 兼容（可接 ARK/MiniMax-M2.7、DeepSeek 等）
- **本地视频**：论文未涉及；demo 增加 HTML5 `<video>` 支持，便于私有视频教学
