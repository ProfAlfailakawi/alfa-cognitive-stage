// Local server: serves the player (web/), lecture bundles (bundles/) and the voting API.
// HTTP Range requests are supported so video can seek.
import { createServer } from "node:http";
import { createReadStream, promises as fs } from "node:fs";
import { networkInterfaces } from "node:os";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { loadEnvFile } from "node:process";
import { importLecture, prerequisitesStatus } from "./lecture-import.mjs";
import { createSceneStore, SceneStoreError } from "./scene-store.mjs";
import { allowedLectureClient, requestOrigin, studentSurfaceAllows } from "./security.mjs";
import { createServer as createSecureServer } from "node:https";
import { basename, dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createVoteStore, VoteError } from "./votes.mjs";
import { clientKey, createStudentGuard } from "./ratelimit.mjs";
import { createLibrary, deleteBundle, LibraryError } from "./library.mjs";
import { createQuestionBank, QuestionBankError } from "./question-bank.mjs";
import { createNeuralEmbedder, EmbedError } from "./neural-embed.mjs";
import { createShowRoutes, guestManifest } from "./show-routes.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
try { loadEnvFile(join(root, ".env")); } catch (err) { if (err.code !== "ENOENT") throw err; }
const webRoot = join(root, "web");
const bundlesRoot = resolve(process.env.ALFA_BUNDLES_DIR || join(root, "bundles"));
const port = Number(process.env.PORT || 4173);
const adminToken = process.env.ADMIN_TOKEN || randomBytes(16).toString("hex");
const show = createShowRoutes({ bundlesRoot });
// What the lecturer keeps on this machine: votes, approved scenes, course labels, kept questions.
const own = {
  store: createVoteStore({ file: process.env.VOTES_FILE || join(root, "data", "votes.json") }),
  scenes: createSceneStore({ file: process.env.SCENES_FILE || join(root, "data", "scenes.json") }),
  library: createLibrary({ file: process.env.LIBRARY_FILE || join(root, "data", "library.json"), bundlesRoot }),
  bank: createQuestionBank({ file: process.env.QUESTION_BANK_FILE || join(root, "data", "question-bank.json") }),
};
// A guest presenting from the same machine ("وضع الضيف") has a separate set, in memory only, under a token of their own.
// It never reads or changes the lecturer's, and it is gone when the guest leaves or the server stops.
const newGuest = () => ({ token: randomBytes(16).toString("hex"), store: createVoteStore(), scenes: createSceneStore(),
  library: createLibrary({ bundlesRoot }), bank: createQuestionBank(), lectures: new Map() });
let guest = newGuest();
/** web/guest.js puts this header on every request of a guest's page. */
const fromGuestPage = (req) => req.headers["x-alfa-guest"] === "1";
const embedder = createNeuralEmbedder({ dir: resolve(process.env.ALFA_EMBED_DIR || join(root, "data", "embedder")), model: process.env.ALFA_EMBED_MODEL || undefined });
const MAX_BODY = 4096;
const retentionDays = () => Math.max(1, Math.min(3650, Number(process.env.ALFA_RETENTION_DAYS) || 180));
const tokenHours = () => Math.max(0, Math.min(720, Number(process.env.ALFA_VOTER_TOKEN_HOURS ?? 24)));
const maintainVotes = () => { try { for (const { store } of [own, guest]) store.maintain({ retentionDays: retentionDays(), tokenHours: tokenHours() }); } catch (e) { console.error("votes maintenance:", e); } };
maintainVotes();
setInterval(maintainVotes, 60 * 60 * 1000).unref();

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

// Defence in depth: no inline scripts, no third-party origins, no MIME sniffing, no framing by other sites.
// Privacy: nothing leaves this machine by default. The optional ORBIT error sensor sends scrubbed error notes to an external host, so it is
// off unless the lecturer starts the server with ALFA_ORBIT=1.
const ORBIT_ON = process.env.ALFA_ORBIT === "1";
const CSP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
  `media-src 'self' blob:; font-src 'self'; connect-src 'self'${ORBIT_ON ? " https://orbitq8.web.app" : ""}; frame-src 'self'; object-src 'none'; base-uri 'none'; ` +
  "form-action 'self'; frame-ancestors 'self'";
function hardenHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
}
function safePath(base, urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  if (decoded.includes("\0")) return null;
  const full = resolve(join(base, normalize(decoded)));
  return full === base || full.startsWith(base + sep) ? full : null;
}

// A read error after the headers went out (a lecture deleted while its video streams) ends this response, not the server.
function streamFile(res, file, range) {
  const stream = createReadStream(file, range);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

async function sendFile(req, res, file) {
  const stat = await fs.stat(file);
  // A folder ("/fonts/", "/bundles/<id>/") is a plain 404. Streaming it used to throw EISDIR outside any handler and
  // stop the whole server, and any web page open in the lecturer's browser could trigger that with one <img src>.
  if (!stat.isFile()) throw new Error("not a file");
  const type = types[extname(file).toLowerCase()] || "application/octet-stream";
  const range = req.headers.range;
  res.setHeader("Content-Type", type);
  res.setHeader("Accept-Ranges", "bytes");
  const extension = extname(file).toLowerCase();
  const isLectureAsset = file.startsWith(bundlesRoot + sep);
  const cachePolicy = !isLectureAsset ? "no-cache"
    : [".mp4", ".webm"].includes(extension) ? "private, max-age=86400, immutable"
    : [".png", ".jpg"].includes(extension) ? "private, max-age=600"
    : "no-cache";
  res.setHeader("Cache-Control", cachePolicy);
  // Validators let the browser revalidate the 60+ app scripts with a tiny 304 instead of re-downloading them on every
  // slide-change or reload over classroom Wi-Fi. Weak tag from size + mtime: no hashing, no file reads.
  const etag = `W/"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", stat.mtime.toUTCString());
  if (!range && String(req.headers["if-none-match"] || "").split(",").some((t) => t.trim() === etag)) {
    res.writeHead(304);
    return res.end();
  }
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    // RFC 9110: "bytes=-500" is the LAST 500 bytes, and an end past the file is clamped to the last byte.
    const suffix = match && !match[1] && match[2] ? Math.min(Number(match[2]), stat.size) : null;
    let start = suffix !== null ? stat.size - suffix : match && match[1] ? Number(match[1]) : 0;
    let end = suffix !== null || !(match && match[2]) ? stat.size - 1 : Math.min(Number(match[2]), stat.size - 1);
    if (!match || (!match[1] && !match[2]) || suffix === 0 || start > end || start >= stat.size) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Content-Length": end - start + 1,
    });
    return streamFile(res, file, { start, end });
  }
  res.writeHead(200, { "Content-Length": stat.size });
  streamFile(res, file);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function readBody(req, maxBody = MAX_BODY) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBody) {
        tooLarge = true;
        chunks.length = 0;
        reject(new VoteError("الطلب كبير جداً", 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
        resolveBody(parsed);
      } catch {
        reject(new VoteError("صيغة الطلب غير صحيحة"));
      }
    });
    req.on("error", reject);
  });
}

const holds = (req, token) => {
  const given = Buffer.from(String(req.headers["x-admin-token"] || ""));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
};
const isGuest = (req) => holds(req, guest.token);
/** Whoever is presenting: the lecturer, or a guest with the guest's own data. */
const isAdmin = (req) => holds(req, adminToken) || isGuest(req);

function requireAdmin(req) {
  if (!isAdmin(req)) throw new VoteError("غير مصرح", 401);
}

const students = createStudentGuard({ perDevice: Number(process.env.STUDENT_REQ_PER_DEVICE) || undefined,
  perNetwork: Number(process.env.STUDENT_REQ_PER_MINUTE) || undefined });

function voterToken(req) {
  return String(req.headers["x-voter-token"] || "");
}

async function handleApi(req, res, path) {
  const parts = path.split("/").filter(Boolean); // api, sessions, CODE, ...
  const [, resource, code, action, pollId, verb] = parts;
  // The presenter works on their own data; a student's phone goes wherever its session code lives.
  const { store, scenes, library, bank } = isGuest(req) ||
    (resource === "sessions" && code && !isAdmin(req) && guest.store.hasSession(code.toUpperCase())) ? guest : own;
  if (resource === "memory" && code) {
    requireAdmin(req);
    try {
      if (code === "library") {
        if (req.method === "GET" && !action)
          return sendJson(res, 200, { scenes: scenes.listAll() });
        if (req.method === "DELETE" && !action) return sendJson(res, 200, scenes.clear(null));
        throw new SceneStoreError("مكتبة المشاهد العامة للقراءة فقط", 405);
      }
      if (req.method === "GET" && !action) return sendJson(res, 200, { scenes: scenes.list(code) });
      if (req.method === "POST" && !action) return sendJson(res, 201, { scene: scenes.save(code, await readBody(req)) });
      if (req.method === "DELETE" && action) return sendJson(res, 200, scenes.remove(code, action));
      if (req.method === "DELETE" && !action) return sendJson(res, 200, scenes.clear(code));
    } catch (err) {
      if (err instanceof SceneStoreError) return sendJson(res, err.status, { error: err.message });
      throw err;
    }
  }
  if (resource === "embed") {
    requireAdmin(req);
    try {
      if (req.method === "GET" && code === "status") return sendJson(res, 200, embedder.status());
      if (req.method === "POST" && !code) {
        const body = await readBody(req, 128 * 1024);
        return sendJson(res, 200, { model: embedder.model, vectors: await embedder.embed(body.texts) });
      }
    } catch (err) {
      if (err instanceof EmbedError) return sendJson(res, err.status, { error: err.message });
      throw err;
    }
    throw new VoteError("غير موجود", 404);
  }
  if (resource === "data") {
    requireAdmin(req);
    if (code === "summary" && req.method === "GET") {
      return sendJson(res, 200, { votes: store.summary(), scenes: scenes.listAll().length, keptQuestions: bank.count(),
        retentionDays: retentionDays(), voterTokenHours: tokenHours() });
    }
    if (code === "votes" && req.method === "DELETE") return sendJson(res, 200, store.deleteAll());
    if (code === "questions" && req.method === "DELETE") return sendJson(res, 200, bank.clearAll());
    throw new VoteError("غير موجود", 404);
  }
  if (resource === "library") {
    requireAdmin(req);
    try {
      if (req.method === "GET" && !code) return sendJson(res, 200, library.snapshot());
      if (code === "courses" && req.method === "POST") {
        const body = await readBody(req);
        return sendJson(res, 201, { course: library.addCourse(body.name, body.term) });
      }
      if (code === "courses" && req.method === "DELETE" && action) return sendJson(res, 200, library.removeCourse(action));
      if (code === "sections" && req.method === "POST") {
        const body = await readBody(req);
        return sendJson(res, 201, { section: library.addSection(body.courseId, body.name) });
      }
      if (code === "sections" && req.method === "DELETE" && action) return sendJson(res, 200, library.removeSection(action));
      if (code === "lectures" && action && req.method === "PUT") {
        const body = await readBody(req);
        return sendJson(res, 200, { lecture: library.label(action, body) });
      }
      if (code === "lectures" && action && pollId === "open" && req.method === "POST") {
        library.opened(action);
        return sendJson(res, 200, { ok: true });
      }
    } catch (err) {
      if (err instanceof LibraryError) return sendJson(res, err.status, { error: err.message });
      throw err;
    }
    throw new VoteError("غير موجود", 404);
  }
  if (resource === "coach" && code && req.method === "GET") {
    requireAdmin(req);
    return sendJson(res, 200, { sessions: store.lectureHistory(code) });
  }
  if (resource === "coursemap" && code && req.method === "GET") {
    requireAdmin(req);
    const lectures = library.snapshot().lectures.filter((l) => l.courseId === code).map((l) => {
      const history = store.lectureHistory(l.bundle);
      const merged = new Map();
      for (const session of history) for (const r of session.slides) {
        const m = merged.get(r.slide) || { slide: r.slide, got: 0, lost: 0, questions: 0 };
        m.got += r.got; m.lost += r.lost; m.questions += r.questions;
        merged.set(r.slide, m);
      }
      return { bundle: l.bundle, title: l.title, sessions: history.length, slides: [...merged.values()].sort((a, b) => a.slide - b.slide) };
    });
    return sendJson(res, 200, { lectures });
  }
  if (resource === "bank") {
    requireAdmin(req);
    try {
      if (req.method === "GET" && code) return sendJson(res, 200, { questions: bank.list(code) });
      if (req.method === "DELETE" && code) return sendJson(res, 200, bank.remove(code));
    } catch (err) {
      if (err instanceof QuestionBankError) return sendJson(res, err.status, { error: err.message });
      throw err;
    }
    throw new VoteError("غير موجود", 404);
  }
  if (resource === "lectures" && code && code !== "prerequisites" && code !== "import" && req.method === "DELETE") {
    requireAdmin(req);
    if (isGuest(req) && !guest.lectures.get(code)) throw new VoteError("حذف محاضرات صاحب الجهاز غير متاح في وضع الضيف", 403);
    try {
      const result = deleteBundle(bundlesRoot, code);
      library.forget(code);
      scenes.clear(code);
      bank.clearLecture(code);
      return sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof LibraryError) return sendJson(res, err.status, { error: err.message });
      throw err;
    }
  }
  if (resource === "lectures" && code === "prerequisites" && req.method === "GET") {
    requireAdmin(req);
    return sendJson(res, 200, await prerequisitesStatus());
  }
  if (resource === "lectures" && code === "import" && req.method === "POST") {
    requireAdmin(req);
    try {
      const before = await fs.readdir(bundlesRoot).catch(() => []);
      const lecture = await importLecture(req, { root, bundlesRoot });
      // Their own file, so their own notes; and theirs to delete, unless the lecturer already had the same file here.
      if (isGuest(req)) guest.lectures.set(lecture.id, guest.lectures.get(lecture.id) || !before.includes(lecture.id));
      return sendJson(res, 201, { ok: true, lecture });
    } catch (err) {
      // Upload errors are private to the lecturer; never expose command paths.
      console.error("PPTX import:", err);
      return sendJson(res, err.status || 500, { error:
        err.status ? err.message : "فشل تحويل الملف؛ راجع Terminal للتحقق من LibreOffice والوسائط" });
    }
  }
  if (resource === "network" && req.method === "GET") {
    const addresses = Object.values(networkInterfaces()).flat().filter(Boolean)
      .filter((x) => x.family === "IPv4" && !x.internal);
    const preferred = addresses.find((x) => /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(x.address));
    const ip = (preferred || addresses[0])?.address || null;
    const publicUrl = process.env.PUBLIC_URL || (ip ? (tls ? "https://" : "http://") + ip + ":" + port : null);
    return sendJson(res, 200, { publicUrl });
  }
  // The lecturer's own page gets the token without typing. Only a same-origin request from this machine (never a phone,
  // a tunnel, or another website in the lecturer's browser) can read it.
  if (resource === "local-token" && !code && req.method === "GET") {
    const site = req.headers["sec-fetch-site"];
    if (requestOrigin(req.socket.remoteAddress, req.headers) !== "local" || (site !== undefined && site !== "same-origin" && site !== "none")) {
      throw new VoteError("غير مصرح", 403);
    }
    return sendJson(res, 200, { token: fromGuestPage(req) ? guest.token : adminToken });
  }
  // Entering and leaving guest mode both start a clean guest: nothing passes from one guest to the next.
  if (resource === "guest" && code === "reset" && req.method === "POST") {
    requireAdmin(req);
    guest = newGuest();
    return sendJson(res, 200, { ok: true });
  }
  if (resource === "admin" && code === "check" && req.method === "GET") {
    requireAdmin(req);
    return sendJson(res, 200, { ok: true });
  }
  if (resource !== "sessions") throw new VoteError("غير موجود", 404);

  if (!code && req.method === "GET") {
    requireAdmin(req);
    return sendJson(res, 200, { sessions: store.listSessions() });
  }
  if (!code && req.method === "POST") {
    requireAdmin(req);
    return sendJson(res, 201, { code: store.createSession() });
  }
  if (!code) throw new VoteError("غير موجود", 404);
  const upper = code.toUpperCase();
  if (!isAdmin(req)) {
    // Student endpoints are the only ones a stranger can reach.
    if (!students.request(req)) throw new VoteError("طلبات كثيرة، انتظر قليلاً", 429);
    if (!students.code(req, upper, store.hasSession(upper))) throw new VoteError("محاولات كثيرة، انتظر قليلاً", 429);
  }
  if (!store.hasSession(upper)) throw new VoteError("الجلسة غير موجودة", 404);

  if (!action && req.method === "PUT") {
    requireAdmin(req);
    return sendJson(res, 200, store.setLabel(upper, (await readBody(req)).label));
  }
  if (!action && req.method === "DELETE") {
    requireAdmin(req);
    return sendJson(res, 200, store.deleteSession(upper));
  }
  if (action === "questions") {
    if (req.method === "POST" && !pollId) {
      const body = await readBody(req);
      return sendJson(res, 201, { ok: true, ...store.submitQuestion(upper, voterToken(req), body.text) });
    }
    if (req.method === "GET" && !pollId) {
      requireAdmin(req);
      return sendJson(res, 200, { questions: store.listQuestions(upper) });
    }
    if (req.method === "DELETE" && pollId) {
      requireAdmin(req);
      return sendJson(res, 200, store.dismissQuestion(upper, Number(pollId)));
    }
    if (req.method === "POST" && pollId && verb === "keep") {
      requireAdmin(req);
      const body = await readBody(req);
      const kept = store.keepQuestion(upper, Number(pollId));
      const m = String(kept.slide || "").match(/^([a-f0-9]{12})#(\d+)$/);
      try {
        return sendJson(res, 201, bank.keep({ lecture: m ? m[1] : body.lecture, slide: m ? Number(m[2]) : body.slide, text: kept.text }));
      } catch (err) {
        if (err instanceof QuestionBankError) return sendJson(res, err.status, { error: err.message });
        throw err;
      }
    }
  }
  if (action === "pulse") {
    if (req.method === "POST" && !pollId) {
      const body = await readBody(req);
      return sendJson(res, 200, store.sendPulse(upper, voterToken(req), body.state));
    }
    if (req.method === "POST" && pollId === "context") {
      requireAdmin(req);
      const body = await readBody(req);
      return sendJson(res, 200, store.setContext(upper, { lecture: body.lecture, slide: body.slide }));
    }
    if (req.method === "GET" && !pollId) {
      requireAdmin(req);
      return sendJson(res, 200, { live: store.pulseLive(upper), report: store.pulseReport(upper) });
    }
  }
  if (action === "review") {
    if (req.method === "GET" && !pollId) return sendJson(res, 200, store.studentReview(upper));
    if (req.method === "POST" && !pollId) {
      requireAdmin(req);
      return sendJson(res, 201, store.publishReview(upper, await readBody(req, 32000)));
    }
    if (req.method === "DELETE" && !pollId) {
      requireAdmin(req);
      return sendJson(res, 200, store.unpublishReview(upper));
    }
  }
  if (action === "state" && req.method === "GET") {
    return sendJson(res, 200, store.studentState(upper, voterToken(req)));
  }
  if (action === "words" && req.method === "POST" && !pollId) {
    const body = await readBody(req);
    return sendJson(res, 200, { ok: true, ...store.submitWords(upper, voterToken(req), body.words, clientKey(req)) });
  }
  if (action === "vote" && req.method === "POST") {
    const body = await readBody(req);
    const result = store.vote(upper, voterToken(req), body.option, clientKey(req));
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (action === "presenter" && req.method === "GET") {
    requireAdmin(req);
    return sendJson(res, 200, store.presenterState(upper));
  }
  if (action === "polls" && req.method === "POST" && !pollId) {
    requireAdmin(req);
    const poll = store.createPoll(upper, await readBody(req));
    return sendJson(res, 201, { poll });
  }
  if (action === "polls" && pollId && req.method === "POST") {
    requireAdmin(req);
    if (verb === "repeat") return sendJson(res, 201, { poll: store.repeatPoll(upper, Number(pollId)) });
    if (verb === "pulse-after") return sendJson(res, 201, { poll: store.repeatBeforeAfterPoll(upper, Number(pollId)) });
    const id = Number(pollId);
    if (verb === "hide-word") return sendJson(res, 200, store.hideWord(upper, id, (await readBody(req)).key, true));
    if (verb === "show-word") return sendJson(res, 200, store.hideWord(upper, id, (await readBody(req)).key, false));
    if (verb === "open") return sendJson(res, 200, { poll: store.setStatus(upper, id, "open") });
    if (verb === "close") return sendJson(res, 200, { poll: store.setStatus(upper, id, "closed") });
    if (verb === "reveal") return sendJson(res, 200, { poll: store.setReveal(upper, id, true) });
    if (verb === "hide") return sendJson(res, 200, { poll: store.setReveal(upper, id, false) });
  }
  throw new VoteError("غير موجود", 404);
}

const handler = async (req, res) => {
  try {
    hardenHeaders(res);
    const path = new URL(req.url, "http://x").pathname;
    // Remote clients (phones, tunnels, proxies) only ever see the student surface, even with a valid token.
    if (requestOrigin(req.socket.remoteAddress, req.headers) === "remote" &&
        process.env.ALFA_ALLOW_REMOTE_SLIDES !== "1" && !studentSurfaceAllows(req.method, path)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("هذه الصفحة متاحة على جهاز المحاضر فقط");
    }
    if (path.startsWith("/api/show/")) return await show.handle(req, res, path);
    if (path.startsWith("/api/")) return await handleApi(req, res, path);
    const isBundle = path.startsWith("/bundles/");
    if (isBundle && !allowedLectureClient(req.socket.remoteAddress,
        process.env.ALFA_ALLOW_REMOTE_SLIDES === "1")) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("ملفات المحاضرة متاحة على جهاز المحاضر فقط");
    }
    const file = isBundle
      ? safePath(bundlesRoot, path.slice("/bundles/".length))
      : safePath(webRoot, path === "/" ? "/index.html" : path);
    if (!file) {
      res.writeHead(403);
      return res.end();
    }
    if (!ORBIT_ON && path === "/orbit-sensor.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
      return res.end("/* ORBIT sensor disabled: start with ALFA_ORBIT=1 to enable it */");
    }
    // A guest's page gets the lecture without the owner's notes: they are taken out here, not hidden there.
    if (isBundle && fromGuestPage(req) && basename(file).toLowerCase() === "manifest.json" && !guest.lectures.has(basename(dirname(file)))) {
      return sendJson(res, 200, guestManifest(JSON.parse(await fs.readFile(file, "utf8"))));
    }
    await sendFile(req, res, file);
  } catch (err) {
    if (err instanceof VoteError) return sendJson(res, err.status, { error: err.message });
    // Unknown paths and missing files stay a quiet 404; anything else is a real fault, so leave a trace.
    if (!(err && (err.code === "ENOENT" || err.code === "ENOTDIR" || err.code === "EISDIR"))) console.error("request failed:", err);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("غير موجود");
  }
};
// Optional HTTPS for the LAN (e.g. a mkcert certificate): ALFA_TLS_KEY and ALFA_TLS_CERT file paths.
let tls = null;
if (process.env.ALFA_TLS_KEY && process.env.ALFA_TLS_CERT) {
  const { readFileSync } = await import("node:fs");
  tls = { key: readFileSync(process.env.ALFA_TLS_KEY), cert: readFileSync(process.env.ALFA_TLS_CERT) };
}
const server = tls ? createSecureServer(tls, handler) : createServer(handler);

server.listen(port, () => {
  console.log(`ALFA Cognitive Stage على ${tls ? "https" : "http"}://localhost:${port}`);
  if (!process.env.ADMIN_TOKEN) console.log(`رمز المحاضر (لا تشاركه): ${adminToken}`);
});

export { server, adminToken };
