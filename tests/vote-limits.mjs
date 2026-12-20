// Ballot stuffing and code guessing: one address cannot mint unlimited device tokens or probe unlimited codes.
import assert from "node:assert/strict";
import { mkdtempSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVoteStore, VoteError } from "../server/votes.mjs";
import { createSceneStore } from "../server/scene-store.mjs";
import { clientKey, createLimiter } from "../server/ratelimit.mjs";

const dir = mkdtempSync(join(tmpdir(), "alfa-limits-"));
try {
  const file = join(dir, "votes.json");
  const store = createVoteStore({ file });
  const code = store.createSession();
  const poll = store.createPoll(code, { question: "ok؟", options: ["أ", "ب"] });
  store.setStatus(code, poll.id, "open");
  const token = (i) => i.toString(16).padStart(32, "0");
  for (let i = 1; i <= 400; i++) store.vote(code, token(i), 0, "1.2.3.4");
  assert.throws(() => store.vote(code, token(401), 0, "1.2.3.4"), (e) => e instanceof VoteError && e.status === 429);
  store.vote(code, token(500), 0, "5.6.7.8"); // another address is unaffected
  assert.equal(statSync(file).mode & 0o777, 0o600, "votes.json must be private");
  const sfile = join(dir, "scenes.json");
  const scenes = createSceneStore({ file: sfile });
  scenes.save("lecture_01", { slide: 12, utterance: "في دراسة ألعاب تعليمية ذكرت نسبة 68% للمشاركين", spec: { type: "stat", title: "نسبة", lines: ["68%", "ذكره المحاضر"] } });
  assert.equal(statSync(sfile).mode & 0o777, 0o600, "scenes.json must be private");

  const t = { v: 0 }; const lim = createLimiter({ now: () => t.v });
  for (let i = 0; i < 3; i++) assert.ok(lim.hit("k", 3, 1000));
  assert.ok(!lim.hit("k", 3, 1000));
  t.v = 1001; assert.ok(lim.hit("k", 3, 1000));

  assert.equal(clientKey({ socket: { remoteAddress: "9.9.9.9" }, headers: { "x-forwarded-for": "1.1.1.1" } }), "9.9.9.9");
  assert.equal(clientKey({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-connecting-ip": "2.2.2.2" } }), "2.2.2.2");
  console.log("vote-limits ok");
} finally { rmSync(dir, { recursive: true, force: true }); }
