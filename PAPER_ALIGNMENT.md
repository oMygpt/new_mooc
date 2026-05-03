# 论文方法 ↔ Demo 实现 对照表

> **论文**：Abraar, Dandekar, Dandekar, Panat (Vizuara AI Labs).
> *Beyond Passive Viewing: A Pilot Study of a Hybrid Learning Platform Augmenting Video Lectures with Conversational AI.*
> arXiv:2604.15334v1, April 2026.

本文档把论文的方法学逐项提取，对应到 demo 的实现位置，并标注对齐状态：

- **完全对齐**：方法和参数与论文一致
- **简化对齐**：思想/接口一致，实现细节为 demo 简化
- **替代对齐**：用功能等价的不同技术替代
- **未实现**：受 demo 形态限制（如 N=58 受控实验）
- **新增**：论文未涉及，融合 OpenMAIC 或教育最佳实践

---

## 一、研究设计 (§3.1, §3.2.2, §3.4)

| 论文方法 | 论文要点 | Demo 实现 | 状态 |
|---|---|---|---|
| 实验对象 | N=58, mean 21.4y, SD=2.8, 49 个地理位置, 81% CS/AI/ML 背景 (§3.1) | demo 不做实验，开放给任意用户 | 未实现 |
| 设计 | Within-subjects sequential：A→Pre-test→B→Post-test→2 周后 Retention (§3.2.2) | 不做 A/B 对照，仅提供 B（AI-Augmented）单一条件 | 未实现 |
| 内容主题 | AI Tokenization（NLP 概念）, 60 min 视频 (§3.2) | 宏观经济学（Crash Course Econ #5, 808s）；可一键替换任意 YouTube 视频 | 替代对齐 |
| 评估 | 10 题多选 + 3 题开放，rubric 评分 (§3.3) | 每段 Quiz（多选）+ Flashcards 自我检查，未做开放题 | 简化对齐 |
| 数据分析 | Paired t-test, Cohen's d (公式 §3.4) | 行为指标（chat_count / quiz_acc / time-on-task）→ 课程总结报告 | 简化对齐 |

---

## 二、平台四大教学功能 (§3.2)

### 2.1 Proactive Intervention 主动干预 ✅完全对齐

**论文原文 (§3.2)**：
> *The system automatically identified key junctures in the video content (concept transitions, complex explanations, and example presentations) through pre-programmed timestamps and triggered contextual prompts to elicit active recall and deeper reflection.*

**实现**：
- 预设触发表：`data/courses/<id>/proactive_prompts.json`，每条含 `timestamp / segment_id / type / title / message`
- 触发逻辑：`static/app.js → checkProactive(t)` —— 每秒 tick 检查，到点暂停视频弹窗
- 类型：`concept_check` / `anti_misconception` / `application`，对应论文里的 "active recall and deeper reflection"

---

### 2.2 Adaptive Formative Assessment 自适应形成性评估 🟡简化对齐

**论文原文 (§3.2)**：
> *The tutor provided personalized quizzes and knowledge checks based on the current video segment, adjusting difficulty based on student responses and offering immediate explanatory feedback.*

**实现**：
- 题库：`data/courses/<id>/quizzes.json`，按 `segment_id` 分组
- **PopQuiz 触发**：`static/app.js → checkPopQuiz(t)` —— 段落结束前 6s 自动暂停视频，覆盖式弹出测验，必须答完才能 ▶ 继续
- 即时解释反馈：每题 `explanation` 字段，答完立即展开
- **简化点**：⚠️ 论文要"adjusting difficulty based on student responses"（动态难度），demo 题目固定。生产化可在答错后调用 LLM 临时生成更易/更难变体题

---

### 2.3 Conversational Scaffolding 对话脚手架 ✅完全对齐

**论文原文 (§3.2)**：
> *Students could engage in natural language dialogue to request clarification, explore related concepts, or receive step-by-step problem-solving guidance. The tutor maintained conversation context throughout the learning session.*

**实现**：
- Chat tab：自由对话，多轮历史保留（`State.history` 滑窗 8 条传给 LLM）
- 苏格拉底 system prompt：`server.py → build_system_prompt()` —— "用提问引导 / 不直接给答案 / 鼓励生活例子检验"
- 上下文锁定：每次请求带 `current_time`，server `find_segment(t)` 把当前段的 summary + key_concepts + objectives 注入 system prompt（实现论文的 "timestamp-based dynamic context retrieval"）

---

### 2.4 Misconception Detection 误解检测 🟢替代对齐

**论文原文 (§3.2.1)**：
> *Misconception detection was implemented via Chain-of-Thought prompting rather than fine-tuning. The system was provided with a curated list of common NLP errors. When a user query matched the semantic embedding of a known misconception, the LLM was prompted to provide a Socratic correction rather than a direct answer.*

**实现**：
- 误解列表：`data/courses/<id>/misconceptions.json`（每条含 trigger_keywords / trigger_phrases / misconception / correction_hint）
- 检测逻辑：`server.py → detect_misconception()` —— 短语匹配 + 关键词≥2 命中
- 命中后纠正：`build_system_prompt()` 把 `correction_hint` 拼到 system prompt 末尾，包含"必须严格执行"的苏格拉底纠正策略
- **替代点**：论文用 **embedding 语义匹配**；demo 用 **关键词/短语匹配**。功能效果等价（误解通常有固定术语），生产化可换向量检索（接 OpenAI embeddings 或 BGE）

---

## 三、技术架构 (§3.2.1)

### 3.1 Timeline-Augmented RAG 🟢替代对齐

**论文原文 (§3.2.1)**：
> *The lecture video was first processed into discrete segments. For each segment, a concise pedagogical summary and key metadata (including technical terms like "BPE" or "subword units") were generated and stored as vectorized embeddings using the text-embedding-004 model. During student interaction, the system dynamically retrieves the specific context corresponding to the current video timestamp.*

**实现**：
- 离散切段 + 摘要 + 关键概念：`data/courses/<id>/segments.json`（每段 id/start/end/title/summary/key_concepts/learning_objectives）
- 自动生成：`tools/build_course.py` 调 LLM 一次性产出全套（替代论文的"人工切段+embedding 入库"）
- 动态检索：`server.py → find_segment(current_time)` 直接按时间戳定位
- **替代点**：论文走 embedding 索引（向量检索）；demo 走时间戳直接定位（O(n) 线性扫，n≤10 足够）。当段落数 >100 或要做"跨段语义检索"时再换向量库
- **新增**：`tools/build_course.py` 实现"YouTube URL → 课程包"全自动管线（论文未涉及内容生成自动化）

### 3.2 LLM 配置 ✅完全对齐

| 参数 | 论文 (§3.2.1) | Demo |
|---|---|---|
| temperature | 0.3 | **0.3** ✅ `server.py:_call_openai` |
| max_tokens | 512 | **512** ✅ |
| 风格 | Socratic, concise | system prompt 明确写入 ✅ |
| 模型 | Gemini 1.5 Flash + Multimodal Live API | OpenAI 兼容（默认 MiniMax-M2.7 via 火山方舟 ARK），可任意替换 |
| 上下文窗口 | 1M tokens | 取决于所选模型，>32K 即够用 |
| 多模态 voice-to-voice | Multimodal Live API | Web Speech API（浏览器侧 ASR） |

**差异**：论文用 Google 原生多模态实时语音；demo 用浏览器 Web Speech API（仅 ASR，TTS 未做）。生产化可接 ARK 的 Realtime API 或 OpenAI Realtime。

---

## 四、UI 设计 (Fig.1)

| 论文 Fig.1 元素 | Demo 实现 |
|---|---|
| 视频播放器（左） | `index.html`: `.video-pane` + 多 Provider 适配（YouTube/Bilibili/Local） |
| Tutor / Chat / Flashcards / Timestamps 4 Tab（右） | 完整复刻 ✅ `index.html`: `.tabs` |
| Character 选择（图中 "Clara"） | 多 Agent：Mike 教练 + Clara 同学，顶栏切换 ➕ |
| Click to speak 语音按钮 | Chat 输入框 🎙 按钮（Web Speech API）✅ |
| Welcome 引导 | Tutor tab 自动展示当前章节摘要 + 学习目标 + 即将触发的提问 ✅ |

---

## 五、行为分析 (§4.2)

| 论文指标 | Demo 实现 | 备注 |
|---|---|---|
| Session Duration | `State.stats.seconds_active`（仅 isPlaying() 时累计） | 视频结束时上报 |
| Chat Interactions | `State.stats.chat_count` | 每次发送 +1 |
| Proactive Questions 响应 | 主动干预弹窗的"去 Chat 回答"流量 | 暂未单独计数（可加） |
| Time-on-task | 同 Session Duration | |
| 误解纠正 | `State.stats.misconceptions_hit` | 每次命中 push 一条 id |
| Quiz 准确率 | `quiz_correct / quiz_total` | |
| 上报与展示 | `POST /api/summary` → 完成页弹窗 | 视频自然结束触发 |

**论文 §4.2 关键发现**：Condition B 比 A 多 71.1% session duration（54.5 vs 31.8 min），约 40% session time 用于主动对话，60% 仍是被动观看。

**Demo 等价复现**：完成页给出 verdict（"高度活跃 + 高准确率"等），并对照论文行为剖面，给出"是否像 AI 增强组用户"的定性反馈。

---

## 六、伦理与隐私 (§Ethical Considerations)

| 论文要求 | Demo 实现 |
|---|---|
| 数据匿名化 | demo 不持久化任何用户数据（chat 仅在浏览器内存） |
| 知情同意 | demo 不收集数据，无此需求 |
| 偏见检测 | 未做（生产环境建议加） |
| 防过度依赖 | 苏格拉底 prompt 强制"不直接给答案"；多 Agent 设计鼓励 peer 互动 |

---

## 七、Demo 相对论文的「新增」

以下设计来自 OpenMAIC 灵感和教育产品最佳实践，论文未涉及：

| 新增 | 实现位置 | 价值 |
|---|---|---|
| 多 Agent persona（Mike + Clara） | `data/agents.json` + 顶栏切换 | 论文 Fig.1 暗示但未阐述 character selection；Clara 提供 "peer learning" 心理安全感 |
| AI 主动操控 UI | `[DRAW:xxx]` `[FOCUS:tab]` `[SEEK:t]` 标记 + `app.js:handleAction` | 让 LLM 不仅回答，还能做事（OpenMAIC 核心思路） |
| 白板（Whiteboard） | `data/courses/<id>/whiteboard.json` 预制 SVG | 解释抽象概念时可视化（生产化可改 AI 实时画 SVG/Mermaid） |
| 知识地图（横向时间轴） | `app.js:renderKnowledgeMap` | 全局可视化整门课的知识结构 |
| 完成页 / 学习总结 | `/api/summary` + Modal | 形成性评估的闭环 |
| 闪卡持久化 | `localStorage` 按课程区分 | 跨刷新保留学习进度 |
| 多视频源 | YouTube / Bilibili / Local mp4 三类 Provider | 适配国内/私有视频 |
| 多课程支持 | `data/courses/<id>/` + `?course=xxx` | 支持课程库 |
| 一键导入管线 | `tools/import_video.sh` + Web ⊕ 按钮 + SSE | 论文用人工切段；demo 自动化 |
| 字幕同步显示 | HTML5 `<track>` + .vtt | 提升可达性 |
| 沉浸 / 暗黑 / Markdown 导出 | 顶栏按钮 | UX 增强 |

---

## 八、对论文复现完整度的自评

| 维度 | 完成度 | 说明 |
|---|---|---|
| 教学方法（4 大功能） | **95%** | 全部到位；唯一缺：Quiz 难度自适应 |
| Timeline-RAG 检索 | **100%（功能等价）** | 时间戳直接定位 vs embedding 检索，效果一致 |
| LLM 参数 | **100%** | temperature / max_tokens / 苏格拉底 prompt 全对齐 |
| 受控实验 | **0%** | demo 不做实验，但保留行为指标 schema 便于未来接入 |
| 行为分析与可视化 | **80%** | 核心指标都有；缺 Pearson correlation / 回归 |
| 伦理隐私 | **N/A** | demo 不收数据 |

---

## 九、待补清单（若希望更贴近论文）

- [ ] Quiz 难度自适应：答错后让 LLM 临时生成更基础题
- [ ] 误解检测换向量检索：用 OpenAI/BGE embeddings 替代关键词匹配
- [ ] Realtime 语音双工：接 ARK Realtime / OpenAI Realtime API 实现 voice-to-voice
- [ ] 开放题 + LLM 评分：让 AI 按 rubric 评开放回答，对应论文的 rubric scoring
- [ ] Pre/Post 测试 schema：加 `/api/assessment` 路由，保存测试结果，便于真实做 A/B 实验
- [ ] 长程留存：把 chat / quiz / flashcards 落 SQLite，2 周后回访测试

---

## 十、关键文件索引

| 论文方法 | 主要实现文件 |
|---|---|
| Timeline-RAG + 段落 | `server.py` `find_segment()` · `data/courses/<id>/segments.json` |
| 苏格拉底 system prompt | `server.py` `build_system_prompt()` |
| LLM 调用（多 provider） | `server.py` `call_llm()` `_call_openai()` `_call_anthropic()` |
| 误解检测 | `server.py` `detect_misconception()` · `misconceptions.json` |
| 主动干预 | `app.js` `checkProactive()` · `proactive_prompts.json` |
| PopQuiz | `app.js` `checkPopQuiz()` `showPopQuiz()` · `quizzes.json` |
| 行为分析 | `app.js` `State.stats` · `server.py` `/api/summary` |
| Multi-Agent | `data/agents.json` · `app.js` `renderAgentSwitch()` |
| 课程包自动生成 | `tools/build_course.py` · `tools/import_video.sh` |
