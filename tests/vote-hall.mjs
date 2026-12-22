// A hall of 300 phones behind one address (campus Wi-Fi or a tunnel): everyone can follow and vote, one phone votes once,
// and one phone's mistakes stay its own.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStudentGuard, deviceKey } from "../server/ratelimit.mjs";

const token = (n) => n.toString(16).padStart(32, "0");
const from = (n, ip = "198.51.100.7") => ({ socket: { remoteAddress: "127.0.0.1" }, headers: { "x-forwarded-for": ip, ...(n ? { "x-voter-token": token(n) } : {}) } });

// ---- rules, with a clock ----
{
  const clock = { v: 0 }, guard = createStudentGuard({ now: () => clock.v });
  for (let phone = 1; phone <= 300; phone++) for (let i = 0; i < 31; i++) assert.ok(guard.request(from(phone)), "a page asks 30 times a minute, and votes");
  for (let i = 31; i < 120; i++) assert.ok(guard.request(from(1)));
  assert.equal(guard.request(from(1)), false, "one phone has its own ceiling");
  assert.ok(guard.request(from(2)), "and only that phone meets it");
  clock.v = 60_001;
  assert.ok(guard.request(from(1)));

  assert.equal(deviceKey(from(0)), "address:198.51.100.7", "without a token the address is the device");
  const small = createStudentGuard({ now: () => clock.v, perNetwork: 10 });
  for (let i = 1; i <= 10; i++) assert.ok(small.request(from(i)));
  assert.equal(small.request(from(11)), false, "fresh tokens do not get past the network ceiling");
}
{
  const clock = { v: 0 }, guard = createStudentGuard({ now: () => clock.v });
  for (let i = 0; i < 500; i++) assert.ok(guard.code(from(1), "OLDONE", false), "last week's link, again and again, is not guessing");
  assert.ok(guard.code(from(2), "TODAY2", true));
  for (let i = 0; i < 30; i++) assert.ok(guard.code(from(3), "WRNG" + i, false));
  assert.equal(guard.code(from(3), "TODAY2", true), false, "many different codes from one phone stop that phone");
  assert.ok(guard.code(from(4), "TODAY2", true), "not its neighbour");
  for (let i = 0; i < 300; i++) guard.code(from(1000 + i), "SWEEP" + i, false);
  assert.equal(guard.code(from(5), "TODAY2", true), false, "a sweep from a network closes it to newcomers");
  assert.ok(guard.code(from(2), "TODAY2", true), "phones already in the session stay in");
  assert.ok(guard.code(from(6, "203.0.113.9"), "TODAY2", true), "other networks are untouched");
  clock.v = 300_001;
  assert.ok(guard.code(from(5), "TODAY2", true));
}

// ---- the real server ----
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "alfa-hall-"));
const port = 4327, base = `http://127.0.0.1:${port}/api`, ADMIN = "hall-admin-token-0123456789";
const server = spawn(process.execPath, [join(root, "server/server.mjs")], { stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, PORT: String(port), ADMIN_TOKEN: ADMIN, VOTES_FILE: join(dir, "v.json"), SCENES_FILE: join(dir, "s.json"),
    LIBRARY_FILE: join(dir, "l.json"), QUESTION_BANK_FILE: join(dir, "q.json"), ALFA_BUNDLES_DIR: dir } });
try {
  await new Promise((resolve) => server.stdout.once("data", resolve));
  const lecturer = (path, method = "POST", body) => fetch(base + path, { method, headers: { "X-Admin-Token": ADMIN, "Content-Type": "application/json" }, body: body && JSON.stringify(body) }).then((r) => r.json());
  const phone = (n, path, body) => fetch(base + path, { method: body ? "POST" : "GET",
    headers: { "X-Forwarded-For": "198.51.100.7", "X-Voter-Token": token(n), "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  const { code } = await lecturer("/sessions");
  const { poll } = await lecturer(`/sessions/${code}/polls`, "POST", { question: "واضح؟", options: ["نعم", "لا"] });
  await lecturer(`/sessions/${code}/polls/${poll.id}/open`);

  const hall = Array.from({ length: 300 }, (_, i) => i + 1);
  const all = async (work) => { const out = []; for (let i = 0; i < hall.length; i += 30) out.push(...await Promise.all(hall.slice(i, i + 30).map(work))); return out; };
  for (let round = 0; round < 5; round++) assert.ok((await all((n) => phone(n, `/sessions/${code}/state`))).every((r) => r.status === 200), "every page keeps updating");
  assert.ok((await all((n) => phone(n, `/sessions/${code}/vote`, { option: n % 2 }))).every((r) => r.status === 200), "all 300 vote");
  assert.ok((await all((n) => phone(n, `/sessions/${code}/vote`, { option: 0 }))).every((r) => r.status === 409), "nobody votes twice");
  const state = await lecturer(`/sessions/${code}/presenter`, "GET");
  assert.deepEqual([state.polls[0].total, state.polls[0].counts], [300, [150, 150]]);

  for (let i = 0; i < 60; i++) assert.equal((await phone(900, "/sessions/ZZZZZ2/state")).status, 404);
  assert.equal((await phone(901, `/sessions/${code}/state`)).status, 200, "an old link on one phone does not close the hall");
  console.log("vote-hall ok");
} finally { server.kill(); rmSync(dir, { recursive: true, force: true }); }
