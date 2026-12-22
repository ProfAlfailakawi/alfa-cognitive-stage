// "وضع الضيف": a guest presenting from the lecturer's machine gets the lecture, never the lecturer's notes or saved data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "alfa-guest-privacy-"));
const BUNDLE = "abcdef012345", PRIVATE = "ملاحظة خاصة بالمحاضر";
mkdirSync(join(dir, "bundles", BUNDLE), { recursive: true });
writeFileSync(join(dir, "bundles", BUNDLE, "manifest.json"), JSON.stringify({ id: BUNDLE, source: "lecture.pptx", slideCount: 2, aspect: 1.78, problems: [],
  notes: PRIVATE, slides: [{ index: 1, image: "slides/001.png", text: "نص الشريحة", notes: PRIVATE }, { index: 2, image: "slides/002.png", text: "", notes: "" }] }));
const port = 4328, base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [join(root, "server/server.mjs")], { stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, PORT: String(port), VOTES_FILE: join(dir, "v.json"), SCENES_FILE: join(dir, "s.json"),
    LIBRARY_FILE: join(dir, "l.json"), QUESTION_BANK_FILE: join(dir, "q.json"), ALFA_BUNDLES_DIR: join(dir, "bundles") } });
try {
  await new Promise((resolve) => server.stdout.once("data", resolve));
  const page = (guest) => {
    const own = guest ? { "X-Alfa-Guest": "1" } : {};
    const self = { token: "", async get(path, method = "GET", body) {
      const r = await fetch(base + path, { method, headers: { ...own, "X-Admin-Token": self.token, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    }, async signIn() { self.token = (await self.get("/api/local-token")).json.token; return self; } };
    return self;
  };
  const host = await page(false).signIn(), guest = await page(true).signIn();
  assert.notEqual(host.token, guest.token, "a guest never holds the lecturer's token");

  // Notes
  const manifest = `/bundles/${BUNDLE}/manifest.json`;
  assert.equal((await host.get(manifest)).json.slides[0].notes, PRIVATE, "the lecturer keeps the notes");
  const seen = await guest.get(manifest);
  assert.equal(seen.status, 200);
  assert.ok(!seen.text.includes(PRIVATE), "the notes are not in what the guest receives");
  assert.ok(!("notes" in seen.json.slides[0]) && seen.json.notesWithheld === true);
  assert.equal(seen.json.slides[0].text, "نص الشريحة", "the slides themselves are there");
  assert.ok(!(await guest.get(`/bundles/${BUNDLE}/MANIFEST.JSON`)).text.includes(PRIVATE), "on a disk that ignores letter case too");

  // Saved data
  const scene = { slide: 1, utterance: "مشهد حفظه المحاضر لنفسه", spec: { type: "stat", title: "نسبة", lines: ["68%", "ذكره المحاضر"] } };
  assert.equal((await host.get(`/api/memory/${BUNDLE}`, "POST", scene)).status, 201);
  const { code } = (await host.get("/api/sessions", "POST")).json;
  assert.equal((await host.get("/api/library/courses", "POST", { name: "مقرر المحاضر" })).status, 201);
  for (const path of [`/api/memory/${BUNDLE}`, "/api/memory/library"]) assert.deepEqual((await guest.get(path)).json.scenes, []);
  assert.deepEqual((await guest.get("/api/sessions")).json.sessions, []);
  assert.deepEqual((await guest.get("/api/library")).json.courses, []);
  assert.equal((await guest.get(`/api/sessions/${code}/presenter`)).status, 404, "the lecturer's session is not the guest's");
  assert.equal((await guest.get(`/api/lectures/${BUNDLE}`, "DELETE")).status, 403, "a guest cannot delete the lecturer's lecture");

  // The guest works normally, with their own students, and changes nothing of the lecturer's.
  const own = (await guest.get("/api/sessions", "POST")).json.code;
  const { poll } = (await guest.get(`/api/sessions/${own}/polls`, "POST", { question: "واضح؟", options: ["نعم", "لا"] })).json;
  await guest.get(`/api/sessions/${own}/polls/${poll.id}/open`, "POST");
  const student = (c, path, body) => fetch(`${base}/api/sessions/${c}/${path}`, { method: body ? "POST" : "GET",
    headers: { "X-Forwarded-For": "198.51.100.7", "X-Voter-Token": "a".repeat(32), "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  assert.equal((await student(own, "vote", { option: 1 })).status, 200);
  assert.equal((await student(code, "state")).status, 200, "the lecturer's own session still answers its students");
  assert.equal((await guest.get(`/api/sessions/${own}/presenter`)).json.polls[0].total, 1);
  assert.equal((await guest.get(`/api/memory/${BUNDLE}`, "POST", { ...scene, utterance: "مشهد أضافه الضيف" })).status, 201);
  await guest.get("/api/data/votes", "DELETE"); await guest.get("/api/memory/library", "DELETE");
  assert.deepEqual((await host.get("/api/sessions")).json.sessions.map((s) => s.code), [code]);
  assert.equal((await host.get(`/api/memory/${BUNDLE}`)).json.scenes.length, 1);
  assert.ok(!readFileSync(join(dir, "s.json"), "utf8").includes("الضيف"), "nothing of the guest reaches the disk");

  // Leaving: the next guest starts clean and the old page is out.
  assert.equal((await fetch(`${base}/api/guest/reset`, { method: "POST" })).status, 401);
  const kept = (await guest.get("/api/sessions", "POST")).json.code;
  assert.equal((await guest.get("/api/guest/reset", "POST")).status, 200);
  assert.equal((await guest.get("/api/sessions")).status, 401);
  assert.equal((await student(kept, "state")).status, 404);
  assert.deepEqual((await (await page(true).signIn()).get("/api/sessions")).json.sessions, []);
  assert.equal((await host.get("/api/admin/check")).status, 200, "the lecturer's page keeps working");
  // The Mac app's notes window follows the presenter page, whichever way it is opened.
  const desktop = readFileSync(join(root, "desktop/main.cjs"), "utf8");
  assert.match(desktop, /guest = await guestPresenting\(\)/);
  assert.match(desktop, /relay=1\$\{guest \? "&guest=1" : ""\}/);
  console.log("guest-privacy ok");
} finally { server.kill(); rmSync(dir, { recursive: true, force: true }); }
