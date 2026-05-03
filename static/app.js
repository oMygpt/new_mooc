/* AI 增强视频学习平台 — 前端主逻辑（多课程 + 多视频源）
 * 论文方法骨架 + OpenMAIC 灵感
 */

const State = {
  meta: null,                 // video_meta.json
  segments: [],
  proactive: [],
  flashcards: [],
  agents: [],
  availableCourses: [],
  courseId: null,             // 当前 course
  currentSegmentId: null,
  currentAgent: "mike",
  triggeredProactive: new Set(),
  history: [],
  flashIdx: 0,
  flashFlipped: false,
  stats: {
    chat_count: 0,
    quiz_correct: 0,
    quiz_total: 0,
    seconds_active: 0,
    misconceptions_hit: [],
  },
  videoEnded: false,
  player: null,               // VideoProvider 实例（统一接口）
  popQuizFired: new Set(),    // 已触发过 popquiz 的 segment id
  popQuizActive: false,
};

/* ========== VideoProvider 抽象 ==========
 * 任意 provider 必须暴露：
 *   .ready (Promise<void>)
 *   .currentTime() → number
 *   .duration() → number
 *   .isPlaying() → bool
 *   .seekTo(sec) / .play() / .pause()
 *   .onEnded(cb)
 */

function createPlayer(meta, container) {
  switch (meta.provider) {
    case "youtube":
      return new YouTubeProvider(meta, container);
    case "bilibili":
      return new BilibiliProvider(meta, container);
    case "local":
      return new LocalProvider(meta, container);
    default:
      console.warn("Unknown provider, falling back to YouTube:", meta.provider);
      return new YouTubeProvider(meta, container);
  }
}

class YouTubeProvider {
  constructor(meta, container) {
    container.innerHTML = `<div id="yt-player"></div>`;
    this._duration = meta.duration_seconds || 0;
    this._endedCb = null;
    this.ready = new Promise((resolve) => {
      const setup = () => {
        this._yt = new YT.Player("yt-player", {
          videoId: meta.video_id,
          playerVars: { rel: 0, modestbranding: 1 },
          events: {
            onReady: () => {
              try { this._duration = this._yt.getDuration() || this._duration; } catch {}
              resolve();
            },
            onStateChange: (e) => {
              if (e.data === YT.PlayerState.ENDED && this._endedCb) this._endedCb();
            },
          },
        });
      };
      if (window.YT && window.YT.Player) setup();
      else window.onYouTubeIframeAPIReady = setup;
    });
  }
  currentTime() { try { return this._yt.getCurrentTime(); } catch { return 0; } }
  duration() { try { return this._yt.getDuration() || this._duration; } catch { return this._duration; } }
  isPlaying() { try { return this._yt.getPlayerState() === 1; } catch { return false; } }
  seekTo(s) { try { this._yt.seekTo(s, true); } catch {} }
  play() { try { this._yt.playVideo(); } catch {} }
  pause() { try { this._yt.pauseVideo(); } catch {} }
  onEnded(cb) { this._endedCb = cb; }
}

class LocalProvider {
  constructor(meta, container) {
    const src = meta.video_url || meta.video_id;
    const tracks = (meta.subtitles || []).map((s) =>
      `<track kind="subtitles" src="${s.src}" srclang="${s.lang || "en"}" label="${s.label || s.lang}" ${s.default ? "default" : ""}/>`
    ).join("");
    container.innerHTML = `<video id="local-player" controls preload="metadata" crossorigin="anonymous" style="width:100%;height:100%;background:#000"><source src="${src}"/>${tracks}</video>`;
    this._v = container.querySelector("video");
    // 默认开启第一条字幕
    this._v.addEventListener("loadedmetadata", () => {
      if (this._v.textTracks && this._v.textTracks.length) this._v.textTracks[0].mode = "showing";
    }, { once: true });
    this._endedCb = null;
    this.ready = new Promise((resolve) => {
      this._v.addEventListener("loadedmetadata", () => resolve(), { once: true });
      // 兜底：1s 超时也认为 ready
      setTimeout(resolve, 1500);
    });
    this._v.addEventListener("ended", () => this._endedCb && this._endedCb());
  }
  currentTime() { return this._v.currentTime || 0; }
  duration() { return this._v.duration || 0; }
  isPlaying() { return !this._v.paused; }
  seekTo(s) { this._v.currentTime = s; }
  play() { this._v.play().catch(() => {}); }
  pause() { this._v.pause(); }
  onEnded(cb) { this._endedCb = cb; }
}

/**
 * Bilibili: 由于 cross-origin iframe，无法直接读 currentTime。
 * 折中：用户驱动 — JS 通过修改 iframe.src 中的 t= 参数控制跳转，
 * 当前时间靠"用户最后跳转点 + 本地秒表"近似估计；播放完成靠时长触发。
 */
class BilibiliProvider {
  constructor(meta, container) {
    this._meta = meta;
    this._container = container;
    this._duration = meta.duration_seconds || 0;
    this._endedCb = null;
    this._anchorTime = 0;          // 最近一次 seek 的时间点
    this._anchorWallClock = Date.now();
    this._playing = true;          // B 站默认自动播放
    this._endedFired = false;
    this._render(0);
    this.ready = Promise.resolve();
  }
  _render(t) {
    const m = this._meta;
    const bvid = m.video_id;
    const params = new URLSearchParams({
      bvid: bvid, page: "1", high_quality: "1", autoplay: "1",
      t: String(Math.floor(t || 0)),
    });
    const src = `https://player.bilibili.com/player.html?${params.toString()}`;
    this._container.innerHTML = `<iframe src="${src}" allowfullscreen scrolling="no" frameborder="0" style="width:100%;height:100%;background:#000"></iframe>`;
  }
  currentTime() {
    if (!this._playing) return this._anchorTime;
    const dt = (Date.now() - this._anchorWallClock) / 1000;
    const t = this._anchorTime + dt;
    if (this._duration && t >= this._duration && !this._endedFired) {
      this._endedFired = true;
      if (this._endedCb) this._endedCb();
    }
    return t;
  }
  duration() { return this._duration; }
  isPlaying() { return this._playing; }
  seekTo(s) {
    this._anchorTime = Math.max(0, s);
    this._anchorWallClock = Date.now();
    this._endedFired = false;
    this._render(s);
  }
  play() { this._playing = true; this._anchorWallClock = Date.now(); }
  pause() {
    // B 站 iframe 无法外部暂停，仅停止本地秒表
    this._anchorTime = this.currentTime();
    this._playing = false;
  }
  onEnded(cb) { this._endedCb = cb; }
}

/* ========== 初始化 ========== */
async function init() {
  // 优先从 URL ?course=xxx 取，否则后端默认
  const params = new URLSearchParams(location.search);
  State.courseId = params.get("course");

  await loadCourse(State.courseId);
  setupHandlers();
  pollHealth();
}

async function loadCourse(courseId) {
  const url = courseId ? `/api/meta?course=${encodeURIComponent(courseId)}` : "/api/meta";
  const r = await fetch(url);
  const data = await r.json();
  State.courseId = data.course_id;
  State.meta = data.video;
  State.segments = data.segments;
  State.proactive = data.proactive;
  State.flashcards = data.flashcards;
  State.agents = data.agents;
  State.availableCourses = data.available_courses || [];
  State.triggeredProactive = new Set();
  State.history = [];
  State.videoEnded = false;
  State.currentSegmentId = null;

  document.getElementById("topic").textContent = `主题：${data.video.topic}（${data.video.title}）`;
  renderCourseSelect();
  renderAgentSwitch();
  renderTimestamps();
  renderKnowledgeMap();
  renderTutorPanel(State.segments[0]);
  renderFlash();

  // 重建播放器
  const wrapper = document.getElementById("video-wrapper");
  State.player = createPlayer(State.meta, wrapper);
  await State.player.ready;
  State.player.onEnded(onVideoEnded);
  document.getElementById("total-time").textContent = fmt(State.player.duration());

  if (!State._tickStarted) {
    setInterval(tick, 1000);
    State._tickStarted = true;
  }
}

function renderCourseSelect() {
  const sel = document.getElementById("course-select");
  sel.innerHTML = "";
  State.availableCourses.forEach((c) => {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = `${c.title}`;
    if (c.id === State.courseId) opt.selected = true;
    sel.appendChild(opt);
  });
}

/* ========== 时间轴循环 ========== */
function tick() {
  if (!State.player) return;
  if (State.popQuizActive) return;     // 弹窗期间冻结
  const t = State.player.currentTime();
  document.getElementById("cur-time").textContent = fmt(t);
  if (State.player.isPlaying()) State.stats.seconds_active += 1;
  updateCurrentSegment(t);
  checkProactive(t);
  checkPopQuiz(t);
}

function updateCurrentSegment(t) {
  const seg = State.segments.find((s) => t >= s.start && t < s.end) ||
              State.segments[State.segments.length - 1];
  if (seg.id !== State.currentSegmentId) {
    State.currentSegmentId = seg.id;
    document.getElementById("seg-title").textContent = seg.title;
    document.getElementById("seg-id").textContent = `#${seg.id}`;
    renderTutorPanel(seg);
    highlightTimestamp(seg.id);
    highlightKMap(seg.id);
    notifyChatSegmentChange(seg);
  }
}

function checkProactive(t) {
  for (const p of State.proactive) {
    if (!State.triggeredProactive.has(p.timestamp) && t >= p.timestamp && t < p.timestamp + 3) {
      State.triggeredProactive.add(p.timestamp);
      showProactive(p);
    }
  }
}

async function checkPopQuiz(t) {
  // 段落最后 6s 自动弹 PopQuiz（每段最多一次）
  const seg = State.segments.find((s) => t >= s.end - 6 && t < s.end - 2);
  if (!seg || State.popQuizFired.has(seg.id)) return;
  State.popQuizFired.add(seg.id);
  await showPopQuiz(seg);
}

async function showPopQuiz(seg) {
  const r = await fetch(`/api/quiz?segment_id=${seg.id}&course=${encodeURIComponent(State.courseId)}`);
  const items = await r.json();
  if (!items.length) return;

  State.popQuizActive = true;
  if (State.player) State.player.pause();
  const overlay = document.getElementById("popquiz");
  overlay.classList.remove("hidden");
  document.getElementById("popquiz-seg").textContent = `《${seg.title}》小测 · 完成后继续`;

  const body = document.getElementById("popquiz-body");
  const cont = document.getElementById("popquiz-continue");
  body.innerHTML = "";
  cont.disabled = true;
  let answered = 0;
  const need = items.length;

  items.forEach((q, i) => {
    const div = document.createElement("div");
    div.className = "quiz-item";
    div.innerHTML = `<div class="q">Q${i + 1}. ${q.question}</div>`;
    q.options.forEach((opt, oi) => {
      const b = document.createElement("button");
      b.className = "opt";
      b.textContent = `${String.fromCharCode(65 + oi)}. ${opt}`;
      b.onclick = () => {
        if (div.dataset.done) return;
        div.dataset.done = "1";
        State.stats.quiz_total += 1;
        if (oi === q.answer) {
          b.classList.add("correct");
          State.stats.quiz_correct += 1;
        } else {
          b.classList.add("wrong");
          div.querySelectorAll(".opt")[q.answer].classList.add("correct");
        }
        const fb = document.createElement("div");
        fb.className = "feedback";
        fb.textContent = q.explanation;
        div.appendChild(fb);
        answered += 1;
        if (answered === need) cont.disabled = false;
      };
      div.appendChild(b);
    });
    body.appendChild(div);
  });

  cont.onclick = () => closePopQuiz(/*resume*/true);
  document.getElementById("popquiz-skip").onclick = () => closePopQuiz(true);
}

function closePopQuiz(resume) {
  document.getElementById("popquiz").classList.add("hidden");
  State.popQuizActive = false;
  if (resume && State.player) State.player.play();
}

function showProactive(p) {
  if (State.player) State.player.pause();
  document.getElementById("proactive").classList.remove("hidden");
  document.getElementById("proactive-title").textContent = p.title;
  document.getElementById("proactive-msg").textContent = p.message;
  document.getElementById("proactive-answer").onclick = () => {
    document.getElementById("proactive").classList.add("hidden");
    switchTab("chat");
    addMsg("system", `[主动干预 · ${p.title}] ${p.message}`);
    document.getElementById("chat-input").focus();
  };
  document.getElementById("proactive-skip").onclick = () => {
    document.getElementById("proactive").classList.add("hidden");
    if (State.player) State.player.play();
  };
  document.getElementById("proactive-close").onclick = () => {
    document.getElementById("proactive").classList.add("hidden");
  };
}

/* ========== Agent 切换 ========== */
function renderAgentSwitch() {
  const box = document.getElementById("agent-switch");
  box.innerHTML = "";
  State.agents.forEach((a) => {
    const btn = document.createElement("button");
    btn.className = "agent-chip" + (a.id === State.currentAgent ? " active" : "");
    btn.title = a.tagline;
    btn.innerHTML = `<span class="a-emoji">${a.avatar}</span><span>${a.name}</span>`;
    btn.onclick = () => {
      State.currentAgent = a.id;
      document.querySelectorAll(".agent-chip").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      addMsg("system", `已切换到 ${a.name}：${a.tagline}`);
    };
    box.appendChild(btn);
  });
}

/* ========== Tutor / Timestamps / Flashcards ========== */
function renderTutorPanel(seg) {
  document.getElementById("tutor-seg-title").textContent = seg.title;
  document.getElementById("tutor-seg-summary").textContent = seg.summary;
  const chips = document.getElementById("tutor-concepts");
  chips.innerHTML = "";
  seg.key_concepts.forEach((c) => {
    const el = document.createElement("span");
    el.className = "chip";
    el.textContent = c;
    chips.appendChild(el);
  });
  const objList = document.getElementById("tutor-objectives");
  objList.innerHTML = "";
  (seg.learning_objectives || []).forEach((o) => {
    const li = document.createElement("li");
    li.textContent = o;
    objList.appendChild(li);
  });
  const promptList = document.getElementById("tutor-prompts");
  promptList.innerHTML = "";
  State.proactive
    .filter((p) => p.segment_id === seg.id)
    .forEach((p) => {
      const li = document.createElement("li");
      li.innerHTML = `<span class="ts">@${fmt(p.timestamp)}</span>${p.title}`;
      promptList.appendChild(li);
    });
}

function renderKnowledgeMap() {
  const track = document.getElementById("kmap-track");
  if (!track) return;
  track.innerHTML = "";
  const total = State.segments[State.segments.length - 1].end - State.segments[0].start;
  State.segments.forEach((s) => {
    const flexBasis = ((s.end - s.start) / total) * 100;
    const div = document.createElement("div");
    div.className = "kmap-seg";
    div.dataset.id = s.id;
    div.style.flex = `${flexBasis} 1 0`;
    div.title = `${s.title} (${fmt(s.start)}–${fmt(s.end)})\n点击跳转`;
    div.innerHTML = `
      <div class="kmap-seg-id">#${s.id} · ${fmt(s.start)}</div>
      <div class="kmap-seg-title">${s.title}</div>
      <div class="kmap-seg-concepts">${
        s.key_concepts.map((c) => `<span class="kmap-concept">${c}</span>`).join("")
      }</div>`;
    div.onclick = (e) => {
      // 概念 chip 单独处理（也跳转，但不冒泡到 seg）
      if (e.target.classList.contains("kmap-concept")) e.stopPropagation();
      if (State.player) {
        State.player.seekTo(s.start);
        State.player.play();
      }
    };
    track.appendChild(div);
  });
}

function highlightKMap(id) {
  document.querySelectorAll(".kmap-seg").forEach((el) => {
    el.classList.toggle("active", String(el.dataset.id) === String(id));
  });
}

function renderTimestamps() {
  const ul = document.getElementById("ts-list");
  ul.innerHTML = "";
  State.segments.forEach((s) => {
    const li = document.createElement("li");
    li.dataset.id = s.id;
    li.innerHTML = `<span><strong>${s.title}</strong></span><span class="ts-time">${fmt(s.start)} – ${fmt(s.end)}</span>`;
    li.onclick = () => {
      if (State.player) {
        State.player.seekTo(s.start);
        State.player.play();
      }
    };
    ul.appendChild(li);
  });
}

function notifyChatSegmentChange(seg) {
  // 首次（State.currentSegmentId 刚被设上）不要插，避免一进来就来一条提示
  if (!State._chatSegInited) { State._chatSegInited = true; return; }
  addMsg("system", `📍 进入《${seg.title}》（${fmt(seg.start)}–${fmt(seg.end)}） · 关键概念：${seg.key_concepts.slice(0, 4).join("、")}`);
}

function highlightTimestamp(id) {
  document.querySelectorAll("#ts-list li").forEach((li) => {
    li.classList.toggle("active", String(li.dataset.id) === String(id));
  });
}

/* ========== Chat ========== */
function addMsg(role, text, opts = {}) {
  const log = document.getElementById("chat-log");
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  if (opts.peer) div.classList.add("peer");
  if (opts.misconception) div.classList.add("misconception");
  div.textContent = text;
  if (opts.meta) {
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = opts.meta;
    div.appendChild(meta);
  }
  if (opts.actions && opts.actions.length) {
    const a = document.createElement("div");
    a.className = "msg-actions";
    a.textContent = "▸ " + opts.actions.map((x) => `${x.type}: ${x.target}`).join("  ");
    div.appendChild(a);
  }
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

async function sendChat() {
  const input = document.getElementById("chat-input");
  const msg = input.value.trim();
  if (!msg) return;
  input.value = "";
  addMsg("user", msg);
  State.history.push({ role: "user", content: msg });
  State.stats.chat_count += 1;

  const sendBtn = document.getElementById("chat-send");
  sendBtn.disabled = true;
  sendBtn.textContent = "...";
  try {
    const r = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: msg,
        current_time: State.player?.currentTime() || 0,
        history: State.history.slice(-8),
        agent: State.currentAgent,
        course: State.courseId,
      }),
    });
    const data = await r.json();
    State.history.push({ role: "assistant", content: data.reply });

    if (data.misconception_detected) {
      State.stats.misconceptions_hit.push(data.misconception_detected);
    }

    const agent = State.agents.find((a) => a.id === data.agent) || State.agents[0];
    addMsg("assistant", data.reply, {
      meta: `${agent.avatar} ${agent.name} · 锁定到《${data.segment.title}》${data.misconception_detected ? " · ⚠ 检测到误解" : ""}`,
      peer: agent.role === "peer",
      misconception: !!data.misconception_detected,
      actions: data.actions || [],
    });

    (data.actions || []).forEach(handleAction);
  } catch (e) {
    addMsg("system", `请求失败: ${e}`);
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = "发送";
  }
}

/* ========== AI 主动操控 UI ========== */
function handleAction(action) {
  if (action.type === "draw") drawWhiteboard(action.target);
  else if (action.type === "focus") {
    switchTab(action.target);
    flashTab(action.target);
  } else if (action.type === "seek") {
    const sec = parseFloat(action.target);
    if (State.player && !isNaN(sec)) {
      State.player.seekTo(sec);
      State.player.play();
    }
  }
}

async function drawWhiteboard(key) {
  const r = await fetch(`/api/whiteboard/${encodeURIComponent(key)}?course=${encodeURIComponent(State.courseId)}`);
  if (!r.ok) return;
  const item = await r.json();
  document.getElementById("whiteboard").classList.remove("collapsed");
  document.getElementById("wb-title").textContent = item.title;
  document.getElementById("wb-sub").textContent = item.description;
  document.getElementById("wb-stage").innerHTML = item.svg;
}

function flashTab(name) {
  const tab = document.querySelector(`.tab[data-tab="${name}"]`);
  if (tab) {
    tab.classList.add("flash-attention");
    setTimeout(() => tab.classList.remove("flash-attention"), 3500);
  }
}

function switchTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${name}`));
}

/* ========== Quiz ========== */
async function loadQuiz() {
  const sid = State.currentSegmentId;
  if (!sid) return;
  const r = await fetch(`/api/quiz?segment_id=${sid}&course=${encodeURIComponent(State.courseId)}`);
  const items = await r.json();
  const list = document.getElementById("quiz-list");
  list.innerHTML = "";
  if (!items.length) {
    list.innerHTML = "<p class='muted'>当前章节暂无题目，请先切换章节。</p>";
    return;
  }
  items.forEach((q, i) => {
    const div = document.createElement("div");
    div.className = "quiz-item";
    div.innerHTML = `<div class="q">Q${i + 1}. ${q.question}</div>`;
    q.options.forEach((opt, oi) => {
      const b = document.createElement("button");
      b.className = "opt";
      b.textContent = `${String.fromCharCode(65 + oi)}. ${opt}`;
      b.onclick = () => {
        if (div.dataset.done) return;
        div.dataset.done = "1";
        State.stats.quiz_total += 1;
        if (oi === q.answer) {
          b.classList.add("correct");
          State.stats.quiz_correct += 1;
        } else {
          b.classList.add("wrong");
          div.querySelectorAll(".opt")[q.answer].classList.add("correct");
        }
        const fb = document.createElement("div");
        fb.className = "feedback";
        fb.textContent = q.explanation;
        div.appendChild(fb);
      };
      div.appendChild(b);
    });
    list.appendChild(div);
  });
}

/* ========== Flashcards (含 localStorage 持久化) ========== */
function flashStorageKey() { return `flash:${State.courseId}`; }

function loadFlashStatus() {
  try { return JSON.parse(localStorage.getItem(flashStorageKey()) || "{}"); }
  catch { return {}; }
}
function saveFlashStatus(map) {
  try { localStorage.setItem(flashStorageKey(), JSON.stringify(map)); }
  catch {}
}
function getFlashStatus(idx) { return loadFlashStatus()[idx] || ""; }
function setFlashStatus(idx, status) {
  const map = loadFlashStatus();
  if (status) map[idx] = status; else delete map[idx];
  saveFlashStatus(map);
}

function renderFlash() {
  const card = State.flashcards[State.flashIdx];
  if (!card) return;
  document.getElementById("flash-front").textContent = card.front;
  document.getElementById("flash-back").textContent = card.back;
  document.getElementById("flash-meta").textContent = `${State.flashIdx + 1} / ${State.flashcards.length} · 章节 #${card.segment_id}`;
  flipFlash(false);
  // 状态显示
  const status = getFlashStatus(State.flashIdx);
  const tag = document.getElementById("flash-status");
  tag.className = "flash-status" + (status ? " " + status : "");
  tag.textContent = status === "known" ? "已掌握" : status === "review" ? "待复习" : "";
  // 总体统计
  const map = loadFlashStatus();
  const known = Object.values(map).filter((v) => v === "known").length;
  const review = Object.values(map).filter((v) => v === "review").length;
  document.getElementById("flash-stats").textContent =
    `进度：✓ 已掌握 ${known} · ↻ 待复习 ${review} · 共 ${State.flashcards.length}`;
}

function flipFlash(force) {
  State.flashFlipped = force === undefined ? !State.flashFlipped : force;
  document.getElementById("flash-front").classList.toggle("hidden", State.flashFlipped);
  document.getElementById("flash-back").classList.toggle("hidden", !State.flashFlipped);
}

/* ========== 完成页 + 总结 ========== */
async function onVideoEnded() {
  if (State.videoEnded) return;
  State.videoEnded = true;
  showSummary();
}

async function showSummary() {
  document.getElementById("summary-modal").classList.remove("hidden");
  const body = document.getElementById("summary-body");
  body.innerHTML = `<p class="muted">分析中…</p>`;
  try {
    const r = await fetch("/api/summary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stats: State.stats, course: State.courseId }),
    });
    const data = await r.json();
    body.innerHTML = `
      <div class="verdict">${data.verdict}</div>
      <div class="summary-stat"><span>有效学习时长</span><strong>${data.minutes_active} 分钟</strong></div>
      <div class="summary-stat"><span>与 AI 对话</span><strong>${data.chat_count} 轮</strong></div>
      <div class="summary-stat"><span>测验准确率</span><strong>${data.quiz_accuracy}%</strong></div>
      <div class="summary-stat"><span>纠正过的误解</span><span>${data.misconceptions_corrected.length ? data.misconceptions_corrected.join("；") : "—"}</span></div>
      <div class="next-steps">
        <h4>建议的下一步</h4>
        <ul>${data.next_steps.map((s) => `<li>${s}</li>`).join("")}</ul>
      </div>`;
  } catch (e) {
    body.innerHTML = `<p>生成总结失败: ${e}</p>`;
  }
}

/* ========== 导出 Markdown ========== */
function exportMarkdown() {
  const lines = [
    `# 学习笔记 · ${State.meta.title}`,
    `> 课程：${State.courseId} · 生成时间：${new Date().toLocaleString()}`,
    "",
    `## 学习行为`,
    `- 有效学习时长：${Math.floor(State.stats.seconds_active / 60)} 分钟`,
    `- 对话轮数：${State.stats.chat_count}`,
    `- 测验：${State.stats.quiz_correct}/${State.stats.quiz_total}`,
    "",
    `## 章节概要`,
    ...State.segments.map((s) => `### ${s.title}（${fmt(s.start)} – ${fmt(s.end)}）\n${s.summary}\n\n关键概念：${s.key_concepts.join("、")}\n`),
    `## AI 对话记录`,
    ...State.history.map((h) => `**${h.role === "user" ? "我" : "AI"}**：${h.content}\n`),
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `notes-${State.courseId}-${Date.now()}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

/* ========== 一键导入流程 ========== */
async function runImport() {
  const url = document.getElementById("imp-url").value.trim();
  const courseId = document.getElementById("imp-course-id").value.trim();
  const topic = document.getElementById("imp-topic").value.trim();
  const title = document.getElementById("imp-title").value.trim();
  if (!url || !courseId || !topic) {
    alert("请填写 URL、课程 ID 和主题");
    return;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(courseId)) {
    alert("课程 ID 仅允许小写字母、数字和短横线");
    return;
  }

  const logEl = document.getElementById("imp-log");
  logEl.classList.remove("hidden");
  logEl.textContent = "";
  const runBtn = document.getElementById("imp-run");
  runBtn.disabled = true;
  runBtn.textContent = "运行中…";

  try {
    const r = await fetch("/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, course_id: courseId, topic, title }),
    });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n\n");
      buf = lines.pop();
      for (const block of lines) {
        const m = block.match(/^data:\s*(.+)$/m);
        if (!m) continue;
        const ev = JSON.parse(m[1]);
        if (ev.log !== undefined) {
          logEl.textContent += ev.log + "\n";
          logEl.scrollTop = logEl.scrollHeight;
        }
        if (ev.done) {
          if (ev.ok) {
            logEl.textContent += `\n✓ 完成。3 秒后自动跳转到新课程…`;
            setTimeout(async () => {
              document.getElementById("import-modal").classList.add("hidden");
              history.replaceState(null, "", `?course=${encodeURIComponent(ev.course_id)}`);
              await loadCourse(ev.course_id);
            }, 3000);
          } else {
            logEl.textContent += `\n✗ 失败：${ev.error || "见上方日志"}`;
          }
        }
      }
    }
  } catch (e) {
    logEl.textContent += `\n✗ 请求失败：${e}`;
  } finally {
    runBtn.disabled = false;
    runBtn.textContent = "开始导入";
  }
}

/* ========== 工具 ========== */
function fmt(s) {
  s = Math.max(0, Math.floor(s || 0));
  const m = Math.floor(s / 60), ss = s % 60;
  return `${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

async function pollHealth() {
  try {
    const r = await fetch("/api/health");
    const data = await r.json();
    const ok = data.ready;
    document.getElementById("status").classList.toggle("offline", !ok);
    const label = data.provider === "mock"
      ? "Mock 模式（未配置 LLM）"
      : `${data.provider} · ${data.model}`;
    document.getElementById("status-text").textContent = label;
  } catch {
    document.getElementById("status-text").textContent = "后端离线";
  }
}

/* ========== 事件 ========== */
function setupHandlers() {
  // course 切换
  document.getElementById("course-select").onchange = async (e) => {
    const cid = e.target.value;
    history.replaceState(null, "", `?course=${encodeURIComponent(cid)}`);
    await loadCourse(cid);
  };

  // tab
  document.querySelectorAll(".tab").forEach((t) => {
    t.onclick = () => switchTab(t.dataset.tab);
  });

  // chat
  const ta = document.getElementById("chat-input");
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChat();
    }
  });
  document.getElementById("chat-send").onclick = sendChat;

  // mic
  const micBtn = document.getElementById("btn-mic");
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const rec = new SR();
    rec.lang = "zh-CN";
    rec.continuous = false;
    rec.interimResults = false;
    let listening = false;
    micBtn.onclick = () => {
      if (listening) { rec.stop(); return; }
      try { rec.start(); listening = true; micBtn.classList.add("active"); } catch {}
    };
    rec.onresult = (e) => {
      ta.value = (ta.value ? ta.value + " " : "") + e.results[0][0].transcript;
    };
    rec.onend = () => {
      listening = false;
      micBtn.classList.remove("active");
    };
  } else {
    micBtn.title = "当前浏览器不支持语音识别";
    micBtn.disabled = true;
  }

  // 主题
  document.getElementById("btn-theme").onclick = () => {
    const dark = document.body.classList.toggle("theme-dark");
    document.body.classList.toggle("theme-light", !dark);
    document.getElementById("btn-theme").textContent = dark ? "☀" : "🌙";
  };

  // 沉浸
  document.getElementById("btn-immersive").onclick = () => {
    document.body.classList.toggle("immersive");
  };

  // 导出
  document.getElementById("btn-export").onclick = exportMarkdown;

  // 白板关闭
  document.getElementById("wb-close").onclick = () => {
    document.getElementById("whiteboard").classList.add("collapsed");
  };

  // 知识地图折叠
  document.getElementById("kmap-toggle").onclick = () => {
    document.querySelector(".kmap-wrap").classList.toggle("collapsed");
  };

  // quiz
  document.getElementById("quiz-load").onclick = loadQuiz;

  // flash
  document.getElementById("flash-stage").onclick = () => flipFlash();
  document.getElementById("flash-flip").onclick = () => flipFlash();
  document.getElementById("flash-prev").onclick = () => {
    State.flashIdx = (State.flashIdx - 1 + State.flashcards.length) % State.flashcards.length;
    renderFlash();
  };
  document.getElementById("flash-next").onclick = () => {
    State.flashIdx = (State.flashIdx + 1) % State.flashcards.length;
    renderFlash();
  };
  document.getElementById("flash-known").onclick = () => {
    const cur = getFlashStatus(State.flashIdx);
    setFlashStatus(State.flashIdx, cur === "known" ? "" : "known");
    renderFlash();
  };
  document.getElementById("flash-review").onclick = () => {
    const cur = getFlashStatus(State.flashIdx);
    setFlashStatus(State.flashIdx, cur === "review" ? "" : "review");
    renderFlash();
  };

  // 一键导入弹窗
  const impModal = document.getElementById("import-modal");
  document.getElementById("btn-import").onclick = () => {
    impModal.classList.remove("hidden");
    document.getElementById("imp-url").focus();
  };
  document.getElementById("import-close").onclick = () => impModal.classList.add("hidden");
  document.getElementById("imp-cancel").onclick = () => impModal.classList.add("hidden");
  document.getElementById("imp-run").onclick = runImport;

  // summary
  document.getElementById("summary-close").onclick = () => {
    document.getElementById("summary-modal").classList.add("hidden");
  };
  document.getElementById("summary-export").onclick = exportMarkdown;
  document.getElementById("summary-restart").onclick = () => {
    if (State.player) State.player.seekTo(0);
    document.getElementById("summary-modal").classList.add("hidden");
    State.videoEnded = false;
    State.triggeredProactive = new Set();
  };
}

init();
