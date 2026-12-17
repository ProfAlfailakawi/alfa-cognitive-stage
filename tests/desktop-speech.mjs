// The native listener behind the director: same events as the browser recogniser.
import assert from "node:assert/strict";
import { desktopRecognition } from "../web/desktop-speech.js";
import { createSpeechDirector } from "../web/speech-director.js";

let emit, session, stops = 0;
const bridge = { onEvent: (f) => { emit = f; }, start: async (s) => { session = s; return { ok: true }; }, stop: () => { stops++; } };
const heard = [], interim = [], messages = [];
const speech = createSpeechDirector({ Recognition: desktopRecognition(bridge), onUtterance: (t) => heard.push(t),
  onInterim: (t) => interim.push(t), onStatus: (m) => messages.push(m), isOnline: () => false, setTimer: (f) => { queueMicrotask(f); return 1; }, clearTimer() {} });
speech.start();
await new Promise((r) => setTimeout(r, 10));
assert.equal(speech.engine(), "local", "works offline, on the device");
emit({ type: "interim", text: "نسبة", session });
emit({ type: "final", text: "نسبة النجاح ٩٠ بالمية", session });
assert.deepEqual(heard, ["نسبة النجاح ٩٠ بالمية"]);
assert.deepEqual(interim, ["نسبة"]);
emit({ type: "final", text: "قديم", session: session - 1 });
assert.equal(heard.length, 1, "a stale listener is ignored");
speech.stop();
assert.equal(stops, 1);
speech.start();
await new Promise((r) => setTimeout(r, 10));
const before = session;
emit({ type: "end", session });
await new Promise((r) => setTimeout(r, 10));
assert.ok(session > before, "a listener that ends is started again");
emit({ type: "error", error: "not-allowed", session });
emit({ type: "end", session });
const last = session;
await new Promise((r) => setTimeout(r, 10));
assert.equal(session, last, "a refused permission is not retried");
console.log("desktop speech: ok");
