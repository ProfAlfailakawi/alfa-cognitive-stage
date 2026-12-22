// ALFA Cognitive Stage — presenter and audience views.
// The lecturer's window controls the deck. The audience window shows only the slide.
// Both windows talk over BroadcastChannel (same browser, same origin).

import { renderInfographic } from "./infographic.js";
import { createDirectorBrain } from "./director-brain.js";
import { createLatencyMeter } from "./latency-meter.js";
import { createSpeechDirector } from "./speech-director.js";
import { rememberScene, recallScene, countSavedScenes, clearSceneMemory } from "./scene-memory.js";
import { fingerprint, rememberRejectedProposal, wasProposalRejected, countRejectedProposals, clearRejectedProposals } from "./director-preferences.js";
import { mountImportPanel } from "./import-ui.js";
import { summarizeLecture } from "./lecture-readiness.js";
import { testLectureMedia, probeMedia } from "./media-preflight.js";
import { buildSteps, clampStep, imageFor, lastStep, nextPosition, prevPosition, autoDelay, fadeMs } from "./build-steps.js";
import { recordDecision, tasteFor, summarizeTaste, clearTaste } from "./director-taste.js";
import { createReturnStack } from "./return-stack.js";
import { desktopRecognition } from "./desktop-speech.js";
import { mountLivingIntelligence, renderCognitiveProjection, validCognitivePacket } from "./living-intelligence-ui.js";
import { createSessionLog } from "./session-log.js";
import { mountLibraryPanel } from "./library-ui.js";
import { clockState, PLANNED_CHOICES } from "./lecture-clock.js";
import { runRehearsal } from "./rehearsal.js";
import { mountInsight } from "./insight-ui.js";
import { mountFieldTools } from "./field-ui.js";
import { interpretPoll } from "./voice-nav.js";
import { interpretNaturalNav, interpretStageReturn } from "./voice-intent.js";
import { THEMES } from "./scene-theme.js";
import { styleScene } from "./scene-stylist.js";
import { markTransition } from "./world-transitions.js";
import { snapshotPollScreen, animatePollScreen } from "./vote-race.js";
import { createFieldRecorder } from "./field-recorder.js";
import { loadTuning } from "./director-tuning-store.js";
import { createSlideMatcher, createRemoteEmbedder } from "./slide-matcher.js";
import { createResume } from "./resume-state.js";
import { createNumberWitness } from "./number-witness.js";
import { sameLecture, validMediaTime, validVideoPacket, validSnapshot, needsMediaSeek } from "./video-sync.js";
import { createEnginePublisher, connectViewer, engineStatus, engineControl } from "./show-client.js";

const app = document.getElementById("app");
const channel = new BroadcastChannel("alfa-cognitive-stage");
const params = new URLSearchParams(location.search);
const role = location.hash === "#audience" ? "audience" : location.hash === "#notes" ? "notes" : "presenter";
// Lets the stylesheet give the loading/error screens of each window its own backdrop (the projector never flashes white).
document.documentElement.dataset.role = role;
// ?relay=1: this window follows the Presentation Engine in the local server (the Mac app's projector and notes
// windows, or any viewer in another browser) instead of the same-browser BroadcastChannel.
const RELAY = params.has("relay");
const DESKTOP = typeof window.alfaDesktop === "object" && window.alfaDesktop !== null;
const publisher = role === "presenter" ? createEnginePublisher() : null;
// Typing tools (manual scene form, typed test sentence, token box) exist only for developers/tests: ?dev=1. The lecturer works by voice.
const DEV = new URLSearchParams(location.search).has("dev");
// The lecturer sees a calm PowerPoint-style console. Everything else still runs but stays out of sight; ?tools=1 (or ?dev=1) shows it.
const TOOLS = DEV || new URLSearchParams(location.search).has("tools");
const audienceRequestId = role === "audience"
  ? Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("")
  : null;

const state = { index: 1, step: 0, main: 1, count: 0, notes: [], slides: [], bundle: "", aspect: 16 / 9, manifest: null, blackout: false };
let videoEl = null;
let videoEls = [];
let insight = null;
let recorder = null, resumeStore = null;
const numberWitness = createNumberWitness();
const pollScreen = { visible: false, url: "", active: null };
let clockStart = Date.now();
let slideGeneration = 0;
let autoStepTimer = null;
let currentOverlay = null; // spec of the scene now on screen, for return snapshots
const returnStack = createReturnStack();
// The return button names the slide it goes back to.
function labelHome() {
  const button = document.getElementById("home");
  if (!button) return;
  const number = returnStack.peek()?.index;
  button.textContent = number ? `↩ ارجع للشريحة ${number} (E)` : "↩ ارجع للشريحة الأصلية (E)";
}
for (const name of ["enter", "back", "home", "clear"]) {
  const run = returnStack[name];
  returnStack[name] = (...args) => { const out = run.apply(returnStack, args); queueMicrotask(labelHome); return out; };
}
let cognitive = null;
let cognitiveProjection = null;
const brain = createDirectorBrain({ tuning: loadTuning() });
const meter = createLatencyMeter();
let lastVoiceHealth = null;
let sessionLog = { slide() {}, scene() {}, declined() {}, video() {}, digression() {}, current: () => null, clear() {}, end() {} };
const neighboringSlides = new Map();
const directorRuntime = {
  speech: null, pending: null, lastKey: "", lastAt: 0,
  activeOverlay: false, questionDraft: null,
  mediaCheckAbort: null,
};

// Read-only counters for the stability tests (no behaviour depends on them).
globalThis.__alfaStats = () => ({
  videos: document.querySelectorAll("video").length, trackedVideos: videoEls.length,
  prefetched: neighboringSlides.size, overlays: document.querySelectorAll(".info-layer").length,
  fades: document.querySelectorAll(".step-fade").length, nodes: document.getElementsByTagName("*").length,
  heap: performance.memory?.usedJSHeapSize ?? null, stack: returnStack.depth(),
});
function send(message) {
  const packet = { ...message, bundle: state.bundle };
  channel.postMessage(packet);
  publisher?.publish(packet); // the engine keeps the projector's truth; it drops anything private
}
/** Everything the projector shows right now, as one packet (used at start-up and after a lecture switch). */
function stageRestorePacket() {
  return { type: "restore", bundle: state.bundle, index: state.index, step: state.step, main: state.main,
    infographic: currentOverlay, poll: pollScreen.visible ? pollScreen : null, cognitive: cognitiveProjection,
    videos: currentVideoSnapshot(), blackout: state.blackout };
}

function currentVideoSnapshot() {
  return videoEls.map((el) => ({ time: validMediaTime(el.currentTime) ? el.currentTime : 0,
    playing: !el.paused && !el.ended }));
}
function broadcastSnapshot(requestId) {
  if (typeof requestId !== "string" || !/^[a-f0-9]{16}$/.test(requestId)) return;
  send({ type: "snapshot", requestId, index: state.index, step: state.step, main: state.main,
    videos: currentVideoSnapshot(), cognitive: cognitiveProjection, blackout: state.blackout });
}
function adjustAudienceMediaTime(el, time, force = false) {
  if (!el || !validMediaTime(time)) return;
  const apply = () => {
    if (!videoEls.includes(el)) return; // Ignore a previous slide that finished loading late.
    if (force || needsMediaSeek(el.currentTime, time)) {
      try { el.currentTime = time; } catch {} // A source may be unsupported in this browser.
    }
  };
  if (el.readyState < 1) el.addEventListener("loadedmetadata", apply, { once: true });
  else apply();
}
function playAudienceMedia(el) {
  const attempt = el.play();
  attempt?.catch?.(() => send({ type: "audience-media-issue", index: state.index,
    issue: "تعذر التشغيل التلقائي للفيديو على شاشة الطلبة؛ اختبر إذن التشغيل والصوت." }));
}

function setAspect(aspect) {
  document.documentElement.style.setProperty("--aspect", String(aspect));
}

function stageHtml() {
  return `<div class="stage" id="stage">
    <img class="slide" id="slide-img" alt="" />
  </div>`;
}

function placeVideo(slide) {
  for (const old of videoEls) { old.pause(); old.remove(); }
  videoEls = [];
  videoEl = null;
  const stage = document.getElementById("stage");
  if (!stage) return;
  const clips = Array.isArray(slide.videos) ? slide.videos : [];
  clips.forEach((clip, i) => {
    const el = document.createElement("video");
    el.className = "clip";
    el.preload = "metadata";
    el.playsInline = true;
    el.controls = role === "presenter";
    for (const [type, src] of [["video/mp4", clip.src], ["video/webm", clip.webm]]) {
      if (!src) continue;
      const source = document.createElement("source");
      source.src = "/bundles/" + state.bundle + "/" + src;
      source.type = type;
      el.appendChild(source);
    }
    el.style.left = (clip.x * 100) + "%";
    el.style.top = (clip.y * 100) + "%";
    el.style.width = (clip.w * 100) + "%";
    el.style.height = (clip.h * 100) + "%";
    el.style.objectFit = "contain";
    stage.appendChild(el);
    // Dynamically attached <source> children are not always fetched until load() is called.
    // Trigger metadata loading explicitly so the lecturer can play/seek immediately.
    el.load();
    videoEls.push(el);
    if (role === "presenter") {
      let lastProgressAt = 0;
      const relay = (action) => {
        if (videoEls[i] !== el) return; // Prevent delayed events from a replaced slide.
        send({ type: "video", action, index: state.index, clip: i,
          time: validMediaTime(el.currentTime) ? el.currentTime : 0 });
      };
      el.addEventListener("play", () => {
        if (videoEls[i] !== el) return;
        sessionLog.video({ slide: state.index, clip: i, action: "play", at: el.currentTime });
        for (const other of videoEls) if (other !== el && !other.paused) other.pause();
        directorRuntime.speech?.setMediaPlaying(true);
        if (cognitiveProjection) { cognitiveProjection = null; renderCognitiveProjection(stage, null);
          send({ type: "cognitive", data: null, index: state.index, step: state.step }); }
        relay("play");
      });
      el.addEventListener("pause", () => {
        if (videoEls[i] !== el) return;
        sessionLog.video({ slide: state.index, clip: i, action: "pause", at: el.currentTime });
        if (videoEls.every((item) => item.paused)) directorRuntime.speech?.setMediaPlaying(false);
        relay("pause");
      });
      el.addEventListener("seeked", () => relay("seek"));
      el.addEventListener("ended", () => relay("ended"));
      el.addEventListener("timeupdate", () => {
        if (videoEls[i] !== el || el.paused || Date.now() - lastProgressAt < 1500) return;
        lastProgressAt = Date.now();
        relay("progress");
      });
    }
  });
  videoEl = videoEls[0] || null;
}

function prefetchNeighbors(index) {
  // Quietly warm the browser cache for next/previous slides, with small memory cap.
  const wanted = [index - 1, index + 1, index + 2].filter((n) => n >= 1 && n <= state.count);
  for (const target of wanted) {
    if (neighboringSlides.has(target)) continue;
    const slide = state.slides[target - 1];
    if (!slide?.image) continue;
    const preview = new Image();
    preview.decoding = "async";
    preview.src = "/bundles/" + state.bundle + "/" + slide.image;
    neighboringSlides.set(target, preview);
  }
  const here = state.slides[index - 1];
  const steps = buildSteps(here);
  if (steps) {
    for (let k = state.step + 1; k <= Math.min(state.step + 2, steps.length - 1); k++) {
      const key = "s" + index + "-" + k;
      if (neighboringSlides.has(key)) continue;
      const preview = new Image();
      preview.decoding = "async";
      preview.src = slideImageUrl(here, k);
      neighboringSlides.set(key, preview);
    }
  }
  for (const known of [...neighboringSlides.keys()]) {
    if (typeof known === "string") {
      if (!steps || !known.startsWith("s" + index + "-")) neighboringSlides.delete(known);
      continue;
    }
    if (!wanted.includes(known)) neighboringSlides.delete(known);
  }
}
function slideImageUrl(slide, step) {
  return `/bundles/${state.bundle}/${imageFor(slide, step)}`;
}
// Calm single cross-fade between two build states of the SAME slide; never restarts the slide.
function swapStepImage(img, url, alt, generation, ms) {
  const incoming = new Image();
  incoming.decoding = "async";
  incoming.src = url;
  const commit = () => {
    if (generation !== slideGeneration) return;
    const layer = document.createElement("img");
    layer.className = "slide step-fade";
    layer.alt = alt;
    layer.src = url;
    layer.style.transition = `opacity ${ms}ms ease`;
    img.after(layer);
    requestAnimationFrame(() => requestAnimationFrame(() => { layer.style.opacity = "1"; }));
    setTimeout(() => {
      if (generation === slideGeneration) { img.src = url; img.alt = alt; }
      layer.remove();
    }, ms + 40);
  };
  incoming.decode ? incoming.decode().then(commit, commit) : (incoming.onload = commit);
}
function scheduleAutoStep() {
  clearTimeout(autoStepTimer);
  autoStepTimer = null;
  if (role !== "presenter") return;
  const slide = state.slides[state.index - 1];
  const delay = autoDelay(slide, state.step);
  if (delay === null) return;
  const generation = slideGeneration, index = state.index, step = state.step;
  autoStepTimer = setTimeout(() => {
    if (generation === slideGeneration && state.index === index && state.step === step) {
      setStep(step + 1);
    }
  }, delay + 150);
}
// Move to another click state of the current slide without touching the slide, videos or overlays.
function setStep(step, { broadcast = true } = {}) {
  const slide = state.slides[state.index - 1];
  const target = clampStep(slide, step);
  if (!slide || !buildSteps(slide) || target === state.step) return;
  state.step = target;
  if (cognitiveProjection && role === "presenter") send({ type: "cognitive", data: null, index: state.index, step: state.step });
  cognitiveProjection = null;
  renderCognitiveProjection(document.getElementById("stage"), null);
  if (role === "presenter") sessionLog.slide(state.index, target);
  const img = document.getElementById("slide-img");
  if (img) swapStepImage(img, slideImageUrl(slide, target), `الشريحة ${state.index}`, slideGeneration, fadeMs(slide, target));
  prefetchNeighbors(state.index);
  if (role === "presenter") {
    if (broadcast) send({ type: "step", index: state.index, step: target });
    renderPresenterPanels();
    scheduleAutoStep();
  }
}
function showSlide(index, step = 0) {
  const slide = state.slides[index - 1];
  if (!slide) return;
  const changed = state.index !== index;
  state.index = index;
  state.step = clampStep(slide, step);
  if (changed) { cognitiveProjection = null; renderCognitiveProjection(document.getElementById("stage"), null); cognitive?.onSlideChange(); }
  clearTimeout(autoStepTimer);
  if (role === "presenter") sessionLog.slide(index, state.step);
  if (role === "presenter") insight?.slideChanged();
  if (role === "presenter") {
    directorRuntime.pending = null;
    brain.resetSlide(index);
    postSlideToVoteFrame();
    hideSlideHint();
  }
  const img = document.getElementById("slide-img");
  const generation = ++slideGeneration;
  if (img) {
    img.classList.add("leaving");
    const url = slideImageUrl(slide, state.step);
    setTimeout(() => {
      if (generation !== slideGeneration) return;
      img.src = url;
      img.alt = `الشريحة ${index}`;
      img.classList.remove("leaving");
    }, 120);
  }
  document.querySelectorAll(".step-fade").forEach((el) => el.remove());
  placeVideo(slide);
  prefetchNeighbors(index);
  if (role === "presenter") { renderPresenterPanels(); scheduleAutoStep(); }
}

// ---- Notes window: the lecturer's notes on their own, following the console; never part of the projector ----
let notesIndex = 1;
const NOTE_STEPS = [0.95, 1.05, 1.12, 1.3, 1.5, 1.75, 2.0, 2.4];
function renderNotesView() {
  app.innerHTML = `<section class="notes-view" aria-label="ملاحظات المحاضر">
    <header class="nv-bar"><span class="nv-meta" id="nv-meta"></span><span class="nv-clock" id="nv-clock"></span>
      <div class="notes-size"><button id="nv-smaller" type="button" aria-label="تصغير الخط">أ−</button><button id="nv-bigger" type="button" aria-label="تكبير الخط">أ+</button></div></header>
    <div class="nv-body"><div class="nv-text" id="nv-text" tabindex="0"></div>
      <aside class="nv-side"><div class="label">الآن</div><img id="nv-current" alt=""><div class="label">التالية</div><img id="nv-next" alt=""></aside></div>
  </section>`;
  let at = 3;
  try { const saved = Number(localStorage.getItem("alfa.notesWindowSize")); if (Number.isInteger(saved) && saved >= 0 && saved < NOTE_STEPS.length) at = saved; } catch {}
  const text = document.getElementById("nv-text");
  const apply = () => { text.style.fontSize = NOTE_STEPS[at] * 1.25 + "rem"; try { localStorage.setItem("alfa.notesWindowSize", String(at)); } catch {} };
  document.getElementById("nv-bigger").onclick = () => { at = Math.min(NOTE_STEPS.length - 1, at + 1); apply(); };
  document.getElementById("nv-smaller").onclick = () => { at = Math.max(0, at - 1); apply(); };
  apply();
  const opened = Date.now();
  const tick = () => {
    const el = document.getElementById("nv-clock");
    if (el) el.textContent = clockState(Date.now() - opened, 0).label + " · " + new Date().toLocaleTimeString("ar-KW-u-nu-latn", { hour: "numeric", minute: "2-digit" });
  };
  tick(); setInterval(tick, 1000);
  updateNotesView();
}
function updateNotesView() {
  const slide = state.slides[notesIndex - 1];
  if (!slide) return;
  document.getElementById("nv-meta").textContent = `الشريحة ${notesIndex} من ${state.count}`;
  document.getElementById("nv-text").textContent = slide.notes || noNotesText();
  document.getElementById("nv-text").scrollTop = 0;
  const current = document.getElementById("nv-current"), next = document.getElementById("nv-next");
  current.src = `/bundles/${state.bundle}/${slide.image}`;
  const after = state.slides[notesIndex];
  next.hidden = !after;
  if (after) next.src = `/bundles/${state.bundle}/${after.image}`;
}
const noNotesText = () => (state.manifest?.notesWithheld ? "ملاحظات صاحب الجهاز لا تظهر في وضع الضيف." : "لا توجد ملاحظات لهذه الشريحة.");
function followForNotes(m) {
  if (m?.type === "close-notes") { window.close(); return; }
  if (!m || !["slide", "restore", "snapshot", "step"].includes(m.type)) return;
  if (m.bundle && m.bundle !== state.bundle) { location.replace(`/?bundle=${encodeURIComponent(m.bundle)}${RELAY ? "&relay=1" : ""}#notes`); return; }
  if (!Number.isInteger(m.index) || m.index < 1 || m.index > state.count || m.index === notesIndex) return;
  notesIndex = m.index;
  updateNotesView();
}

function renderAudience() {
  app.innerHTML = `<div class="audience">${stageHtml()}</div>`;
  setAspect(state.aspect);
  showSlide(state.index);
}

function renderPresenter() {
  app.innerHTML = `
    <section class="presenter${TOOLS ? "" : " clean"}">
      <div class="main">
        <div class="bar">
          <div class="meta" id="meta"></div>
          <details class="live-status" id="live-status">
            <summary aria-label="حالة المحاضرة">
              <span class="live-dot" aria-hidden="true"></span>
              <span>المحاضرة</span><span id="live-slide" dir="ltr"></span>
              <span id="live-clock" dir="ltr">00:00</span>
            </summary>
            <div class="live-details">
              <strong>متابعة المحاضر</strong>
              <span id="live-phase"></span>
              <div class="live-actions">
                <button type="button" id="live-prev">السابقة</button>
                <button type="button" id="live-next">التالية</button>
                <button type="button" id="live-close">إغلاق</button>
              </div>
            </div>
          </details>
          <div class="meta clock-box"><span id="clock">00:00</span>
            <select id="planned-minutes" aria-label="مدة المحاضرة المخططة"></select>
            <span id="clock-hint" class="clock-hint"></span></div>
          <span class="show-health" id="show-health" role="status" hidden></span>
          <div class="meta" id="wallclock" aria-label="الوقت الآن"></div>
          <div class="clock-track" aria-hidden="true"><span id="clock-fill"></span></div>
        </div>
        <div class="stage-wrap">${stageHtml()}</div>

        <div class="controls">
          <button id="prev" aria-label="الشريحة السابقة">السابقة</button>
          <button class="primary" id="next" aria-label="الشريحة التالية">التالية</button>
          <button id="playvid">تشغيل الفيديو</button>
          <button class="emergency" id="home" aria-label="إغلاق المشهد والعودة للشريحة الأصلية">↩ ارجع للشريحة الأصلية (E)</button>
          <button class="direct-slide" id="next-slide" aria-label="انتقل للشريحة التالية دون بقية حركات الشريحة">انتقل للشريحة اللي بعدها ↶</button>
          <button id="open-audience">ابدأ العرض</button>
          <button id="end-show" type="button" hidden>إنهاء العرض</button>
          <button id="blackout-btn" type="button" aria-pressed="false" hidden>شاشة سوداء</button>
          <button id="swap-displays" type="button" hidden>بدّل الشاشتين</button>
          <button id="change-display" type="button" hidden>تغيير الشاشة</button>
          <button id="voice-toggle" type="button" aria-pressed="false">🎙 استمع</button>
          <button id="show-tools" type="button" aria-pressed="false" hidden>كل الأدوات</button>
          <button id="open-vote">التصويت</button>
          ${DEV ? '<button id="toggle-info">إنفوجرافيك</button>' : ""}
          <select id="lecture-picker" aria-label="اختيار المحاضرة"></select>
        </div>
      </div>
      <section class="side" aria-label="أدوات المحاضر" tabindex="0">
        <h2 class="sr-only">أدوات المحاضر</h2><h3 class="sr-only">الأقسام</h3>
        <div class="side-next"><div class="label">الشريحة التالية</div><div class="next" id="next-thumb"></div></div>
        <div id="lecture-import-mount"></div>
        <div id="library-mount"></div>
        <div id="insight-mount"></div>
        <div id="field-mount"></div>
        <div id="cognitive-mount"></div>
        <details class="readiness-drawer" id="readiness-drawer">
          <summary>جاهزية العرض وتوافق PowerPoint</summary>
          <div id="readiness-content" aria-live="polite"></div>
        </details>
        <details id="voting-drawer" class="voting-drawer">
          <summary>التصويت الطلابي داخل الاستوديو</summary>
          <div class="director-actions">
            <button id="project-poll" type="button">إظهار QR والسؤال للطلبة</button>
            <button id="hide-poll" type="button">إخفاء التصويت عن الشاشة</button>
          </div>
          <iframe id="vote-iframe" src="/vote-admin.html?embed=1${DEV ? "&dev=1" : ""}" title="لوحة إدارة التصويت"></iframe>
        </details>
${DEV ? `<form class="info-form" id="info-form" hidden>
          <select id="info-type" aria-label="نوع الإنفوجرافيك">
            <option value="stat">بطاقة إحصائية</option>
            <option value="compare">مقارنة (الأول | الثاني)</option>
            <option value="steps">خطوات</option>
            <option value="concept">خريطة مفاهيم</option>
            <option value="flow">تسلسل تعليمي</option>
            <option value="timeline">خط زمني</option>
            <option value="story">مشهد قصصي</option>
            <option value="bars">أعمدة نسب (التسمية | 40%)</option>
            <option value="cycle">دورة (مراحل متكررة)</option>
            <option value="activity">نشاط (تعليماتك ثم المدة: …)</option>
            <option value="tour">جولة الخطوات (شريط تقدّم علوي، سطر لكل خطوة، من 2 إلى 7)</option>
            <option value="kinetic">كلمات متتابعة (سطر لكل عبارة، وتمهيد اختياري: تمهيد | العبارة)</option>
            <option value="quote">اقتباس (جملتك كاملة ثم اسم القائل اختيارياً)</option>
          </select>
          <input id="info-title" type="text" maxlength="120" placeholder="العنوان" />
          <textarea id="info-lines" rows="3" placeholder="البطاقة: الرقم في السطر الأول ثم الوصف&#10;المقارنة: سطر لكل مقارنة&#10;الخطوات: خطوة في كل سطر"></textarea>
          <div class="actions">
            <button class="primary" id="info-show" type="button">عرض للطلبة</button>
            <button id="info-hide" type="button">إخفاء</button>
            <span class="meta" id="info-msg" aria-live="polite"></span>
          </div>
        </form>` : ""}
        <section class="director-box" id="director-box">
          <div class="label">المخرج الخفي — تجريبي</div>
          <div class="director-actions">
            <button id="director-start" type="button">🎙 بدء الاستماع</button>
            <button id="director-stop" type="button">إيقاف</button>
          </div>
          <select id="director-mode" aria-label="استقلالية المخرج">
            <option value="balanced">متوازن — الإحصائية الواضحة تلقائياً</option>
            <option value="shadow">وضع الظل — تحليل فقط</option>
            <option value="safe">محافظ — موافقتك على كل مشهد</option>
            <option value="creative">إبداعي — القصص المؤكدة تلقائياً</option>
          </select>
          <label class="director-cloud"><input type="checkbox" id="director-nav" checked /> التنقل بالكلام الطبيعي («نرجع للشريحة الأصلية»، «خلونا نروح للشريحة اللي بعدها»، «السابقة»)</label>
          <label class="director-cloud">ألوان المشاهد <select id="scene-theme" aria-label="ألوان المشاهد"><option value="auto">ذكي — عوالم متنوعة حسب كلامك (فاتح، موصى به)</option><option value="auto-all">ذكي — فاتح وداكن</option>${Object.entries(THEMES).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join("")}</select></label>
          <button type="button" id="nav-undo" hidden>تراجع عن آخر انتقال صوتي</button>
          ${DEV ? '<input id="director-admin-token" type="password" autocomplete="off" placeholder="رمز المحاضر" />' : ""}
          <button type="button" id="director-memory-sync">مزامنة المشاهد المعتمدة محلياً</button>
          <button type="button" id="director-forget-dismissals">مسح الاقتراحات المتجاهلة لهذه المحاضرة</button>
          <p class="meta" id="director-status" aria-live="polite">المايك متوقف. لا توجد طلبات API.</p>
          <p class="meta" id="director-voice-health" aria-label="تشخيص استجابة التعرف الصوتي" hidden></p>
          <p class="meta" id="director-last"></p>
          <p class="meta" id="semantic-status" hidden></p>
          <div id="slide-hint" class="director-proposal" hidden>
            <span id="slide-hint-text"></span>
            <div class="director-actions">
              <button class="primary" type="button" id="slide-hint-go">انتقل</button>
              <button type="button" id="slide-hint-dismiss">تجاهل</button>
            </div>
          </div>
          <div id="director-proposal" class="director-proposal" hidden>
            <div id="director-reason"></div>
            <div class="director-actions">
              <button class="primary" type="button" id="director-accept">عرض المشهد</button>
              <button type="button" id="director-reject">تجاهل</button>
            </div>
          </div>
          <details><summary>إدارة الذاكرة</summary>
            ${DEV ? `<input id="director-test-text" type="text" maxlength="950" placeholder="جملة تجريبية" /><button id="director-test-run" type="button">اختبر العبارة</button>` : ""}
            <p class="meta" id="director-taste" aria-live="polite"></p>
            <div class="director-actions">
              <button type="button" id="director-clear-taste">نسيان تفضيلات الأسلوب</button>
              <button type="button" id="director-clear-scenes">مسح مشاهد هذه المحاضرة المحفوظة</button>
              <button type="button" id="director-clear-all-scenes">مسح كل ذاكرة المشاهد</button>
            </div>
          </details>
        </section>
        ${globalThis.__alfaGuest ? "" : '<div class="guest-entry"><span>محاضر آخر على جهازك؟ في وضع الضيف لا تصله ملاحظاتك ولا مشاهدك ولا تصويتاتك المحفوظة.</span><br><button type="button" id="enter-guest">وضع الضيف</button></div>'}
        <div class="notes-label"><div class="label">ملاحظات المحاضر</div>
          <div class="notes-size"><button id="open-notes" type="button" aria-label="افتح الملاحظات في نافذة مستقلة" title="نافذة مستقلة">⧉</button><button id="notes-smaller" type="button" aria-label="تصغير خط الملاحظات">أ−</button><button id="notes-bigger" type="button" aria-label="تكبير خط الملاحظات">أ+</button></div></div>
        <div class="notes" id="notes"></div>
      </section>
      <nav class="filmstrip" id="filmstrip" aria-label="شرائح المحاضرة"></nav>
    </section>`;
  setupLiveStatus();
  setAspect(state.aspect);
  buildFilmstrip();
  setupNotesSize();
  document.getElementById("prev").onclick = () => retreat();
  document.getElementById("next").onclick = () => advance();
  document.getElementById("next-slide").onclick = () => {
    if (state.index < state.count) { go(state.index + 1); setDirectorStatus("الشريحة التالية مباشرة دون بقية حركات الشريحة السابقة."); }
    else { goMain(); setDirectorStatus("أنت في آخر شريحة."); }
  };
  document.getElementById("home").onclick = () => goMain();
  document.getElementById("playvid").onclick = () => toggleVideo();
  document.getElementById("open-vote").onclick = () => {
    const drawer = document.getElementById("voting-drawer");
    drawer.open = true;
    drawer.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  document.getElementById("vote-iframe").addEventListener("load", () => {
    if (directorRuntime.questionDraft) postPollDraft(directorRuntime.questionDraft);
    postSlideToVoteFrame();
  });
  document.getElementById("project-poll").onclick = () => {
    recorder?.note("poll");
    if (!pollScreen.url) {
      document.getElementById("project-poll").textContent = "سجّل دخولك وأنشئ جلسة أولاً";
      return;
    }
    if (videoEls.some((el) => !el.paused && !el.ended)) { setDirectorStatus("التصويت لا يغطي الفيديو أثناء تشغيله."); return; }
    if (!pollScreen.visible) beginDigression();
    if (cognitiveProjection) {
      cognitiveProjection = null;
      renderCognitiveProjection(document.getElementById("stage"), null);
      send({ type: "cognitive", data: null, index: state.index, step: state.step });
    }
    pollScreen.visible = true;
    renderPollScreen(pollScreen);
    send({ type: "poll-projection", data: pollScreen });
  };
  document.getElementById("hide-poll").onclick = () => {
    pollScreen.visible = false;
    clearPollScreen();
    send({ type: "poll-projection", data: { visible: false } });
  };
  if (DEV) {
    document.getElementById("toggle-info").onclick = () => {
      const form = document.getElementById("info-form");
      form.hidden = !form.hidden;
    };
    document.getElementById("info-form").addEventListener("submit", (event) => event.preventDefault()); // no inline handlers (CSP)
    document.getElementById("info-show").onclick = showInfographicFromForm;
  }
  fillLecturePicker();
  const infoHide = document.getElementById("info-hide");
  if (infoHide) infoHide.onclick = () => {
    if (returnStack.active()) backOneLevel(); else hideInfographic(true);
  };
  document.getElementById("open-audience").onclick = () => startShow();
  showSlide(state.index);
  setupDirector();
  setupSceneTheme();
  document.getElementById("enter-guest")?.addEventListener("click", () => switchGuest(true));
  mountImportPanel(document.getElementById("lecture-import-mount"));
  mountLibraryPanel(document.getElementById("library-mount"), {
    getToken: directorAdminToken, getBundle: () => state.bundle, getManifest: () => state.manifest, sessionLog,
    getPollCode: () => { try { return new URL(pollScreen.url).searchParams.get("s"); } catch { return null; } },
    onOpen: (bundle) => { sessionLog.end(); location.search = "?bundle=" + bundle + (DEV ? "&dev=1" : ""); },
  });
  insight = mountInsight(document.getElementById("insight-mount"), {
    getToken: directorAdminToken, getBundle: () => state.bundle, getManifest: () => state.manifest,
    getSlide: () => state.index, sessionLog, getSlides: () => state.slides,
    getPollCode: () => { try { return new URL(pollScreen.url).searchParams.get("s"); } catch { return null; } },
  });
  recorder = createFieldRecorder({ bundle: state.bundle });
  resumeStore = createResume({ bundle: state.bundle });
  mountFieldTools(document.getElementById("field-mount"), {
    getToken: directorAdminToken, getBundle: () => state.bundle, getSlides: () => state.slides,
    goToSlide: (index) => go(index),
    recorder, resume: resumeStore, restoreStage: restoreStageState, noteFeature: (name) => recorder.note(name),
    applyTuning: (tuning) => brain.setTuning(tuning),
  });
  cognitive = mountLivingIntelligence(document.getElementById("cognitive-mount"), {
    getBundle: () => state.bundle, getSlide: () => state.index, getStep: () => state.step,
    getSlides: () => state.slides, getStage: () => document.getElementById("stage"), getToken: directorAdminToken,
    videoPlaying: () => videoEls.some((v) => !v.paused && !v.ended),
    currentMode: () => pollScreen.visible ? "poll" : cognitiveProjection?.kind || (currentOverlay ? "visual" : "slide"),
    project(data) {
      if (videoEls.some((v) => !v.paused && !v.ended)) return;
      if (!cognitiveProjection) beginDigression();
      if (pollScreen.visible) { pollScreen.visible = false; clearPollScreen(); send({ type: "poll-projection", data: { visible: false } }); }
      if (currentOverlay) { currentOverlay = null; hideInfographic(true); }
      cognitiveProjection = data;
      renderCognitiveProjection(document.getElementById("stage"), data);
      send({ type: "cognitive", data, index: state.index, step: state.step });
    },
    hide() { if (returnStack.active()) backOneLevel(); else {
      cognitiveProjection = null; renderCognitiveProjection(document.getElementById("stage"), null);
      send({ type: "cognitive", data: null, index: state.index, step: state.step });
    } },
    openVoting() { document.getElementById("open-vote")?.click(); },
    openScenarioVote(scenario) {
      document.getElementById("open-vote")?.click();
      const frame = document.getElementById("vote-iframe");
      if (!frame) return;
      const submit = () => frame.contentWindow?.postMessage({ alfaScenarioPoll: scenario }, location.origin);
      if (frame.contentDocument?.readyState === "complete") submit();
      else frame.addEventListener("load", submit, { once: true });
    },
  });
  setInterval(() => { if (role === "presenter") resumeStore.save(captureStageState()); }, 2500);
  if (globalThis.__alfaGuest) document.querySelector(".presenter .clock-box").before(Object.assign(document.createElement("div"), { className: "guest-badge", id: "guest-badge", innerHTML: "<span>وضع الضيف<span class=\"guest-more\">: لا يُحفظ شيء في هذا المتصفح</span></span>" }));
  if (globalThis.__alfaGuest) { const out = Object.assign(document.createElement("button"), { type: "button", textContent: "خروج" }); out.onclick = () => switchGuest(false); document.getElementById("guest-badge")?.append(out); }
  renderReadiness();
  setupPlannedClock();
}

// Does an audience window answer? (same-browser BroadcastChannel round trip)
function pingAudience() {
  return new Promise((resolve) => {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0")).join("");
    const probe = new BroadcastChannel("alfa-cognitive-stage");
    const done = (value) => { clearTimeout(timer); probe.close(); resolve(value); };
    const timer = setTimeout(() => done(false), 700);
    probe.onmessage = (event) => { if (event.data?.type === "pong" && event.data.nonce === nonce) done(true); };
    probe.postMessage({ type: "ping", nonce, bundle: state.bundle });
  });
}
function renderReadiness() {
  const target = document.getElementById("readiness-content");
  if (!target || !state.manifest) return;
  const summary = summarizeLecture(state.manifest);
  const info = document.createElement("p");
  info.textContent = summary.slideCount + " شريحة، " + summary.embeddedVideoCount +
    " فيديو مضمّن، " + summary.animatedSlides.length + " شريحة بها حركات أصلية (" +
    summary.reproducedBuildSlides.length + " تعمل خطوة بخطوة).";
  const verdict = document.createElement("p");
  verdict.textContent = summary.summary;
  // Decorative at-a-glance tiles built from the same real counts as the sentence below (screen readers read the sentence).
  const tiles = document.createElement("div");
  tiles.className = "ready-tiles";
  tiles.setAttribute("aria-hidden", "true");
  const tile = (value, label, ratio) => {
    const t = document.createElement("div");
    t.className = "ready-tile";
    const n = document.createElement("b"); n.textContent = String(value);
    const l = document.createElement("span"); l.textContent = label;
    t.append(n, l);
    if (typeof ratio === "number") {
      const track = document.createElement("i"); track.className = "ready-track";
      const fill = document.createElement("u"); fill.style.setProperty("--v", String(Math.max(0, Math.min(1, ratio))));
      track.append(fill); t.append(track);
    }
    return t;
  };
  tiles.append(tile(summary.slideCount, "شريحة"), tile(summary.embeddedVideoCount, "فيديو"),
    tile(summary.animatedSlides.length, "بحركة أصلية"),
    tile(summary.reproducedBuildSlides.length, "خطوة بخطوة",
      summary.animatedSlides.length ? summary.reproducedBuildSlides.length / summary.animatedSlides.length : undefined));
  target.replaceChildren(tiles, info, verdict);
  const mediaButton = document.createElement("button");
  mediaButton.id = "media-preflight-run";
  mediaButton.type = "button";
  mediaButton.textContent = "اختبار فك ترميز فيديوهات هذه المحاضرة";
  const mediaResults = document.createElement("div");
  mediaResults.id = "media-preflight-results";
  mediaResults.setAttribute("role", "status");
  mediaResults.setAttribute("aria-live", "polite");
  mediaResults.textContent = summary.embeddedVideoCount
    ? "اختبار صامت داخل هذا المتصفح. تأكد من صوت المقاطع يدوياً بعده."
    : "لا توجد فيديوهات مضمنة في هذه المحاضرة.";
  mediaButton.disabled = summary.embeddedVideoCount === 0;
  target.append(mediaButton, mediaResults);
  const rehearsalButton = document.createElement("button");
  rehearsalButton.id = "rehearsal-run";
  rehearsalButton.type = "button";
  rehearsalButton.textContent = "بروفة قبل الدرس";
  const rehearsalList = document.createElement("ol");
  rehearsalList.className = "rehearsal-list";
  rehearsalList.id = "rehearsal-results";
  rehearsalList.setAttribute("aria-live", "polite");
  target.append(rehearsalButton, rehearsalList);
  rehearsalButton.onclick = async () => {
    rehearsalButton.disabled = true;
    rehearsalList.replaceChildren();
    const mark = { ok: "✓ ", warn: "⚠ ", fail: "✗ " };
    try {
      const outcome = await runRehearsal({
        manifest: state.manifest, slides: state.slides, bundle: state.bundle,
        fetchImpl: (url, init) => fetch(url, init), testMedia: testLectureMedia,
        nav: { onLine: navigator.onLine, hasRecognition: Boolean(directorRuntime.speech?.supported),
          audioInputs: await navigator.mediaDevices?.enumerateDevices?.().then((d) => d.filter((x) => x.kind === "audioinput").length).catch(() => null) },
        audienceOpen: pingAudience,
        adminCheck: async () => {
          const token = directorAdminToken();
          if (!token) return null;
          try { return (await fetch("/api/admin/check", { headers: { "X-Admin-Token": token } })).ok; } catch { return false; }
        },
        probeBroken: async () => {
          const started = Date.now();
          const result = await probeMedia({ sources: [{ type: "video/mp4", src: "/bundles/" + state.bundle + "/media/__rehearsal_missing__.mp4" }] }, { timeoutMs: 3000 });
          return ["failed", "timeout"].includes(result.status) && Date.now() - started < 5000;
        },
        onProgress(result) {
          const row = document.createElement("li");
          row.className = "rehearsal-" + result.level;
          row.textContent = mark[result.level] + result.text;
          rehearsalList.append(row);
        },
      });
      const headline = document.createElement("li");
      headline.className = "rehearsal-" + outcome.level;
      headline.textContent = outcome.level === "ok" ? "البروفة اكتملت بلا مشاكل." : outcome.level === "warn" ? "البروفة اكتملت مع تنبيهات؛ راجعها قبل الدخول." : "فشل في بند أو أكثر؛ أصلحه قبل الدخول.";
      rehearsalList.prepend(headline);
    } catch (error) {
      rehearsalList.textContent = "تعذرت البروفة: " + error.message;
    } finally { rehearsalButton.disabled = false; }
  };
  mediaButton.onclick = async () => {
    if (directorRuntime.mediaCheckAbort) directorRuntime.mediaCheckAbort.abort();
    const controller = new AbortController();
    directorRuntime.mediaCheckAbort = controller;
    mediaButton.disabled = true;
    const report = document.createElement("ol");
    report.className = "media-preflight-list";
    mediaResults.replaceChildren(report);
    let checked = 0;
    try {
      const results = await testLectureMedia(state.slides, state.bundle, {
        signal: controller.signal, timeoutMs: 7000,
        onProgress(item,completed,total) {
          checked = completed;
          const row = document.createElement("li");
          row.textContent = "الشريحة " + item.slide + " — فيديو " + item.clipIndex + ": " +
            (item.status === "ready" ? "تم فك ترميز أول إطار" :
              item.status === "blocked" ? "المتصفح منع التشغيل التلقائي؛ اختبره يدوياً" :
              item.status === "cancelled" ? "أُلغي الاختبار" :
              "تعذّر تشغيله: " + (item.message || item.status));
          report.appendChild(row);
          if (!item.message && item.status === "ready") row.className = "media-ready";
          mediaButton.textContent = "فحص الفيديو " + completed + " من " + total;
        },
      });
      const headline = document.createElement("p");
      headline.textContent = results.cancelled
        ? "أُلغي فحص الفيديو قبل اكتماله."
        : "فُحص " + checked + " من " + results.total + " فيديو: " +
          results.passed + " نجح فك ترميزه، " + results.failed + " يحتاج مراجعة.";
      mediaResults.prepend(headline);
    } catch (err) { mediaResults.textContent = "لم يكتمل الفحص: " + err.message; }
    finally {
      if (directorRuntime.mediaCheckAbort === controller) directorRuntime.mediaCheckAbort = null;
      mediaButton.disabled = false;
      mediaButton.textContent = "إعادة اختبار فيديوهات المحاضرة";
    }
  };
  for (const warning of summary.warnings) {
    const p = document.createElement("p");
    p.className = "readiness-warning";
    p.textContent = (warning.slide ? "الشريحة " + warning.slide + ": " : "") + warning.problem;
    target.append(p);
  }
  if (summary.animatedSlides.length && (summary.unreproducedAnimationSlides.length || summary.partialBuildSlides.length)) {
    const head = document.getElementById("readiness-drawer");
    if (head) head.open = true;
  }
}

// Quick-jump strip: every slide as a small thumbnail, the current one lit and the next one hinted.
// Built as elements (the image path comes from the manifest); images load lazily so a long deck costs nothing up front.
function buildFilmstrip() {
  const strip = document.getElementById("filmstrip");
  if (!strip) return;
  const items = state.slides.map((slide, i) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "film-item";
    button.dataset.index = String(i + 1);
    button.setAttribute("aria-label", `الانتقال إلى الشريحة ${i + 1} من ${state.count}`);
    const img = Object.assign(document.createElement("img"), {
      src: `/bundles/${state.bundle}/${slide.image}`, alt: "", loading: "lazy", decoding: "async", draggable: false,
    });
    button.append(img);
    return button;
  });
  strip.replaceChildren(...items);
  strip.onclick = (event) => {
    const button = event.target instanceof Element ? event.target.closest(".film-item") : null;
    if (!button) return;
    const target = Number(button.dataset.index);
    if (target !== state.index) go(target);
    button.blur(); // a clicker's Space must still turn the slide, not re-press this thumbnail
  };
}
function markFilmstrip() {
  const strip = document.getElementById("filmstrip");
  if (!strip) return;
  for (const button of strip.children) {
    const n = Number(button.dataset.index);
    button.classList.toggle("is-current", n === state.index);
    button.classList.toggle("is-next", n === state.index + 1);
    if (n === state.index) button.setAttribute("aria-current", "true"); else button.removeAttribute("aria-current");
  }
  const current = strip.children[state.index - 1];
  if (current) current.scrollIntoView({ block: "nearest", inline: "center",
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

// "Start show", like PowerPoint: the students' window opens at once and, when the browser lets us see a second
// display, moves onto it at full size. Without a second display it opens normally and F (or a double click) fills the screen.
let showWindow = null;
const show = { on: false, mode: null, healthTimer: null }; // mode: "desktop" | "host" | "browser"
function setShowing(on, mode = show.mode) {
  show.on = on; show.mode = on ? mode : null;
  if (on) document.getElementById("show-notice")?.close();
  const toggle = (id, visible) => { const el = document.getElementById(id); if (el) el.hidden = !visible; };
  toggle("end-show", on);
  toggle("blackout-btn", on);
  // With the Mac app the students have their own display, so this page becomes a presenter display:
  // current slide, next slide, notes and time. "All tools" brings the full console back at any moment.
  const native = on && (mode === "desktop" || mode === "host");
  toggle("change-display", on && mode === "desktop");
  toggle("swap-displays", native);
  toggle("show-tools", native);
  document.body.classList.toggle("show-live", native);
  if (!native) setShowTools(false);
  clearInterval(show.healthTimer);
  if (on) { refreshShowHealth(); show.healthTimer = setInterval(refreshShowHealth, 2000); }
  else { const pill = document.getElementById("show-health"); if (pill) pill.hidden = true; }
}
function setShowTools(open) {
  document.body.classList.toggle("show-tools", open);
  const button = document.getElementById("show-tools");
  if (button) { button.setAttribute("aria-pressed", String(open)); button.textContent = open ? "شاشة المحاضر" : "كل الأدوات"; }
}
// A show that could not start is said in the middle of the page, never in a drawer the lecturer cannot see.
function showNotice(title, text) {
  document.getElementById("show-notice")?.remove();
  const dialog = Object.assign(document.createElement("dialog"), { id: "show-notice", className: "display-chooser" });
  const heading = Object.assign(document.createElement("h2"), { id: "show-notice-title", textContent: title });
  dialog.setAttribute("aria-labelledby", heading.id);
  const retry = Object.assign(document.createElement("button"), { type: "button", className: "primary", textContent: "حاول مرة ثانية" });
  const close = Object.assign(document.createElement("button"), { type: "button", textContent: "إغلاق" });
  retry.onclick = () => { dialog.close(); startShow(); };
  close.onclick = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove());
  const actions = document.createElement("div"); actions.className = "director-actions"; actions.append(retry, close);
  dialog.append(heading, Object.assign(document.createElement("p"), { textContent: text }), actions);
  document.body.append(dialog);
  dialog.showModal();
}
function setHealth(text, level) {
  const pill = document.getElementById("show-health");
  if (!pill) return;
  pill.hidden = !text; pill.textContent = text || ""; pill.dataset.level = level || "ok";
}
async function refreshShowHealth() {
  if (!show.on) return;
  if (show.mode === "browser") { setHealth(showWindow && !showWindow.closed ? "شاشة الطلبة مفتوحة" : "نافذة الطلبة مغلقة", showWindow && !showWindow.closed ? "ok" : "bad"); return; }
  const st = await engineStatus();
  if (!st) { setHealth("الخادم المحلي لا يرد", "bad"); return; }
  if (!st.viewers?.audience) { setHealth(show.lost ? "انفصل البروجكتر — المحاضرة محفوظة" : "شاشة الطلبة تتصل…", "bad"); return; }
  const behind = st.version - st.ackedVersion;
  if (behind <= 0 || (st.ackAgeMs !== null && st.ackAgeMs < 4000)) setHealth(state.blackout ? "شاشة الطلبة: سوداء" : "شاشة الطلبة متزامنة", state.blackout ? "warn" : "ok");
  else setHealth("شاشة الطلبة تتأخر", "warn");
}
function applyBlackout(on) {
  state.blackout = on;
  document.body.classList.toggle("alfa-blackout", on);
}
function toggleBlackout() {
  if (role !== "presenter") return;
  state.blackout = !state.blackout;
  const button = document.getElementById("blackout-btn");
  if (button) { button.setAttribute("aria-pressed", String(state.blackout)); button.textContent = state.blackout ? "أظهر الشريحة" : "شاشة سوداء"; }
  send({ type: "blackout", on: state.blackout });
  refreshShowHealth();
}
function endShow() {
  if (show.mode === "desktop") window.alfaDesktop.endShow();
  else if (show.mode === "host") engineControl("end");
  else { try { showWindow?.close(); } catch {} showWindow = null; }
  if (state.blackout) toggleBlackout();
  setShowing(false);
  setDirectorStatus("انتهى العرض. صفحتك باقية كما هي.");
}
function displayChooser(list, proposed) {
  document.getElementById("display-chooser")?.remove();
  const dialog = Object.assign(document.createElement("dialog"), { id: "display-chooser", className: "display-chooser" });
  const title = Object.assign(document.createElement("h2"), { textContent: "أين تظهر شاشة الطلبة؟" });
  const hint = Object.assign(document.createElement("p"), { className: "meta", textContent: "اضغط «تعرّف على الشاشات» ليظهر رقم كبير على كل شاشة، ثم اختر رقم البروجكتر." });
  const row = document.createElement("div"); row.className = "display-options";
  list.forEach((d, i) => {
    const b = Object.assign(document.createElement("button"), { type: "button", className: d.id === proposed ? "primary" : "",
      textContent: `${i + 1} · ${d.isConsole ? "شاشة المحاضر" : d.label} · ${d.resolution}` });
    b.disabled = d.isConsole;
    b.onclick = async () => { dialog.close(); dialog.remove(); await startShow(d.id); };
    row.append(b);
  });
  const identify = Object.assign(document.createElement("button"), { type: "button", textContent: "تعرّف على الشاشات" });
  identify.onclick = () => (DESKTOP ? window.alfaDesktop.identifyDisplays() : engineControl("identify"));
  const cancel = Object.assign(document.createElement("button"), { type: "button", textContent: "إلغاء" });
  cancel.onclick = () => { dialog.close(); dialog.remove(); };
  const actions = document.createElement("div"); actions.className = "director-actions"; actions.append(identify, cancel);
  dialog.append(title, hint, row, actions);
  document.body.append(dialog);
  dialog.showModal();
}
function explainNoProjector(reason) {
  const text = reason === "mirrored"
    ? "البروجكتر يكرر شاشة الماك (Mirror)، ولم يسمح الماك بفصله تلقائياً. اجعله Extend من إعدادات الشاشات ثم حاول مرة ثانية."
    : "لا توجد شاشة ثانية متصلة بالماك. وصّل البروجكتر بالكيبل أو AirPlay ثم حاول مرة ثانية.";
  setDirectorStatus(text);
  showNotice("لم يبدأ العرض", text);
}
function handleDesktopResult(result) {
  if (result?.ok) { setShowing(true, "desktop"); setDirectorStatus("بدأ العرض على البروجكتر. لوحتك وملاحظاتك هنا فقط."); return; }
  if (result?.reason === "several") displayChooser(result.displays || [], result.proposed);
  else explainNoProjector(result?.reason);
}
function setupShowControls() {
  document.getElementById("blackout-btn")?.addEventListener("click", () => toggleBlackout());
  document.getElementById("change-display")?.addEventListener("click", async () => {
    if (DESKTOP) { const r = await window.alfaDesktop.listDisplays(); displayChooser(r?.displays || [], r?.audienceDisplayId); }
  });
  document.getElementById("swap-displays")?.addEventListener("click", () => (DESKTOP ? window.alfaDesktop.swapDisplays() : engineControl("swap")));
  document.getElementById("show-tools")?.addEventListener("click", () => setShowTools(!document.body.classList.contains("show-tools")));
  // A notes window opened by the Mac app does not know that a guest is presenting, so a guest there reads the panel only.
  if (globalThis.__alfaGuest && DESKTOP) document.getElementById("open-notes")?.remove();
  document.getElementById("open-notes")?.addEventListener("click", () => {
    if (DESKTOP) window.alfaDesktop.openNotes();
    else window.open(`${location.pathname}?bundle=${state.bundle}${globalThis.__alfaGuest ? "&guest=1" : ""}#notes`, "alfa-notes", "popup,width=720,height=820");
  });
  if (!DESKTOP) return;
  window.alfaDesktop.onEvent((event) => {
    if (!event || typeof event.kind !== "string") return;
    if (event.kind === "show-started") { show.lost = false; setShowing(true, "desktop"); }
    if (event.kind === "show-ended") setShowing(false);
    if (event.kind === "no-projector") explainNoProjector(event.reason);
    if (event.kind === "choose-display") displayChooser(event.displays || [], event.proposed);
    if (event.kind === "projector-lost") { show.lost = true; setDirectorStatus("انفصل البروجكتر. المحاضرة مستمرة هنا، وتعود شاشة الطلبة بنفس الموضع عند إعادة التوصيل."); refreshShowHealth(); }
    if (event.kind === "projector-back") { show.lost = false; setDirectorStatus("رجع البروجكتر، وشاشة الطلبة على نفس الشريحة."); refreshShowHealth(); }
  });
}
function setupNotesSize() {
  const notes = document.getElementById("notes");
  if (!notes) return;
  const steps = [0.95, 1.05, 1.12, 1.3, 1.5, 1.75, 2.0];
  let at = 2;
  try { const saved = Number(localStorage.getItem("alfa.notesSize")); if (Number.isInteger(saved) && saved >= 0 && saved < steps.length) at = saved; } catch {}
  const apply = () => {
    notes.style.setProperty("--notes-size", steps[at] + "rem");
    try { localStorage.setItem("alfa.notesSize", String(at)); } catch {}
  };
  apply();
  document.getElementById("notes-bigger").onclick = () => { at = Math.min(steps.length - 1, at + 1); apply(); };
  document.getElementById("notes-smaller").onclick = () => { at = Math.max(0, at - 1); apply(); };
  document.getElementById("end-show").onclick = () => endShow();
}
async function startShow(displayId) {
  if (DESKTOP) { handleDesktopResult(await window.alfaDesktop.startShow(Number.isSafeInteger(displayId) ? displayId : null, state.bundle)); return; }
  // A Chrome console (for voice) with the ALFA Mac app running: the app places the projector window natively.
  const status = await engineStatus();
  if (status?.viewers?.host > 0) {
    const sent = await engineControl("start", Number.isSafeInteger(displayId) ? displayId : undefined);
    if (sent?.delivered) {
      setShowing(true, "host");
      setDirectorStatus("طلبت من تطبيق ALFA على الماك فتح شاشة الطلبة على البروجكتر.");
      // The app answers by opening the students' window; if none appears, say so instead of "connecting" forever.
      for (let n = 0; n < 24; n++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (!show.on || (await engineStatus())?.viewers?.audience > 0) return;
      }
      setShowing(false);
      showNotice("لم يبدأ العرض", "تطبيق ALFA لم يجد شاشة ثانية للطلبة. تأكد من توصيل البروجكتر، وإن ظهر سؤال في نافذة ALFA فاختر الشاشة منها.");
      return;
    }
  }
  // "popup" asks for a separate window; a plain open() becomes a tab that hides the lecturer's page.
  const popup = window.open(`${location.pathname}?bundle=${state.bundle}#audience`, "alfa-audience",
    `popup,width=${Math.min(1280, screen.availWidth)},height=${Math.min(720, screen.availHeight)}`);
  if (!popup) { setDirectorStatus("المتصفح منع نافذة العرض. اسمح بالنوافذ المنبثقة لهذه الصفحة ثم اضغط «ابدأ العرض»."); return; }
  showWindow = popup;
  setShowing(true, "browser");
  window.focus(); // the lecturer keeps the keys; the show window only shows
  let placed = false;
  try {
    if ("getScreenDetails" in window) {
      // The show goes to whichever screen the lecturer's page is NOT on (the projector may be the "main" display).
      const details = await window.getScreenDetails();
      const here = details.currentScreen;
      const external = details.screens.find((screen) => screen !== here &&
        (screen.left !== here.left || screen.top !== here.top));
      if (external) {
        popup.moveTo(external.availLeft, external.availTop);
        popup.resizeTo(external.availWidth, external.availHeight);
        placed = true;
      }
    }
  } catch { /* permission declined or unsupported: the window simply stays where the browser put it */ }
  if (!placed) { try { popup.resizeTo(Math.min(960, screen.availWidth / 2), Math.min(560, screen.availHeight / 2)); } catch {} }
  window.focus();
  setDirectorStatus(placed
    ? "بدأ العرض على الشاشة الثانية. اضغط F داخل نافذة العرض لملء الشاشة."
    : "ما وجدت شاشة ثانية مستقلة. إذا البروجكتر يكرر شاشتك (Mirror) غيّره إلى Extend من إعدادات الشاشات، أو اسحب نافذة العرض الصغيرة إلى البروجكتر واضغط F.");
}

function renderPresenterPanels() {
  const slide = state.slides[state.index - 1];
  const meta = document.getElementById("meta");
  if (meta) meta.textContent = `الشريحة ${state.index} من ${state.count}`;
  const notes = document.getElementById("notes");
  if (notes) notes.textContent = slide.notes || noNotesText();
  const steps = buildSteps(slide);
  if (steps && meta) meta.textContent += ` — حركة ${state.step} من ${steps.length - 1}`;
  markFilmstrip();
  const next = state.slides[state.index];
  const thumb = document.getElementById("next-thumb");
  if (thumb) {
    // Built as elements, never as an HTML string: the lecture id and image path come from the URL and the manifest.
    const preview = next
      ? Object.assign(document.createElement("img"), { src: `/bundles/${state.bundle}/${next.image}`, alt: `الشريحة ${state.index + 1}` })
      : Object.assign(document.createElement("p"), { textContent: "نهاية العرض" });
    thumb.replaceChildren(preview);
  }
}

async function fillLecturePicker() {
  const picker = document.getElementById("lecture-picker");
  const list = await fetch("/bundles/lectures.json").then((r) => r.json()).catch(() => []);
  if (!picker) return;
  // No lectures to list means no options: an empty pill is worse than none.
  picker.hidden = !list.length;
  if (!list.length) return;
  picker.replaceChildren();
  for (const item of list) {
    const option = document.createElement("option");
    option.value = String(item.id);
    option.textContent = String(item.title);
    option.selected = item.id === state.bundle;
    picker.appendChild(option);
  }
  picker.onchange = () => {
    // Switching lectures reloads both windows on the chosen bundle; the audience tab must be reopened.
    location.search = `?bundle=${picker.value}${DEV ? "&dev=1" : ""}`;
  };
}

// The look (colours and layout) travels inside the scene, so the audience window draws exactly what the lecturer sees.
// "auto" lets the stylist pick a light design world per scene and avoid repeating recent ones; a fixed theme keeps its colours.
const sceneMode = () => {
  const box = document.getElementById("scene-theme");
  const chosen = box?.value || (() => { try { return localStorage.getItem("alfa-scene-theme"); } catch { return null; } })();
  return chosen === "auto" || chosen === "auto-all" || Object.hasOwn(THEMES, chosen) ? chosen : "auto";
};
const styledScene = (spec, sourceSpeech = "") => styleScene(spec, { mode: sceneMode(), sourceSpeech });
function setupSceneTheme() {
  const box = document.getElementById("scene-theme");
  if (!box) return;
  try { box.value = (() => { const v = localStorage.getItem("alfa-scene-theme"); return v === "auto" || v === "auto-all" || Object.hasOwn(THEMES, v) ? v : "auto"; })(); } catch {}
  box.onchange = () => { try { localStorage.setItem("alfa-scene-theme", box.value); } catch {} };
}
function showInfographicFromForm() {
  const msg = document.getElementById("info-msg");
  try {
    const spec = styledScene({
      type: document.getElementById("info-type").value,
      title: document.getElementById("info-title").value,
      lines: document.getElementById("info-lines").value.split("\n"),
    });
    renderInfographic(spec); // validates before sending
    beginDigression();
    renderLayer(spec);
    currentOverlay = spec;
    sessionLog.scene({ slide: state.index, type: spec.type, title: spec.title, lines: spec.lines, source: "manual" });
    send({ type: "infographic", spec });
    directorRuntime.activeOverlay = true;
    msg.textContent = "معروض للطلبة. يُخفى تلقائياً عند تغيير الشريحة.";
  } catch (err) {
    msg.textContent = err.message;
  }
}

function hideInfographic(notify) {
  const msg = document.getElementById("info-msg");
  if (msg) msg.textContent = "";
  if (notify) send({ type: "infographic-hide" });
  if (role === "presenter") {
    directorRuntime.activeOverlay = false;
    currentOverlay = null;
    pollScreen.visible = false; // Emergency/slide navigation must not keep projecting QR.
  }
  document.querySelectorAll(".info-layer").forEach((el) => el.remove());
}

// Normal navigation: the lecturer is resuming the lecture, so any digression anchor is obsolete.
function resumeLecture() {
  returnStack.clear();
  if (cognitiveProjection) { cognitiveProjection = null; renderCognitiveProjection(document.getElementById("stage"), null); send({ type: "cognitive", data: null, index: state.index, step: state.step }); }
  currentOverlay = null;
  hideInfographic(true);
}
function go(index, step = 0) {
  if (index < 1 || index > state.count) return;
  // Going back (Previous, the strip, a voice jump) remembers the slide the lecture had reached, so one return
  // key brings it back. The anchor holds while the lecturer walks forward and is dropped once they catch up.
  const held = returnStack.peek();
  // Behind the lecture: hold the slide it had reached until the lecturer catches up. Otherwise a backward move or
  // a jump forward remembers the slide being left, until the lecturer comes back to it.
  let anchor;
  if (held && held.index > state.index) anchor = index < held.index ? held : (index > state.index + 1 ? captureStageState() : null);
  else if (index < state.index - 1 || index > state.index + 1) anchor = captureStageState(); // a new jump: return to where this one began
  else if (held) anchor = index !== held.index ? held : null;
  else anchor = index < state.index || index > state.index + 1 ? captureStageState() : null;
  resumeLecture();
  state.main = index; // A normal slide change updates the safe return anchor.
  showSlide(index, step);
  send({ type: "slide", index, step: state.step, main: state.main });
  if (anchor) returnStack.enter(() => anchor);
}
function advance() {
  const target = nextPosition(state.slides, state.index, state.step);
  if (!target) return;
  if (target.index === state.index) { resumeLecture(); setStep(target.step); }
  else go(target.index, target.step);
}
function retreat() {
  const target = prevPosition(state.slides, state.index, state.step);
  if (!target) return;
  if (target.index === state.index) { resumeLecture(); setStep(target.step); }
  else go(target.index, target.step);
}

function captureStageState() {
  return { index: state.index, step: state.step,
    videos: videoEls.map((el) => ({ time: validMediaTime(el.currentTime) ? el.currentTime : 0,
      playing: !el.paused && !el.ended })),
    overlay: currentOverlay, poll: pollScreen.visible, cognitive: cognitiveProjection };
}
// Call right before any scene/poll goes on screen so one "return" can restore everything.
function beginDigression() { returnStack.enter(captureStageState); sessionLog.digression("enter"); }

function restoreStageState(snapshot) {
  if (!snapshot) return;
  if (state.index !== snapshot.index) {
    state.main = snapshot.index;
    showSlide(snapshot.index, snapshot.step);
  } else if (state.step !== snapshot.step) setStep(snapshot.step, { broadcast: false });
  document.querySelectorAll(".info-layer").forEach((el) => el.remove());
  currentOverlay = null;
  directorRuntime.activeOverlay = false;
  if (snapshot.overlay) {
    try { renderLayer(snapshot.overlay); currentOverlay = snapshot.overlay; directorRuntime.activeOverlay = true; }
    catch {}
  }
  pollScreen.visible = Boolean(snapshot.poll);
  if (pollScreen.visible) renderPollScreen(pollScreen);
  cognitiveProjection = snapshot.cognitive || null;
  renderCognitiveProjection(document.getElementById("stage"), cognitiveProjection);
  videoEls.forEach((el, i) => {
    const wanted = snapshot.videos?.[i];
    if (!wanted) return;
    el.pause();
    try { if (Math.abs(el.currentTime - wanted.time) > 0.05) el.currentTime = wanted.time; } catch {}
    if (wanted.playing) el.play()?.catch?.(() => {});
  });
  send({ type: "restore", index: state.index, step: state.step, main: state.main,
    infographic: currentOverlay, cognitive: cognitiveProjection, poll: pollScreen.visible ? pollScreen : { visible: false },
    videos: snapshot.videos?.length === videoEls.length ? snapshot.videos : currentVideoSnapshot() });
}

function goMain() {
  // Emergency/return: back to the exact lecture state captured when the digression began.
  noteQuickHide();
  clearDirectorProposal();
  const original = returnStack.home();
  if (original) { sessionLog.digression("return"); restoreStageState(original); return; }
  // No digression recorded: stop clips, hide scenes, stay on the current slide and click state.
  for (const el of videoEls) el.pause();
  hideInfographic(true);
  cognitiveProjection = null;
  renderCognitiveProjection(document.getElementById("stage"), null);
  send({ type: "cognitive", data: null, index: state.index, step: state.step });
  if (state.index !== state.main) showSlide(state.main);
  send({ type: "slide", index: state.main, step: state.step, main: state.main, emergency: true });
}
// One level back out of nested digressions (scene inside a scene).
function backOneLevel() {
  noteQuickHide();
  const previous = returnStack.back();
  if (previous) { sessionLog.digression("back"); restoreStageState(previous); } else goMain();
}

function toggleVideo() {
  if (!videoEl) return;
  if (videoEl.paused) videoEl.play()?.catch?.(() => {}); // A quick pause/seek interrupts play(); that is not an error.
  else videoEl.pause();
}


function setDirectorStatus(value) {
  const el = document.getElementById("director-status");
  if (el) el.textContent = value;
}
function clearDirectorProposal() {
  directorRuntime.pending = null;
  const panel = document.getElementById("director-proposal");
  if (panel) panel.hidden = true;
}
function showDirectorProposal(proposal, reason) {
  if (!proposal || wasProposalRejected({ bundle: state.bundle, slide: state.index, utterance: proposal.utterance })) return;
  directorRuntime.pending = { ...proposal, slide: state.index, at: Date.now() };
  const panel = document.getElementById("director-proposal");
  const description = document.getElementById("director-reason");
  if (description) description.textContent = reason;
  if (panel) panel.hidden = false;
}
// Optional local semantic matching: only when the lecturer installed the embedding model (npm run fetch:embedder).
// It suggests a jump when what is being said is clearly about another slide; it never moves the stage by itself.
let slideMatcher = null, semanticChecked = 0, slideHintTimer = 0, slideHintTarget = 0;
async function ensureSemanticMatching() {
  if (role !== "presenter" || slideMatcher || Date.now() - semanticChecked < 60000 || !directorAdminToken()) return;
  semanticChecked = Date.now();
  const remote = createRemoteEmbedder({ getToken: directorAdminToken });
  const status = await remote.status();
  const line = document.getElementById("semantic-status");
  if (line) { line.hidden = false; line.textContent = status.available ? "المطابقة الدلالية المحلية: متاحة — قد أقترح الانتقال لشريحة تتحدث عنها."
    : "المطابقة الدلالية المحلية: غير مثبتة (" + (status.reason || "غير متاحة") + ")."; }
  if (status.available) slideMatcher = createSlideMatcher({ getSlides: () => state.slides, embedder: remote });
}
function hideSlideHint() { clearTimeout(slideHintTimer); slideHintTarget = 0; const box = document.getElementById("slide-hint"); if (box) box.hidden = true; }
async function suggestSlide(utterance) {
  void ensureSemanticMatching();
  if (!slideMatcher || videoEls.some((v) => !v.paused)) return;
  const at = state.index;
  const match = await slideMatcher.match(utterance).catch(() => null);
  if (!match?.confident || match.best === state.index || state.index !== at || match.best === slideHintTarget) return;
  const box = document.getElementById("slide-hint");
  if (!box) return;
  slideHintTarget = match.best;
  document.getElementById("slide-hint-text").textContent = `يبدو أنك تتحدث عن الشريحة ${match.best} (الآن على ${state.index}).`;
  box.hidden = false;
  recorder?.note("slidehint");
  clearTimeout(slideHintTimer);
  slideHintTimer = setTimeout(hideSlideHint, 15000);
}
/** Into or out of guest mode. The server forgets the last guest either way, and the notes window closes with the owner's page. */
async function switchGuest(on) {
  send({ type: "close-notes" });
  await fetch("/api/guest/reset", { method: "POST", headers: { "X-Admin-Token": directorAdminToken() } }).catch(() => {});
  const u = new URL(location.href);
  u.searchParams.set("guest", on ? "1" : "0");
  location.href = u.href;
}
function directorAdminToken() {
  return document.getElementById("director-admin-token")?.value.trim() ||
    sessionStorage.getItem("alfa-admin-token") || "";
}
async function saveApprovedSceneServer(proposal) {
  if (!proposal?.utterance || !proposal?.spec) return;
  const token = directorAdminToken();
  if (!token) return; // Browser cache still works; no paid API request is involved.
  try {
    const response = await fetch("/api/memory/" + encodeURIComponent(state.bundle), {
      method: "POST",
      headers: { "X-Admin-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ slide: state.index, utterance: proposal.utterance, spec: proposal.spec }),
    });
    if (!response.ok) {
      setDirectorStatus("المشهد معروض ومحفوظ بالمتصفح، لكن لم يُحفظ في مكتبة الخادم.");
    }
  } catch {
    setDirectorStatus("المشهد محفوظ بالمتصفح فقط؛ اتصال الذاكرة المحلية غير متاح.");
  }
}
async function syncApprovedScenes() {
  const token = directorAdminToken();
  if (!token) { setDirectorStatus("مزامنة الذاكرة تحتاج رمز المحاضر."); return; }
  const button = document.getElementById("director-memory-sync");
  if (button) button.disabled = true;
  try {
    const response = await fetch("/api/memory/" + encodeURIComponent(state.bundle),
      { headers: { "X-Admin-Token": token } });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "تعذر فتح ذاكرة المحاضرة");
    let recovered = 0;
    // The current lecture stays a first-class cache, even when a second
    // cross-lecture index request is not available (older local servers).
    for (const item of data.scenes || []) {
      if (rememberScene({ bundle: state.bundle, slide: item.slide, utterance: item.utterance,
        spec: item.spec })) recovered++;
    }
    let restoredAcross = 0;
    try {
      const libraryResponse = await fetch("/api/memory/library",
        { headers: { "X-Admin-Token": token } });
      if (libraryResponse.ok) {
        const library = await libraryResponse.json();
        for (const item of Array.isArray(library.scenes) ? library.scenes : []) {
          if (item.bundle === state.bundle || typeof item.bundle !== "string" ||
              !/^[a-zA-Z0-9_-]{4,64}$/.test(item.bundle)) continue;
          try {
            if (rememberScene({ bundle: item.bundle, slide: item.slide,
              utterance: item.utterance, spec: item.spec })) restoredAcross++;
          } catch {} // A damaged stored scene cannot interrupt the lecture.
        }
      }
    } catch {} // Current lecture cache still works if cross-lecture sync fails.
    setDirectorStatus("تمت مزامنة " + recovered + " مشهد لهذه المحاضرة و" +
      restoredAcross + " من محاضرات سابقة محلياً. بلا API.");
  } catch (error) { setDirectorStatus(error.message); }
  finally { if (button) button.disabled = false; }
}

function revealDirectorScene(proposal, source = "approved") {
  if (!proposal?.spec || proposal.slide !== state.index ||
      Date.now() - proposal.at > 30000 || videoEls.some((el) => !el.paused)) return false;
  try {
    beginDigression();
    proposal.spec = styledScene(proposal.spec, proposal.utterance || "");
    renderLayer(proposal.spec);
    currentOverlay = proposal.spec;
    sessionLog.scene({ slide: state.index, type: proposal.spec.type, title: proposal.spec.title, lines: proposal.spec.lines, source });
    recorder?.shown({ slide: state.index, type: proposal.spec.type, source });
    send({ type: "infographic", spec: proposal.spec });
    directorRuntime.activeOverlay = true;
    if (proposal.utterance) {
      rememberScene({
        bundle: state.bundle, slide: state.index, utterance: proposal.utterance, spec: proposal.spec
      });
      void saveApprovedSceneServer(proposal);
    }
    clearDirectorProposal();
    setDirectorStatus("مشهد بصري — زر E للعودة الفورية");
    return true;
  } catch (err) {
    setDirectorStatus("لم يتم عرض المشهد: " + err.message);
    return false;
  }
}
function directorContext() {
  const slide = state.slides[state.index - 1] || {};
  return { slide: { index: state.index, text: String(slide.text || ""), notes: String(slide.notes || "") },
    overlay: currentOverlay, mode: document.getElementById("director-mode")?.value || "balanced",
    mediaPlaying: videoEls.some((el) => !el.paused) };
}
function revealAndRecord(proposal, { automatic = false } = {}) {
  if (!revealDirectorScene(proposal, automatic ? "auto" : proposal.fromMemory ? "memory" : "approved")) return false;
  brain.noteShown(state.index);
  directorRuntime.autoShown = automatic && proposal.spec
    ? { type: proposal.spec.type, at: Date.now(), fp: fingerprint(proposal.utterance) } : null;
  refreshTasteLine();
  return true;
}
// Hiding an automatically shown scene within seconds is a (weak) sign it was unwanted.
function noteQuickHide() {
  const shown = directorRuntime.autoShown;
  directorRuntime.autoShown = null;
  if (shown && Date.now() - shown.at < 6000) {
    recordDecision({ bundle: state.bundle, type: shown.type, approved: false, fingerprint: shown.fp || "", weight: 0.5 });
    refreshTasteLine();
  }
}
function refreshTasteLine() {
  const el = document.getElementById("director-taste");
  if (!el) return;
  const names = { stat: "إحصائية", compare: "مقارنة", steps: "خطوات", story: "قصة", timeline: "خط زمني", concept: "مفاهيم", flow: "تسلسل", bars: "أعمدة", cycle: "دورة", activity: "نشاط" };
  const rows = summarizeTaste(state.bundle).map((x) => (names[x.type] || x.type) + ": قبول " + x.approvals.toFixed(1) +
    " / رفض " + x.rejections.toFixed(1) + (x.suppressed ? " (موقوف)" : x.quieter ? " (بموافقتك فقط)" : ""));
  el.textContent = rows.length ? "تفضيلات متعلمة (تتلاشى بعد أسابيع): " + rows.join(" · ")
    : "لا تفضيلات متعلمة بعد؛ الرفض المنفرد لا يغيّر السلوك.";
}
// All interpretation lives in director-brain.js; this function only applies its decision.
// Only clear, speaker-directed natural slide requests navigate; lectures ABOUT slides never do.
 // The microphone service may be unavailable: the two visible controls remain authoritative.
 // A short guard suppresses duplicate recognition callbacks but allows consecutive real requests.
const voiceNav = { last: null, undoTimer: null };
function navEnabled() {
  const box = document.getElementById("director-nav");
  return !box || box.checked;
}
// Spoken poll control. The question itself was drafted from what the lecturer asked aloud; nothing is typed.
function handleVoicePoll(command) {
  if (command === "poll-hide") { document.getElementById("hide-poll")?.click(); setDirectorStatus("أُخفي التصويت عن الشاشة."); return; }
  const frame = document.getElementById("vote-iframe")?.contentWindow;
  if (!frame) { setDirectorStatus("لوحة التصويت غير جاهزة."); return; }
  frame.postMessage({ alfaVoicePoll: command }, location.origin);
}
function handleVoiceNav(command) {
  if (videoEls.some((el) => !el.paused)) { setDirectorStatus("الفيديو يعمل؛ لم أنفّذ أمر التنقل الصوتي."); return; }
  // A build-step request and an explicit next-slide request are distinct intents,
  // even if the recognizer delivers them less than 700 ms apart.
  const key = command.kind + ":" + (command.index ?? "") + ":" + (command.skipBuilds ? "slide" : "build");
  if (voiceNav.last && voiceNav.last.key === key && Date.now() - voiceNav.last.at < 700) return;
  voiceNav.last = { key, at: Date.now() };
  const before = { index: state.index, step: state.step };
  if (command.kind === "next") {
    if (command.skipBuilds && state.index < state.count) go(state.index + 1);
    else advance();
  } else if (command.kind === "prev") {
    if (command.skipBuilds && state.index > 1) go(state.index - 1);
    else retreat();
  }
  else if (command.kind === "first") go(1);
  else if (command.kind === "last") go(state.count);
  else if (command.index > state.count) { setDirectorStatus(`الشريحة ${command.index} غير موجودة؛ عدد الشرائح ${state.count}.`); return; }
  else go(command.index);
  recorder?.note("nav");
  if (before.index === state.index && before.step === state.step) { setDirectorStatus("لا مزيد في هذا الاتجاه."); return; }
  setDirectorStatus(`انتقلتُ بالصوت إلى الشريحة ${state.index}. اضغط «تراجع» إن لم تقصد ذلك.`);
  const undo = document.getElementById("nav-undo");
  if (undo) {
    undo.hidden = false;
    undo.onclick = () => { undo.hidden = true; go(before.index, before.step); setDirectorStatus("تم التراجع عن الانتقال الصوتي."); };
    clearTimeout(voiceNav.undoTimer);
    voiceNav.undoTimer = setTimeout(() => { undo.hidden = true; }, 10000);
  }
}
function receiveDirectorSpeech(text, meta = {}) {
  const raw = String(text || "").trim();
  if (!raw) return;
  const last = document.getElementById("director-last");
  if (last) last.textContent = "سمعت: " + raw.slice(0, 160);
  const navCommand = navEnabled() ? interpretNaturalNav(raw) : null;
  if (navCommand) { handleVoiceNav(navCommand); return; }
  const pollCommand = interpretPoll(raw); // independent of the slide-navigation toggle
  if (pollCommand) { handleVoicePoll(pollCommand); return; }
  const returnKind = interpretStageReturn(raw);
  const early = directorRuntime.interimReturn;
  directorRuntime.interimReturn = null;
  if (early && Date.now() - early.at < 5000 && returnKind === early.kind) return;
  if (returnKind) {
    clearDirectorProposal();
    if (returnStack.active() || directorRuntime.activeOverlay) {
      if (returnKind === "return-level") backOneLevel(); else goMain();
      setDirectorStatus(returnKind === "return-level" ? "رجعت خطوة من الاستطراد." : "رجعنا لشريحتك الأصلية، بنفس الحركة وموضع الفيديو.");
    } else {
      goMain();
      setDirectorStatus("أنت على الشريحة الأصلية. للانتقال قل «الشريحة اللي بعدها» أو اضغط زر الانتقال.");
    }
    return;
  }
  cognitive?.onSpeech(raw);
  const finalAt = Number.isFinite(meta.finalAt) ? meta.finalAt : Date.now();
  const timed = (kind) => {
    const decidedAt = Date.now();
    requestAnimationFrame(() => { // the frame in which the scene/proposal is actually painted
      if (meter.record({ kind, onsetAt: meta.firstInterimAt, finalAt, decidedAt, shownAt: Date.now(), engine: meta.engine })) renderVoiceHealth();
      recorder?.latency({ kind, totalMs: Date.now() - (Number.isFinite(meta.firstInterimAt) ? meta.firstInterimAt : finalAt), engine: meta.engine });
    });
  };
  const context = directorContext();
  const decision = brain.observe(raw, context);
  void suggestSlide(raw);
  const heardId = recorder?.recording() ? recorder.utterance({ text: raw, slide: state.index, engine: meta.engine,
    context: { mode: context.mode, media: context.mediaPlaying, overlay: context.overlay?.lines } }) : null;
  if (heardId) recorder.decision({ slide: state.index, action: decision.action, kind: decision.kind, why: decision.why, opportunity: decision.opportunity,
    confidence: decision.confidence, utteranceId: heardId, spec: decision.spec });
  const slip = numberWitness.check(state.index, raw, context.slide.text + " " + context.slide.notes);
  if (slip) { insight?.witness(slip.message); recorder?.note("witness"); }
  if (decision.action === "return" || decision.action === "return-level") recorder?.note("return");
  if (decision.topic.shifted) {
    clearDirectorProposal();
    setDirectorStatus("لاحظت تغيّر الموضوع؛ أغلقت الاقتراحات المعلقة.");
  } else if (decision.topic.returnedTo) {
    setDirectorStatus("عدتَ إلى موضوع سابق: " + decision.topic.returnedTo);
  }
  if (decision.action === "return" || decision.action === "return-level") {
    // A narrative ("لو نرجع للعصر الحجري") is NOT a request to change the projector.
    // Actual return commands are handled above through interpretStageReturn.
    return;
  }
  const rejected = wasProposalRejected({ bundle: state.bundle, slide: state.index, utterance: raw });
  if (decision.retract) {
    showDirectorProposal({ retract: true, spec: null, utterance: raw }, decision.reason);
    return;
  }
  if (decision.spec && (decision.action === "auto" || decision.action === "propose")) {
    const taste = tasteFor({ bundle: state.bundle, type: decision.spec.type });
    if (decision.action === "propose" && taste.suppressed && decision.kind !== "correction") {
      setDirectorStatus("أخفيت اقتراحاً من هذا النمط لأنك رفضته مراراً. «نسيان تفضيلات الأسلوب» يعيده.");
      return;
    }
    if (decision.action === "auto" && taste.quieter) decision.action = "propose";
    if (rejected) {
      setDirectorStatus("تم تجاوز اقتراح تجاهلته سابقاً على هذه الشريحة. يمكنك مسح التجاهلات.");
      return;
    }
    const proposal = { spec: decision.spec, utterance: decision.utterance || raw, slide: state.index, at: Date.now() };
    if (decision.action === "auto") {
      if (revealAndRecord(proposal, { automatic: true })) timed("scene");
      else { showDirectorProposal(proposal, decision.reason || "راجع المشهد قبل إظهاره."); timed("proposal"); }
    } else {
      showDirectorProposal(proposal, decision.reason || (decision.kind === "stat"
        ? "التقطتُ إحصائية — تأكد من الرقم قبل العرض."
        : "اقتراح من حديثك كما نطقته؛ راجعه قبل إظهاره."));
      timed("proposal");
    }
    return;
  }
  if (decision.action === "observe") {
    setDirectorStatus("وضع الظل: اكتُشف " + decision.kind + " دون تغيير شاشة الطلبة.");
    return;
  }
  // No local scene: explain what was noticed, then try the approved-scene memory.
  if (decision.kind === "question") postPollDraft(raw);
  const names = { story: "بداية قصة أو استطراد", compare: "فرصة مقارنة تعليمية", question: "سؤال موجه للطلبة",
    concept: "تعريف مفهوم", example: "مثال", timeline: "تسلسل زمني" };
  const noticed = decision.opportunity || decision.kind;
  if (noticed && names[noticed]) setDirectorStatus("التقطت " + names[noticed] + " — لم أعرض حقائق غير مؤكدة.");
  if (rejected || context.mode === "shadow") return;
  const saved = recallScene({ bundle: state.bundle, slide: state.index, utterance: raw });
  if (saved) {
    showDirectorProposal({ spec: saved.spec, utterance: raw, fromMemory: true },
      noticed ? "مشهد محفوظ — لا يحتاج API." : "مشهد محفوظ سابقاً — بلا تكلفة API. أكد ظهوره أمام الطلبة.");
    return;
  }
}
function renderVoiceHealth() {
  const element = document.getElementById("director-voice-health");
  const health = lastVoiceHealth;
  if (!element || !health) return;
  const latency = meter.summary();
  element.hidden = !health.finalSegments && !health.errors && !health.restarts && !latency.count;
  const pieces = ["نتائج نهائية: " + health.finalSegments];
  if (health.engine && health.engine !== "unknown" && health.engine !== "pending")
    pieces.push(health.engine === "local" ? "التعرف على الجهاز" : "التعرف عبر خدمة المتصفح" +
      (health.localStatus && health.localStatus !== "available" ? " (المحلي: " + health.localStatus + ")" : ""));
  if (health.interimToFinalMs !== null) pieces.push("أول معاينة ← النص النهائي: " + Math.round(health.interimToFinalMs) + "ms");
  if (latency.count) {
    pieces.push("إلى ظهور المشهد/الاقتراح بعد النص النهائي: وسيط " + Math.round(latency.localP50) + "ms، 95٪ " + Math.round(latency.localP95) + "ms");
    if (latency.totalP50 !== null) pieces.push("من أول معاينة: وسيط " + Math.round(latency.totalP50) + "ms (ن=" + latency.count + ")");
  }
  if (health.errors) pieces.push("أخطاء المتصفح: " + health.errors);
  if (health.restarts) pieces.push("إعادة الاستماع: " + health.restarts);
  element.textContent = pieces.join(" · ") + " (من أول نص مسموع، لا من موجة الصوت ولا يشمل مخزن المايك)";
}
function setupDirector() {
  const speech = createSpeechDirector({
    // Inside the Mac app the browser's recogniser has no service behind it: listen natively instead.
    Recognition: DESKTOP && window.alfaDesktop.speech ? desktopRecognition(window.alfaDesktop.speech) : undefined,
    onUtterance: receiveDirectorSpeech,
    onStatus: (message) => {
      setDirectorStatus(message);
      const mic = document.getElementById("voice-toggle");
      if (mic) {
        const on = /^يستمع|^معلّق/.test(message);
        if (on || /متوقف|not-allowed|audio-capture|تعذر|لا يدعم/.test(message)) {
          mic.setAttribute("aria-pressed", String(on));
          mic.textContent = on ? "🎙 يستمع…" : "🎙 استمع";
        }
        mic.title = message;
      }
    },
    onDiagnostics: (health) => { lastVoiceHealth = health; renderVoiceHealth(); },
    onStableInterim: (transcript) => {
      // Only reversible navigation commands may act before the final transcript arrives.
      const kind = interpretStageReturn(transcript);
      if (!kind || !(directorRuntime.activeOverlay || returnStack.active())) return;
      directorRuntime.interimReturn = { at: Date.now(), kind };
      clearDirectorProposal();
      if (kind === "return-level") backOneLevel(); else goMain();
      setDirectorStatus("فُهمت العودة من المعاينة المستقرة قبل اكتمال الجملة.");
    },
    onInterim: (transcript) => {
      const preview = document.getElementById("director-last");
      if (preview) preview.textContent = "أسمع الآن: " + transcript;
    }
  });
  directorRuntime.speech = speech;
  navigator.mediaDevices?.addEventListener?.("devicechange", () => speech.deviceChanged());
  // Nothing reaches the students without the lecturer: the director starts in the approve-everything mode, and an
  // automatic mode applies only if the lecturer chose it before (remembered on this device, never assumed).
  const modeSelect = document.getElementById("director-mode");
  try { const saved = localStorage.getItem("alfa.directorMode"); if (saved && [...modeSelect.options].some((o) => o.value === saved)) modeSelect.value = saved; else modeSelect.value = "balanced"; } catch { modeSelect.value = "balanced"; }
  modeSelect.addEventListener("change", () => { try { localStorage.setItem("alfa.directorMode", modeSelect.value); } catch { /* optional */ } });
  const start = document.getElementById("director-start");
  const stop = document.getElementById("director-stop");
  start.onclick = () => { semanticChecked = 0; void ensureSemanticMatching(); speech.start(); };
  stop.onclick = () => speech.stop();
  const mic = document.getElementById("voice-toggle");
  if (mic) mic.onclick = () => (mic.getAttribute("aria-pressed") === "true" ? stop : start).click();
  document.getElementById("slide-hint-go").onclick = () => { const n = slideHintTarget; hideSlideHint(); if (n) go(n); };
  document.getElementById("slide-hint-dismiss").onclick = hideSlideHint;
  document.getElementById("director-accept").onclick = () => {
    const pending = directorRuntime.pending;
    if (pending?.retract) { clearDirectorProposal(); backOneLevel(); setDirectorStatus("أُخفي المشهد بعد تراجعك عن المعلومة."); return; }
    if (pending && !revealAndRecord(pending)) setDirectorStatus("المشهد انتهت صلاحيته أو يوجد فيديو نشط.");
    else if (pending?.spec) { recordDecision({ bundle: state.bundle, type: pending.spec.type, approved: true,
      fingerprint: fingerprint(pending.utterance) }); refreshTasteLine(); }
  };
  document.getElementById("director-reject").onclick = () => {
    const proposal = directorRuntime.pending;
    const saved = proposal && rememberRejectedProposal({
      bundle: state.bundle, slide: proposal.slide, utterance: proposal.utterance
    });
    if (proposal?.spec) {
      sessionLog.declined({ slide: proposal.slide, type: proposal.spec.type });
      recorder?.declined({ slide: proposal.slide, type: proposal.spec.type });
      recordDecision({ bundle: state.bundle, type: proposal.spec.type, approved: false,
        fingerprint: fingerprint(proposal.utterance) });
      refreshTasteLine();
    }
    clearDirectorProposal();
    setDirectorStatus(saved ? "تم تجاهل الاقتراح وتذكّر القرار محلياً لهذه الشريحة (14 يوماً)." : "تم تجاهل الاقتراح لهذه المرة.");
  };
  document.getElementById("director-forget-dismissals").onclick = () => {
    const cleared = clearRejectedProposals(state.bundle);
    setDirectorStatus(cleared ? "تم مسح التجاهلات المحفوظة لهذه المحاضرة." : "تعذر مسح التجاهلات من المتصفح.");
  };
  document.getElementById("director-memory-sync").onclick = syncApprovedScenes;
  document.getElementById("director-clear-taste").onclick = () => {
    setDirectorStatus(clearTaste(null) ? "نُسيت تفضيلات الأسلوب المتعلمة." : "تعذر مسح التفضيلات.");
    refreshTasteLine();
  };
  const eraseOnServer = async (path) => {
    const token = directorAdminToken();
    if (!token) return "المحلي فقط (لم يُدخل رمز المحاضر)";
    try {
      const r = await fetch(path, { method: "DELETE", headers: { "X-Admin-Token": token } });
      return r.ok ? "والخادم" : "تعذر مسح نسخة الخادم";
    } catch { return "تعذر الاتصال بالخادم"; }
  };
  document.getElementById("director-clear-scenes").onclick = async () => {
    const local = clearSceneMemory(state.bundle);
    const where = await eraseOnServer("/api/memory/" + encodeURIComponent(state.bundle));
    setDirectorStatus((local ? "مُسحت مشاهد هذه المحاضرة من المتصفح " : "تعذر المسح المحلي ") + where + ".");
  };
  document.getElementById("director-clear-all-scenes").onclick = async () => {
    if (!confirm("مسح كل المشاهد المعتمدة لكل المحاضرات؟")) return;
    const local = clearSceneMemory(null);
    const where = await eraseOnServer("/api/memory/library");
    setDirectorStatus((local ? "مُسحت كل المشاهد من المتصفح " : "تعذر المسح المحلي ") + where + ".");
  };
  refreshTasteLine();
  document.getElementById("director-admin-token")?.addEventListener("change", () => {
    if (directorAdminToken()) void syncApprovedScenes();
  });
  // The lecturer never types the token: this machine's own page receives it from the local server (never from a phone or tunnel).
  void (async () => {
    if (!sessionStorage.getItem("alfa-admin-token")) {
      try {
        const r = await fetch("/api/local-token", { cache: "no-store" });
        if (r.ok) sessionStorage.setItem("alfa-admin-token", (await r.json()).token);
      } catch { /* the token box (dev) or Terminal token still works */ }
    }
    if (directorAdminToken()) void syncApprovedScenes();
  })();
  setDirectorStatus("مكتبة المشاهد المعتمدة لهذه المحاضرة: " +
    countSavedScenes(state.bundle) + " — الاقتراحات المتجاهلة: " +
    countRejectedProposals(state.bundle) + " — الاستماع متوقف.");
  const testRun = document.getElementById("director-test-run");
  if (testRun) testRun.onclick = () => receiveDirectorSpeech(document.getElementById("director-test-text").value);
}

function clearPollScreen() {
  document.querySelectorAll(".vote-projection").forEach((element) => element.remove());
}
function renderPollScreen(data) {
  const before = snapshotPollScreen(); // presentation only: the race animates from what was on screen
  clearPollScreen();
  if (!data?.visible || !data.url) return;
  const root = document.getElementById("stage");
  if (!root) return;
  const overlay = document.createElement("section");
  overlay.className = "info-layer vote-projection";
  const heading = document.createElement("h2");
  heading.textContent = data.active?.question || "شارك في التصويت";
  overlay.append(heading);
  const qrBlock = document.createElement("div");
  qrBlock.className = "vote-qr";
  if (typeof qrcode === "function") {
    const qr = qrcode(0, "M");
    qr.addData(data.url);
    qr.make();
    qrBlock.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 1 });
  }
  const url = document.createElement("p");
  url.className = "vote-url";
  url.textContent = data.url;
  qrBlock.append(url);
  overlay.append(qrBlock);
  if (data.active?.reveal && data.active?.kind === "words" && Array.isArray(data.active.words)) {
    const cloud = document.createElement("div");
    cloud.className = "vote-wordcloud";
    const max = Math.max(1, ...data.active.words.map((w) => Number(w.count) || 0));
    for (const w of data.active.words.slice(0, 40)) {
      const span = document.createElement("span");
      span.textContent = String(w.word).slice(0, 24); // student text is only ever textContent
      span.style.fontSize = (0.9 + 2.4 * ((Number(w.count) || 0) / max)).toFixed(2) + "em";
      cloud.append(span);
    }
    overlay.append(cloud);
  } else if (data.active?.reveal && Array.isArray(data.active?.counts)) {
    const counts = data.active.counts;
    const total = counts.reduce((a, b) => a + b, 0);
    const bars = document.createElement("div");
    bars.className = "vote-live-results";
    data.active.options.forEach((option, index) => {
      const percentage = total ? Math.round(100 * (counts[index] || 0) / total) : 0;
      const label = document.createElement("p");
      label.textContent = String(option) + " — " + percentage + "%";
      const bar = document.createElement("div");
      bar.className = "vote-result-bar";
      const fill = document.createElement("span");
      fill.style.width = percentage + "%";
      bar.append(fill);
      bars.append(label, bar);
    });
    overlay.append(bars);
  }
  root.append(overlay);
  animatePollScreen(overlay, data, before);
}
// The question inbox ranks questions about the slide on screen higher, so it needs to know which one that is.
function postSlideToVoteFrame() {
  try { document.getElementById("vote-iframe")?.contentWindow?.postMessage({ alfaSlideContext: { slide: state.index } }, location.origin); } catch {}
}
function postPollDraft(question) {
  directorRuntime.questionDraft = String(question || "").slice(0, 200);
  const frame = document.getElementById("vote-iframe");
  if (!frame?.contentWindow) return;
  frame.contentWindow.postMessage({ alfaQuestionDraft: directorRuntime.questionDraft }, location.origin);
}

function receiveVoteAdminMessage(event) {
  if (role !== "presenter" || event.origin !== location.origin) return;
  const iframe = document.getElementById("vote-iframe");
  if (!iframe || event.source !== iframe.contentWindow) return;
  const data = event.data;
  if (data?.alfaPulseProject && typeof data.alfaPulseProject === "object") {
    let currentCode=null;
    try {currentCode=new URL(pollScreen.url).searchParams.get("s");}catch{}
    if(currentCode && data.alfaPulseProject.code===currentCode)
      cognitive?.showPulseComparison(data.alfaPulseProject);
    return;
  }
  if (data?.alfaPulseSummary && typeof data.alfaPulseSummary === "object") {
    let currentCode = null;
    try { currentCode = new URL(pollScreen.url).searchParams.get("s"); } catch {}
    if (currentCode && data.alfaPulseSummary.code === currentCode) cognitive?.addPollSummary(data.alfaPulseSummary);
    return;
  }
  if (data?.alfaScenarioPollReady === true) { document.getElementById("project-poll")?.click(); return; }
  if (data?.alfaVoicePollResult) {
    const { action, ok, note } = data.alfaVoicePollResult;
    setDirectorStatus(String(note || (ok ? "تم." : "تعذّر تنفيذ الأمر.")).slice(0, 160));
    if (ok && (action === "poll-open" || action === "poll-reveal") && !pollScreen.visible) setTimeout(() => document.getElementById("project-poll")?.click(), 700);
    return;
  }
  if (!data || data.alfaVoting !== "status") return;
  let url;
  try { url = new URL(data.url); } catch { return; }
  if (url.pathname !== "/vote.html" || !/^[A-Z2-9]{6}$/.test(url.searchParams.get("s") || "")) return;
  pollScreen.url = url.href;
  pollScreen.active = data.active || null;
  if (pollScreen.visible) {
    renderPollScreen(pollScreen);
    send({ type: "poll-projection", data: pollScreen });
  }
}

function renderLayer(spec) {
  if (role === "presenter" && cognitiveProjection) {
    cognitiveProjection = null;
    send({ type: "cognitive", data: null, index: state.index, step: state.step });
  }
  const stage = document.getElementById("stage");
  if (!stage) return;
  stage.querySelectorAll(".info-layer").forEach((el) => el.remove());
  const layer = document.createElement("div");
  layer.className = "info-layer";
  layer.innerHTML = renderInfographic(spec);
  markTransition(layer, spec); // presentation only: the world family picks the entrance (style.css)
  stage.appendChild(layer);
}

function applyRemote(message) {
  if (!sameLecture(message, state.bundle)) return;
  if (message.type === "slide") {
    if (!Number.isInteger(message.index) || message.index < 1 || message.index > state.count) return;
    state.main = message.main;
    const wanted = Number.isInteger(message.step) ? message.step : 0;
    if (message.index !== state.index) showSlide(message.index, wanted);
    else if (wanted !== state.step) setStep(wanted, { broadcast: false });
    return;
  }
  if (message.type === "step") {
    if (message.index === state.index && Number.isInteger(message.step)) setStep(message.step, { broadcast: false });
    return;
  }
  if (message.type === "blackout") { applyBlackout(message.on === true); return; }
  if (message.type === "restore") {
    if (!Number.isInteger(message.index) || message.index < 1 || message.index > state.count) return;
    if (typeof message.blackout === "boolean") applyBlackout(message.blackout);
    state.main = message.main;
    const wanted = Number.isInteger(message.step) ? message.step : 0;
    if (message.index !== state.index) showSlide(message.index, wanted);
    else if (wanted !== state.step) setStep(wanted, { broadcast: false });
    hideInfographic(false);
    if (message.infographic) { try { renderLayer(message.infographic); } catch {} }
    renderPollScreen(message.poll);
    renderCognitiveProjection(document.getElementById("stage"),
      validCognitivePacket(message.cognitive, { bundle: state.bundle, index: state.index, step: state.step }) ? message.cognitive : null);
    if (Array.isArray(message.videos) && message.videos.length === videoEls.length &&
        message.videos.every((item) => item && validMediaTime(item.time) && typeof item.playing === "boolean")) {
      message.videos.forEach((item, i) => {
        const el = videoEls[i];
        el.pause();
        adjustAudienceMediaTime(el, item.time, true);
        if (item.playing) playAudienceMedia(el);
      });
    }
    return;
  }
  if (message.type === "snapshot") {
    if (message.requestId !== audienceRequestId) return; // Do not disturb other audience tabs.
    if (typeof message.blackout === "boolean") applyBlackout(message.blackout);
    if (!Number.isInteger(message.index) || message.index < 1 || message.index > state.count) return;
    state.main = message.main;
    const wanted = Number.isInteger(message.step) ? message.step : 0;
    if (message.index !== state.index) showSlide(message.index, wanted);
    else if (wanted !== state.step) setStep(wanted, { broadcast: false });
    if (!validSnapshot(message, state.bundle, videoEls.length)) return;
    renderCognitiveProjection(document.getElementById("stage"),
      validCognitivePacket(message.cognitive, { bundle: state.bundle, index: state.index, step: state.step }) ? message.cognitive : null);
    message.videos.forEach((item, i) => {
      const el = videoEls[i];
      if (!item.playing) el.pause();
      adjustAudienceMediaTime(el, item.time, true);
      if (item.playing) {
        for (const other of videoEls) if (other !== el) other.pause();
        playAudienceMedia(el);
      }
    });
    return;
  }
  if (message.type === "cognitive") {
    if (message.index === state.index && message.step === state.step) renderCognitiveProjection(document.getElementById("stage"),
      message.data === null ? null : validCognitivePacket(message.data, { bundle: state.bundle, index: state.index, step: state.step }) ? message.data : null);
    return;
  }
  if (message.type === "infographic") {
    renderCognitiveProjection(document.getElementById("stage"), null);
    hideInfographic(false);
    renderLayer(message.spec);
  }
  if (message.type === "infographic-hide") hideInfographic(false);
  if (message.type === "poll-projection") { if (message.data?.visible) renderCognitiveProjection(document.getElementById("stage"), null); renderPollScreen(message.data); }
  if (message.type === "video") {
    if (!validVideoPacket(message, state.bundle, state.index, videoEls.length)) return;
    const target = videoEls[message.clip];
    if (message.action === "play") {
      renderCognitiveProjection(document.getElementById("stage"), null);
      for (const el of videoEls) if (el !== target) el.pause();
      adjustAudienceMediaTime(target, message.time);
      playAudienceMedia(target);
    }
    if (message.action === "pause" || message.action === "ended") {
      target.pause();
      adjustAudienceMediaTime(target, message.time, true);
    }
    if (message.action === "seek") adjustAudienceMediaTime(target, message.time, true);
    if (message.action === "progress" && !target.paused && !target.seeking) {
      adjustAudienceMediaTime(target, message.time);
    }
  }
}

function setupKeys() {
  // Did focus arrive by Tab (a keyboard user) rather than by a click?
  let keyboardFocus = false;
  document.addEventListener("pointerdown", () => { keyboardFocus = false; }, true);
  document.addEventListener("keydown", (event) => { if (event.key === "Tab") keyboardFocus = true; }, true);
  document.addEventListener("keydown", (event) => {
    if (role !== "presenter") return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("input,textarea,select,[contenteditable=true]")) return;
    // A keyboard user who reached a button, drawer heading or link with Tab activates it with Space/Enter.
    // After a mouse click, a clicker's Space still turns the slide (the button is blurred below).
    if (keyboardFocus && (event.key === " " || event.key === "Enter") && target instanceof HTMLElement &&
        target.matches("button, summary, a[href]")) return;
    if (target instanceof HTMLButtonElement) target.blur();
    switch (event.key) {
      case "ArrowRight":
      case "PageDown":
      case " ":
        event.preventDefault();
        advance();
        break;
      case "ArrowLeft":
      case "PageUp":
        event.preventDefault();
        retreat();
        break;
      case "Home":
        go(1);
        break;
      case "e":
      case "E":
      case "Escape":
        goMain();
        break;
      case "v":
      case "V":
        toggleVideo();
        break;
      case "b":
      case "B":
      case ".":
        toggleBlackout();
        break;
      default:
        break;
    }
  });
}

function plannedKey() { return "alfa-planned-minutes:" + state.bundle; }
function setupPlannedClock() {
  const select = document.getElementById("planned-minutes");
  if (!select) return;
  for (const m of PLANNED_CHOICES) select.append(Object.assign(document.createElement("option"), {
    value: String(m), textContent: m ? "مخطط " + m + " د" : "بلا وقت مخطط" }));
  try { select.value = localStorage.getItem(plannedKey()) || "0"; } catch {}
  select.onchange = () => { try { localStorage.setItem(plannedKey(), select.value); } catch {} };
}
function setupLiveStatus() {
  const details = document.getElementById("live-status");
  if (!details) return;
  document.getElementById("live-prev").onclick = () => retreat();
  document.getElementById("live-next").onclick = () => advance();
  document.getElementById("live-close").onclick = () => { details.open = false; details.querySelector("summary").focus(); };
  details.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.stopPropagation(); details.open = false; details.querySelector("summary").focus(); }
  });
  updateLiveStatus();
}
function updateLiveStatus(info = clockState(Date.now() - clockStart, Number(document.getElementById("planned-minutes")?.value || 0))) {
  const slide = document.getElementById("live-slide");
  if (!slide) return;
  slide.textContent = state.index + "/" + state.count;
  document.getElementById("live-clock").textContent = info.label;
  document.getElementById("live-phase").textContent = info.hint || "العرض جارٍ";
  document.getElementById("live-prev").disabled = state.index <= 1 && state.step <= 0;
  document.getElementById("live-next").disabled = state.index >= state.count && state.step >= lastStep(state.slides[state.index - 1]);
}
function setupClock() {
  setInterval(() => {
    const el = document.getElementById("clock");
    if (!el) return;
    const wall = document.getElementById("wallclock");
    if (wall) wall.textContent = new Date().toLocaleTimeString("ar-KW-u-nu-latn", { hour: "numeric", minute: "2-digit" });
    if (showWindow?.closed) { showWindow = null; const end = document.getElementById("end-show"); if (end) end.hidden = true; }
    const planned = Number(document.getElementById("planned-minutes")?.value || 0);
    const info = clockState(Date.now() - clockStart, planned);
    updateLiveStatus(info);
    el.textContent = info.label;
    const hint = document.getElementById("clock-hint");
    if (hint) { hint.textContent = info.hint; hint.dataset.phase = info.phase; }
    const fill = document.getElementById("clock-fill");
    if (fill) { fill.style.width = Math.round(info.ratio * 100) + "%"; fill.dataset.phase = info.phase; }
  }, 1000);
}

async function boot() {
  const current = await fetch("/bundles/current.json").then((r) => r.json()).catch(() => null);
  // A lecture id is a plain folder name (the shape every other module already enforces). Anything else in the
  // link (quotes, "#", "../") is ignored, so a crafted link cannot inject markup or point fetches elsewhere.
  const validBundle = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{4,64}$/.test(value);
  const asked = params.get("bundle");
  state.bundle = validBundle(asked) ? asked : validBundle(current?.id) ? current.id : null;
  if (!state.bundle) {
    if (role === "presenter") {
      app.replaceChildren();
      mountImportPanel(app, { empty: true });
    } else {
      app.textContent = "لا توجد محاضرة مفتوحة بعد.";
    }
    return;
  }
  if (role === "presenter") {
    sessionLog = createSessionLog({ bundle: state.bundle });
    addEventListener("pagehide", () => sessionLog.end());
  }
  const manifest = await fetch(role === "audience" ? `/api/show/audience-manifest/${state.bundle}` : `/bundles/${state.bundle}/manifest.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!manifest || !Array.isArray(manifest.slides) || !manifest.slides.length) {
    // An old link or a reopened students' tab can name a lecture that was deleted: say so instead of "loading" forever.
    const note = Object.assign(document.createElement("p"), { className: "error", textContent: role === "presenter"
      ? "تعذر فتح هذه المحاضرة؛ ربما حُذفت أو لم يكتمل تحويلها."
      : "تعذر فتح هذه المحاضرة على شاشة الطلبة. افتحها من جديد من صفحة المحاضر (زر «فتح نافذة الطلبة»)." });
    note.setAttribute("role", "alert");
    app.replaceChildren(note);
    if (role === "presenter") {
      if (validBundle(current?.id) && current.id !== state.bundle) {
        note.append(" ", Object.assign(document.createElement("a"), { href: "/#presenter", textContent: "افتح المحاضرة الحالية" }));
      }
      mountImportPanel(app, { empty: true });
    }
    return;
  }
  state.manifest = manifest;
  state.slides = manifest.slides;
  state.count = manifest.slideCount;
  state.aspect = manifest.aspect;
  // An earlier lecture may be viewed in a separate lecturer-only window,
  // without changing the running classroom deck or its return stack.
  const startAt = Number(params.get("start"));
  if (role === "presenter" && Number.isSafeInteger(startAt) && startAt >= 1 && startAt <= state.count) {
    state.index = startAt;
    state.main = startAt;
  }

  // Install listeners before the first hello to avoid missing a fast snapshot reply.
  channel.onmessage = (event) => {
    const message = event.data;
    if (!sameLecture(message, state.bundle)) return;
    if (role === "presenter" && message.type === "hello") {
      broadcastSnapshot(message.requestId); // Targeted late-join playback state.
      return;
    }
    if (role === "presenter" && message.type === "audience-media-issue" &&
        message.index === state.index && typeof message.issue === "string") {
      setDirectorStatus("شاشة الطلبة: " + message.issue.slice(0, 150));
      return;
    }
    if (role === "audience" && message.type === "ping" && typeof message.nonce === "string" && /^[a-f0-9]{12}$/.test(message.nonce)) {
      send({ type: "pong", nonce: message.nonce });
      return;
    }
    if (role === "notes") { followForNotes(message); return; }
    if (role === "audience" && !RELAY) applyRemote(message);
  };
  if (role === "audience") {
    const toggleFullscreen = () => {
      if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
      else document.documentElement.requestFullscreen?.().catch(() => {});
    };
    document.addEventListener("keydown", (event) => { if (event.key === "f" || event.key === "F") toggleFullscreen(); });
    document.addEventListener("dblclick", toggleFullscreen);
    renderAudience();
    if (RELAY) {
      connectViewer({ role: "audience", apply: (m) => {
        // The lecturer switched lectures: follow to the new one, with the engine's state.
        if (m.bundle && m.bundle !== state.bundle) { location.replace(`/?bundle=${encodeURIComponent(m.bundle)}&relay=1#audience`); return; }
        applyRemote(m);
      }, onEnd: () => applyBlackout(true) });
    } else send({ type: "hello", requestId: audienceRequestId });
  } else if (role === "notes") {
    renderNotesView();
    if (RELAY) connectViewer({ role: "notes", apply: followForNotes });
    else send({ type: "hello", requestId: "0000000000000000" });
  } else {
    renderPresenter();
    window.addEventListener("message", receiveVoteAdminMessage);
    setupKeys();
    setupClock();
    send({ type: "slide", index: state.index, step: state.step, main: state.main });
    publisher?.publish(stageRestorePacket());
    setupShowControls();
  }
}

boot();
