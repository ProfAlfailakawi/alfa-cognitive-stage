// Runs the native listener for the lecturer's console and passes its events on. One listener at a time.
"use strict";
const { spawn } = require("child_process");
const fs = require("fs");

function createSpeech({ helper, send }) {
  let child = null;
  function stop() {
    const old = child; child = null;
    if (old) { try { old.stdin.end(); old.kill(); } catch {} }
    return { ok: true };
  }
  function start(session, lang) {
    stop();
    if (!Number.isSafeInteger(session) || !fs.existsSync(helper)) return { ok: false };
    const proc = spawn(helper, [/^[a-z]{2}(-[A-Z]{2})?$/.test(lang) ? lang : "ar-KW"], { stdio: ["pipe", "pipe", "ignore"] });
    child = proc;
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { if (child === proc) send({ ...JSON.parse(line), session }); } catch {}
      }
    });
    proc.on("error", () => {});
    proc.on("close", () => { if (child === proc) { child = null; send({ type: "end", session }); } });
    return { ok: true };
  }
  return { start, stop };
}
module.exports = { createSpeech };
