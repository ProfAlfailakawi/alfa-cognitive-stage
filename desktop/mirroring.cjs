// Mirroring, the way Keynote and PowerPoint treat it: a projector that repeats the Mac's screen is separated
// when the show starts and put back when it ends. Electron cannot do this (a mirrored projector is not even
// listed as a display), so macOS's own osascript calls CoreGraphics. The change lasts for the login session
// only; nothing is written to the Mac's saved display settings.
"use strict";
const { execFile, spawnSync } = require("node:child_process");

const SCRIPT = `
ObjC.import('Foundation'); ObjC.import('CoreGraphics');
ObjC.bindFunction('CGGetOnlineDisplayList', ['int', ['unsigned int', 'void *', 'void *']]);
ObjC.bindFunction('CGDisplayMirrorsDisplay', ['unsigned int', ['unsigned int']]);
ObjC.bindFunction('CGBeginDisplayConfiguration', ['int', ['void *']]);
ObjC.bindFunction('CGConfigureDisplayMirrorOfDisplay', ['int', ['unsigned long long', 'unsigned int', 'unsigned int']]);
ObjC.bindFunction('CGCompleteDisplayConfiguration', ['int', ['unsigned long long', 'unsigned int']]);
ObjC.bindFunction('CGCancelDisplayConfiguration', ['int', ['unsigned long long']]);
function bytes(data) {
  const map = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const text = ObjC.unwrap(data.base64EncodedStringWithOptions(0)).replace(/=+$/, '');
  const out = []; let acc = 0, bits = 0;
  for (const ch of text) { acc = (acc << 6) | map.indexOf(ch); bits += 6; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; } }
  return out;
}
const number = (b, at, size) => { let n = 0; for (let i = size - 1; i >= 0; i--) n = n * 256 + b[at + i]; return n; };
function online() {
  const list = $.NSMutableData.dataWithLength(64), count = $.NSMutableData.dataWithLength(4);
  if ($.CGGetOnlineDisplayList(16, list.mutableBytes, count.mutableBytes) !== 0) return [];
  const raw = bytes(list), n = number(bytes(count), 0, 4);
  return Array.from({ length: n }, (_, i) => number(raw, i * 4, 4));
}
function configure(pairs) {
  const ref = $.NSMutableData.dataWithLength(8);
  if ($.CGBeginDisplayConfiguration(ref.mutableBytes) !== 0) return false;
  const config = number(bytes(ref), 0, 8);
  for (const [id, master] of pairs) if ($.CGConfigureDisplayMirrorOfDisplay(config, id, master) !== 0) { $.CGCancelDisplayConfiguration(config); return false; }
  return $.CGCompleteDisplayConfiguration(config, 1) === 0;
}
function run(argv) {
  const ids = online();
  if (argv[0] === 'restore') {
    const pairs = JSON.parse(argv[1]).filter((p) => ids.includes(p[0]) && ids.includes(p[1]));
    return JSON.stringify({ ok: pairs.length > 0 && configure(pairs) });
  }
  const mirrored = ids.map((id) => [id, $.CGDisplayMirrorsDisplay(id)]).filter((p) => p[1] !== 0);
  if (argv[0] !== 'separate' || !mirrored.length) return JSON.stringify({ ok: false, mirrored: mirrored, online: ids.length });
  return JSON.stringify({ ok: configure(mirrored.map((p) => [p[0], 0])), mirrored: mirrored, online: ids.length });
}
`;
const args = (...argv) => ["-l", "JavaScript", "-e", SCRIPT, ...argv];
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const validPairs = (pairs) => Array.isArray(pairs) && pairs.length > 0 &&
  pairs.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isSafeInteger(n) && n > 0));

/** Separate every mirrored display. Resolves { ok, mirrored: [[display, master]], online }, or null if macOS refused. */
function separate() {
  return new Promise((resolve) => execFile("/usr/bin/osascript", args("separate"), { timeout: 8000 }, (err, out) => resolve(err ? null : parse(out))));
}
/** Put the mirroring back as it was. Synchronous, so it also completes while the app is quitting. */
function restore(pairs) {
  if (!validPairs(pairs)) return false;
  const r = spawnSync("/usr/bin/osascript", args("restore", JSON.stringify(pairs)), { timeout: 8000, encoding: "utf8" });
  return Boolean(parse(r.stdout)?.ok);
}
module.exports = { separate, restore, validPairs };
