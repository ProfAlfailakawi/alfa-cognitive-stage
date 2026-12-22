// ALFA for Mac: a native host that owns the screens. It runs (or reuses) the local ALFA server,
// keeps the lecturer's console on the Mac's own screen, and puts the students' screen on the projector
// as a borderless window the size of that display. What the students see comes from the Presentation
// Engine in the server (versioned snapshots, never notes), so the console can also be Chrome (for voice).
"use strict";
const { app, BrowserWindow, ipcMain, screen, session, shell, dialog, Menu, Tray, nativeImage, powerSaveBlocker } = require("electron");
const { spawn, execFile } = require("node:child_process");
const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const dm = require("./display-manager.cjs");
const mirroring = require("./mirroring.cjs");
const { createSpeech } = require("./speech.cjs");
const { statusView, statusIcon } = require("./live-status.cjs");

const isMac = process.platform === "darwin";
const state = {
  root: null, base: null, server: null, owned: false,
  consoleWin: null, audienceWin: null, notesWin: null,
  audienceDisplayId: null, showing: false, bundle: null, quitting: false, hostReq: null,
  unmirrored: null, starting: null, swappedFrom: null, awake: null, placeTimer: null,
};
const log = (...a) => { if (process.env.ALFA_DESKTOP_LOG !== "0") console.log("[alfa-desktop]", ...a); };

// ---------- where ALFA lives ----------
function configFile() { return path.join(app.getPath("userData"), "alfa-desktop.json"); }
function readConfig() { try { return JSON.parse(fs.readFileSync(configFile(), "utf8")); } catch { return {}; } }
function writeConfig(patch) {
  const next = { ...readConfig(), ...patch };
  try { fs.mkdirSync(path.dirname(configFile()), { recursive: true }); fs.writeFileSync(configFile(), JSON.stringify(next, null, 2)); } catch (e) { log("config not saved:", e.message); }
  return next;
}
const isAlfaRoot = (dir) => { try { return fs.statSync(path.join(dir, "server", "server.mjs")).isFile(); } catch { return false; } };
async function findRoot() {
  const candidates = [process.env.ALFA_ROOT, app.isPackaged ? null : path.resolve(__dirname, ".."), readConfig().root,
    path.join(app.getPath("downloads"), "ALFA-cognitive-stage"), path.join(app.getPath("home"), "ALFA-cognitive-stage")].filter(Boolean);
  for (const dir of candidates) if (isAlfaRoot(dir)) return dir;
  const pick = await dialog.showOpenDialog({ title: "اختر مجلد ALFA", message: "اختر المجلد الذي فيه Start ALFA.command", properties: ["openDirectory"] });
  const dir = pick.filePaths?.[0];
  if (dir && isAlfaRoot(dir)) { writeConfig({ root: dir }); return dir; }
  return null;
}

// ---------- the local server: reuse a running ALFA, or start our own on a free port ----------
function getJson(url, timeout = 1200) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (res) => {
      let body = ""; res.setEncoding("utf8");
      res.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on("timeout", () => req.destroy()); req.on("error", () => resolve(null));
  });
}
const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
  s.listen(port, "127.0.0.1");
});
// The same environment Start ALFA.command prepares: the import tools' Python and the usual tool folders
// (an app opened from Finder does not inherit the terminal's PATH).
function serverEnv(root, port) {
  const venv = path.join(root, ".venv", "bin", "python");
  return { ...process.env, ELECTRON_RUN_AS_NODE: "1", PORT: String(port),
    PATH: ["/opt/homebrew/bin", "/usr/local/bin", "/Applications/LibreOffice.app/Contents/MacOS", process.env.PATH || "/usr/bin:/bin"].join(":"),
    ...(fs.existsSync(venv) && !process.env.ALFA_PYTHON ? { ALFA_PYTHON: venv } : {}) };
}
async function startServer(root) {
  const preferred = Number(process.env.ALFA_PORT) || 4173;
  for (let port = preferred; port < preferred + 20; port++) {
    const existing = await getJson(`http://127.0.0.1:${port}/api/show/status`);
    if (existing?.alfa) { log("reusing ALFA already running on", port); return { base: `http://127.0.0.1:${port}`, child: null }; }
    if (!(await portFree(port))) continue; // someone else's program: leave it alone
    const child = spawn(process.execPath, [path.join(root, "server", "server.mjs")], {
      cwd: root, env: serverEnv(root, port), stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.on("data", (d) => log("server:", String(d).trim().slice(0, 300)));
    const ok = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 15000);
      child.stdout.on("data", (d) => { if (/localhost:\d+/.test(String(d))) { clearTimeout(timer); resolve(true); } });
      child.once("exit", () => { clearTimeout(timer); resolve(false); });
    });
    if (ok) { log("server started on", port); return { base: `http://127.0.0.1:${port}`, child }; }
    try { child.kill(); } catch {}
  }
  throw new Error("تعذر تشغيل خادم ALFA المحلي");
}

// ---------- windows ----------
const secure = (extra = {}) => ({ contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false, ...extra });
const TEST = process.env.ALFA_DESKTOP_TEST === "1";
let statusTray = null, statusTimer = null, statusGeneration = 0, lastStatus = "";

function stopLiveStatus() {
  statusGeneration++;
  clearInterval(statusTimer); statusTimer = null;
  if (statusTray && !statusTray.isDestroyed()) statusTray.destroy();
  statusTray = null; lastStatus = "";
}
function startLiveStatus() {
  if ((TEST && process.env.ALFA_DESKTOP_TEST_TRAY !== "1") || statusTray || (!isMac && process.platform !== "win32")) return;
  statusTray = new Tray(statusIcon(nativeImage, isMac));
  const generation = ++statusGeneration;
  let reading = false;
  const refresh = async () => {
    if (reading || generation !== statusGeneration) return;
    reading = true;
    const status = await getJson(state.base + "/api/show/status");
    reading = false;
    if (generation !== statusGeneration || !statusTray) return;
    const visible = Boolean(state.audienceWin && !state.audienceWin.isDestroyed() && state.audienceWin.isVisible());
    const view = statusView(state.showing, visible, status);
    if (!view) { stopLiveStatus(); return; }
    if (lastStatus === view.title) return;
    lastStatus = view.title;
    statusTray.setToolTip("ALFA · " + view.title);
    if (isMac) statusTray.setTitle(view.compact);
    statusTray.setContextMenu(Menu.buildFromTemplate([
      { label: view.title, enabled: false },
      { type: "separator" },
      { label: "فتح لوحة المحاضر", click: () => { state.consoleWin?.show(); state.consoleWin?.focus(); } },
      { label: "إنهاء العرض", click: () => endShow() },
    ]));
  };
  void refresh();
  statusTimer = setInterval(refresh, 2000);
}
// Tests can describe a room (two or three screens, hot-plug) that the CI machine does not have.
function displays() { return (TEST && globalThis.__alfaFakeDisplays) || screen.getAllDisplays(); }
function consoleDisplay() {
  const fake = TEST && globalThis.__alfaFakeDisplays;
  // After "swap displays" the console sits where the students' screen was, for as long as that display exists.
  const swapped = state.swappedFrom !== null ? dm.locate(displays(), state.swappedFrom) : null;
  if (swapped) return swapped;
  return dm.chooseConsoleDisplay(displays(), fake ? fake[0]?.id : screen.getPrimaryDisplay().id);
}
function notifyConsole(payload) {
  for (const win of [state.consoleWin, state.notesWin]) if (win && !win.isDestroyed()) win.webContents.send("alfa:display-event", payload);
}
function displayList() { return dm.describeDisplays(displays(), { consoleId: consoleDisplay()?.id }); }

function createConsole() {
  const d = consoleDisplay();
  const wa = d.workArea || d.bounds;
  state.consoleWin = new BrowserWindow({
    x: wa.x, y: wa.y, width: wa.width, height: wa.height, minWidth: 900, minHeight: 600, show: false,
    title: "ALFA — لوحة المحاضر", backgroundColor: "#0c171b",
    webPreferences: secure({ preload: path.join(__dirname, "preload.cjs") }),
  });
  state.consoleWin.loadURL(`${state.base}/?desktop=1#presenter`);
  state.consoleWin.once("ready-to-show", () => { state.consoleWin.maximize(); state.consoleWin.show(); });
  state.consoleWin.on("closed", () => { state.consoleWin = null; if (!state.quitting) app.quit(); });
}

// The students' window covers its whole display above the menu bar and the Dock, whichever app is in front.
// (Full-screen modes hide the menu bar only while ALFA is the active app, so a click in Chrome brought it back.)
function placeAudience(display) {
  const win = state.audienceWin;
  if (!win || win.isDestroyed() || !display) return;
  win.setBounds(display.bounds);
  if (TEST) return; // a test must not take over the developer's screen
  win.setAlwaysOnTop(true, "screen-saver");
  if (isMac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  // macOS may move a window while displays are being rearranged: look again, and correct it.
  clearTimeout(state.placeTimer);
  let looks = 0;
  const verify = () => {
    const target = dm.locate(displays(), state.audienceDisplayId);
    if (!state.showing || win.isDestroyed() || !target) return;
    if (!dm.covers(win.getBounds(), target.bounds)) { log("students' window moved; placing it again"); win.setBounds(target.bounds); }
    if (++looks < 5) state.placeTimer = setTimeout(verify, 600);
  };
  state.placeTimer = setTimeout(verify, 300);
}
function placeConsole(display) {
  const win = state.consoleWin;
  if (!win || win.isDestroyed() || !display) return;
  if (win.isFullScreen()) win.setFullScreen(false);
  win.setBounds(display.workArea || display.bounds);
}

function openAudience(display) {
  state.audienceDisplayId = display.id;
  state.showing = true;
  if (state.awake === null) state.awake = powerSaveBlocker.start("prevent-display-sleep"); // no screen saver mid-lecture
  if (!state.audienceWin || state.audienceWin.isDestroyed()) {
    state.audienceWin = new BrowserWindow({
      ...display.bounds, show: false, frame: false, closable: false, minimizable: false, maximizable: false,
      fullscreenable: true, hasShadow: false, roundedCorners: false, enableLargerThanScreen: true, skipTaskbar: true,
      backgroundColor: "#000000", title: "ALFA — شاشة الطلبة",
      webPreferences: secure({ backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required" }),
    });
    const q = state.bundle ? `bundle=${encodeURIComponent(state.bundle)}&relay=1` : "relay=1";
    state.audienceWin.loadURL(`${state.base}/?${q}#audience`);
    state.audienceWin.webContents.on("render-process-gone", () => { if (state.showing) setTimeout(() => state.audienceWin?.webContents.reload(), 500); });
    state.audienceWin.once("ready-to-show", () => {
      if (!state.audienceWin || state.audienceWin.isDestroyed()) return;
      placeAudience(display);
      state.audienceWin.showInactive(); placeAudience(dm.locate(displays(), state.audienceDisplayId)); // the projector never takes the keyboard from the lecturer
      state.consoleWin?.focus();
    });
    state.audienceWin.on("closed", () => { state.audienceWin = null; });
  } else {
    placeAudience(display);
    if (!state.audienceWin.isVisible()) state.audienceWin.showInactive();
    state.consoleWin?.focus();
  }
}

// A projector that repeats the Mac's screen: separate it, then wait until macOS lists it as its own display.
async function separateProjector() {
  if (!isMac || TEST) return false;
  const result = await mirroring.separate();
  if (!result?.ok) { log("no mirroring undone:", JSON.stringify(result)); return false; }
  state.unmirrored = result.mirrored;
  for (let n = 0; n < 40; n++) {
    if (displays().length > 1) { await new Promise((r) => setTimeout(r, 700)); return true; }
    await new Promise((r) => setTimeout(r, 200));
  }
  return displays().length > 1;
}
function restoreMirroring() {
  const pairs = state.unmirrored; state.unmirrored = null;
  if (pairs) log("mirroring restored:", mirroring.restore(pairs));
}

// One start at a time: a second press while displays are being separated waits for the same answer.
function startShow(requestedId, bundle) {
  if (!state.starting) state.starting = beginShow(requestedId, bundle).finally(() => { state.starting = null; });
  return state.starting;
}
async function beginShow(requestedId, bundle) {
  if (typeof bundle === "string" && /^[a-zA-Z0-9_-]{4,64}$/.test(bundle)) state.bundle = bundle;
  const consoleId = consoleDisplay()?.id;
  let display = Number.isSafeInteger(requestedId) ? dm.locate(displays(), requestedId) : null;
  if (display && display.id === consoleId) display = null;
  let pick = { display, needsChoice: false, reason: "requested" };
  const propose = () => dm.chooseAudienceDisplay(displays(), { consoleId: consoleDisplay()?.id, savedId: readConfig().audienceDisplayId });
  if (!display) pick = propose();
  if (!pick.display && await separateProjector()) pick = propose();
  if (!pick.display) {
    restoreMirroring();
    notifyConsole({ kind: "no-projector", reason: pick.reason, displays: displayList() });
    return { ok: false, reason: pick.reason, displays: displayList() };
  }
  if (pick.needsChoice) {
    notifyConsole({ kind: "choose-display", displays: displayList(), proposed: pick.display.id });
    return { ok: false, reason: "several", proposed: pick.display.id, displays: displayList() };
  }
  if (state.swappedFrom === null) writeConfig({ audienceDisplayId: pick.display.id });
  openAudience(pick.display);
  startLiveStatus();
  notifyConsole({ kind: "show-started", displayId: pick.display.id, displays: displayList() });
  return { ok: true, displayId: pick.display.id };
}

function endShow() {
  state.showing = false;
  clearTimeout(state.placeTimer);
  if (state.awake !== null) { powerSaveBlocker.stop(state.awake); state.awake = null; }
  stopLiveStatus();
  if (state.audienceWin && !state.audienceWin.isDestroyed()) {
    state.audienceWin.setClosable(true);
    state.audienceWin.close();
  }
  state.audienceWin = null;
  if (state.swappedFrom !== null) { state.swappedFrom = null; placeConsole(consoleDisplay()); }
  restoreMirroring();
  notifyConsole({ kind: "show-ended" });
  return { ok: true };
}

// Keynote's "swap displays": the console and the students' screen trade places, for this show only.
function swapDisplays() {
  const audience = dm.locate(displays(), state.audienceDisplayId), mine = consoleDisplay();
  if (!state.showing || !audience || !mine || audience.id === mine.id) return { ok: false };
  state.swappedFrom = audience.id;
  if (dm.chooseConsoleDisplay(displays(), screen.getPrimaryDisplay().id)?.id === audience.id) state.swappedFrom = null; // back home
  state.audienceDisplayId = mine.id;
  placeConsole(audience);
  placeAudience(mine);
  state.consoleWin?.focus();
  notifyConsole({ kind: "displays", displays: displayList() });
  return { ok: true };
}

function identifyDisplays() {
  const list = displayList();
  for (const [i, d] of list.entries()) {
    const w = new BrowserWindow({
      x: Math.round(d.bounds.x + d.bounds.width / 2 - 260), y: Math.round(d.bounds.y + d.bounds.height / 2 - 150),
      width: 520, height: 300, frame: false, show: false, focusable: false, skipTaskbar: true, hasShadow: true,
      backgroundColor: "#0c171b", webPreferences: secure({ javascript: false }),
    });
    const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;height:100vh;background:#0c171b;color:#eef3f1;font:700 28px -apple-system,sans-serif;direction:rtl;text-align:center"><div><div style="font-size:120px;color:#5fd0b4">${i + 1}</div>${d.isConsole ? "شاشة المحاضر" : "شاشة رقم " + (i + 1)} · ${d.resolution}</div>`;
    w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    if (!TEST) w.setAlwaysOnTop(true, "screen-saver", 1); // above the students' window too
    w.once("ready-to-show", () => w.showInactive());
    setTimeout(() => { if (!w.isDestroyed()) w.destroy(); }, 3500);
  }
  return list;
}

/** Is a guest presenting ("وضع الضيف")? The presenter page itself knows; its address may no longer say it. */
async function guestPresenting() {
  const win = state.consoleWin;
  if (!win || win.isDestroyed()) return false;
  return win.webContents.executeJavaScript("window.__alfaGuest === true");
}

async function openNotes() {
  // The notes window follows the presenter: a guest gets a guest's window, without the owner's notes. No answer, no window.
  let guest;
  try { guest = await guestPresenting(); } catch { return { ok: false }; }
  if (state.notesWin && !state.notesWin.isDestroyed()) { state.notesWin.focus(); return { ok: true }; }
  const d = consoleDisplay(); const wa = d.workArea || d.bounds;
  state.notesWin = new BrowserWindow({
    x: wa.x + Math.round(wa.width * 0.55), y: wa.y + 40, width: Math.round(wa.width * 0.42), height: Math.round(wa.height * 0.8),
    title: "ALFA — الملاحظات", backgroundColor: "#0c171b", webPreferences: secure(),
  });
  const q = `${state.bundle ? `bundle=${encodeURIComponent(state.bundle)}&` : ""}relay=1${guest ? "&guest=1" : ""}`;
  state.notesWin.loadURL(`${state.base}/?${q}#notes`);
  state.notesWin.on("closed", () => { state.notesWin = null; });
  return { ok: true };
}

function openInChrome() {
  const url = `${state.base.replace("127.0.0.1", "localhost")}/#presenter`;
  if (isMac) execFile("open", ["-a", "Google Chrome", url], (err) => { if (err) shell.openExternal(url); });
  else shell.openExternal(url);
  return { ok: true };
}

// ---------- hot-plug: never show the students' screen on the lecturer's display ----------
function onDisplaysChanged(kind) {
  if (state.quitting) return;
  if (!state.showing) { notifyConsole({ kind: "displays", displays: displayList() }); return; }
  if (state.swappedFrom !== null && !dm.locate(displays(), state.swappedFrom)) {
    // The projector was unplugged while swapped: the console is back on the Mac, and the projector is awaited again.
    state.audienceDisplayId = state.swappedFrom; state.swappedFrom = null;
    placeConsole(consoleDisplay());
  }
  const consoleId = consoleDisplay()?.id;
  let target = dm.locate(displays(), state.audienceDisplayId);
  if (!target) {
    // The same projector can come back under a new number: accept it when it is the only candidate.
    const again = dm.chooseAudienceDisplay(displays(), { consoleId });
    if (again.display && !again.needsChoice) { target = again.display; state.audienceDisplayId = target.id; }
  }
  if (!target || target.id === consoleId) {
    if (state.audienceWin && !state.audienceWin.isDestroyed()) state.audienceWin.hide();
    notifyConsole({ kind: "projector-lost", displays: displayList() });
    // macOS may reconnect a projector as a mirror, which shows the console to the class: separate it again.
    // Doing so adds a display, which brings this function back with the projector as a target.
    if (!state.starting) state.starting = separateProjector().finally(() => { state.starting = null; });
    return;
  }
  if (state.audienceWin && !state.audienceWin.isDestroyed()) {
    const wasVisible = state.audienceWin.isVisible();
    placeAudience(target);
    if (!wasVisible) { state.audienceWin.showInactive(); state.consoleWin?.focus(); }
    notifyConsole({ kind: kind === "added" || !wasVisible ? "projector-back" : "displays", displays: displayList() });
  } else openAudience(target);
}

// ---------- control from a Chrome console (voice) through the local engine ----------
function listenForControl() {
  if (state.quitting) return;
  const req = http.get(`${state.base}/api/show/events?role=host`, (res) => {
    let buf = ""; res.setEncoding("utf8");
    res.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!/^event: control$/m.test(block)) continue;
        try {
          const c = JSON.parse((block.match(/^data: (.*)$/m) || [])[1] || "null");
          if (!c || Date.now() - c.at > 10000) continue; // a command from before this app started is not replayed
          if (c.action === "start") startShow(c.displayId);
          else if (c.action === "end") endShow();
          else if (c.action === "identify") identifyDisplays();
          else if (c.action === "swap") swapDisplays();
          else if (c.action === "notes") openNotes();
          else if (c.action === "choose-display" && Number.isSafeInteger(c.displayId)) { writeConfig({ audienceDisplayId: c.displayId }); if (state.showing) startShow(c.displayId); }
        } catch {}
      }
    });
    res.on("end", () => setTimeout(listenForControl, 1500));
  });
  req.on("error", () => setTimeout(listenForControl, 1500));
  state.hostReq = req;
}

// ---------- security: our pages only ----------
function harden() {
  app.on("web-contents-created", (_e, contents) => {
    contents.on("will-navigate", (event, url) => { if (!url.startsWith(state.base + "/")) event.preventDefault(); });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => url.startsWith(state.base + "/")
      ? { action: "allow", overrideBrowserWindowOptions: { webPreferences: secure() } }
      : { action: "deny" });
  });
  const ses = session.defaultSession;
  const consoleOnly = (wc) => wc && state.consoleWin && wc.id === state.consoleWin.webContents.id;
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    if (permission === "media" || permission === "speech") return callback(consoleOnly(wc)); // the microphone is the lecturer's
    if (permission === "fullscreen") return callback(true);
    callback(false);
  });
  ses.setPermissionCheckHandler((wc, permission) => (permission === "media" ? consoleOnly(wc) : permission === "fullscreen"));
}

function fromConsole(event) {
  return state.consoleWin && event.sender.id === state.consoleWin.webContents.id && String(event.senderFrame?.url || "").startsWith(state.base + "/");
}
const speech = createSpeech({
  helper: path.join(process.resourcesPath || "", "alfa-speech"),
  send: (event) => { if (state.consoleWin && !state.consoleWin.isDestroyed()) state.consoleWin.webContents.send("alfa:speech-event", event); },
});
app.on("will-quit", () => speech.stop());

function registerIpc() {
  const guard = (fn) => (event, ...args) => (fromConsole(event) ? fn(...args) : { ok: false, reason: "denied" });
  ipcMain.handle("alfa:list-displays", guard(() => ({ displays: displayList(), showing: state.showing, audienceDisplayId: state.audienceDisplayId })));
  ipcMain.handle("alfa:identify", guard(() => identifyDisplays()));
  ipcMain.handle("alfa:start-show", guard((id, bundle) => startShow(id, bundle)));
  ipcMain.handle("alfa:end-show", guard(() => endShow()));
  ipcMain.handle("alfa:swap-displays", guard(() => swapDisplays()));
  ipcMain.handle("alfa:choose-display", guard((id) => {
    if (!Number.isSafeInteger(id) || !dm.locate(displays(), id)) return { ok: false };
    writeConfig({ audienceDisplayId: id });
    return state.showing ? startShow(id) : { ok: true };
  }));
  ipcMain.handle("alfa:speech-start", guard((session, lang) => speech.start(session, lang)));
  ipcMain.handle("alfa:speech-stop", guard(() => speech.stop()));
  ipcMain.handle("alfa:open-notes", guard(() => openNotes()));
  ipcMain.handle("alfa:open-in-chrome", guard(() => openInChrome()));
}

function buildMenu() {
  const template = [
    ...(isMac ? [{ label: "ALFA", submenu: [{ role: "about", label: "عن ALFA" }, { type: "separator" }, { role: "hide", label: "إخفاء" }, { role: "quit", label: "إنهاء ALFA" }] }] : []),
    { label: "العرض", submenu: [
      { label: "ابدأ العرض", accelerator: "CmdOrCtrl+Enter", click: () => startShow() },
      { label: "إنهاء العرض", accelerator: "CmdOrCtrl+.", click: () => endShow() },
      { label: "بدّل الشاشتين", accelerator: "CmdOrCtrl+Shift+X", click: () => swapDisplays() },
      { label: "تعرّف على الشاشات", click: () => identifyDisplays() },
      { label: "نافذة الملاحظات", accelerator: "CmdOrCtrl+Shift+N", click: () => openNotes() },
      { type: "separator" },
      { label: "افتح لوحة المحاضر في Chrome (بديل)", click: () => openInChrome() },
    ] },
    { label: "تحرير", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: "عرض", submenu: [{ role: "reload", label: "إعادة تحميل اللوحة" }, { role: "togglefullscreen", label: "ملء الشاشة" }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- lifecycle ----------
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => { if (state.consoleWin) { if (state.consoleWin.isMinimized()) state.consoleWin.restore(); state.consoleWin.focus(); } });
app.whenReady().then(async () => {
  try {
    state.root = await findRoot();
    if (!state.root) { dialog.showErrorBox("ALFA", "لم أجد مجلد ALFA."); return app.quit(); }
    const srv = await startServer(state.root);
    state.base = srv.base; state.server = srv.child; state.owned = Boolean(srv.child);
    harden(); registerIpc(); buildMenu(); createConsole(); listenForControl();
    screen.on("display-added", () => onDisplaysChanged("added"));
    screen.on("display-removed", () => onDisplaysChanged("removed"));
    screen.on("display-metrics-changed", () => onDisplaysChanged("metrics"));
    if (process.env.ALFA_DESKTOP_TEST === "1") globalThis.__alfaDesktop = { state, startShow, endShow, swapDisplays, openNotes, onDisplaysChanged, identifyDisplays, openAudience,
      getLiveStatus: () => ({ active: Boolean(statusTray), title: lastStatus }) };
  } catch (err) {
    dialog.showErrorBox("ALFA", String(err?.message || err));
    app.quit();
  }
});
app.on("before-quit", () => {
  state.quitting = true;
  state.showing = false; // or the display watcher would separate the projector again while we quit
  clearTimeout(state.placeTimer);
  stopLiveStatus();
  restoreMirroring();
  try { state.hostReq?.destroy(); } catch {}
  if (state.audienceWin && !state.audienceWin.isDestroyed()) state.audienceWin.setClosable(true);
  if (state.owned && state.server) { try { state.server.kill(); } catch {} } // only the server we started
});
app.on("window-all-closed", () => app.quit());
// A terminal Ctrl-C or a test runner's stop must not leave our server running without us.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => app.quit());
process.on("exit", () => { if (state.owned && state.server) { try { state.server.kill(); } catch {} } });
