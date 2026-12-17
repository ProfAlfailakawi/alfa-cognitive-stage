// Build ALFA.app for macOS (unsigned). The app is a thin native host: it finds this ALFA folder
// (lectures, library, import tools stay here) and runs its server. Usage: npm run build:mac
// Output: dist/ALFA-darwin-<arch>/ALFA.app. Signing and notarization are NOT done here.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const v = JSON.parse(readFileSync(join(root, "desktop/versions.json"), "utf8"));
const arch = process.argv.includes("--x64") ? "x64" : process.argv.includes("--universal") ? "universal" : process.arch === "arm64" ? "arm64" : "x64";
const output = process.env.ALFA_BUILD_OUTPUT || join(root, "dist");
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(output, ".stage-"));
for (const f of ["main.cjs", "preload.cjs", "display-manager.cjs", "mirroring.cjs", "live-status.cjs", "speech.cjs"]) cpSync(join(root, "desktop", f), join(stage, f));
writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "alfa", productName: "ALFA", version: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, main: "main.cjs" }, null, 2));
// The native listener ships beside the app; macOS asks the lecturer once for the microphone and for speech recognition.
const helper = join(output, "alfa-speech");
const swift = spawnSync("swiftc", ["-O", join(root, "desktop/speech-helper.swift"), "-o", helper,
  "-target", `${arch === "x64" ? "x86_64" : "arm64"}-apple-macos12`], { stdio: "inherit" });
if (swift.status !== 0) process.exit(swift.status || 1);
const plist = join(output, "speech.plist");
writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>NSMicrophoneUsageDescription</key><string>ALFA يستمع لشرحك ليعرض المشاهد والأوامر، دون حفظ الصوت.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>ALFA يحوّل كلامك إلى نص على هذا الجهاز لتنفيذ أوامرك.</string>
</dict></plist>`);
const args = ["--yes", `@electron/packager@${v.packager}`, stage, "ALFA", "--platform=darwin", `--arch=${arch}`,
  `--electron-version=${v.electron}`, "--out", output, "--overwrite", "--app-bundle-id=edu.alfa.cognitive-stage",
  "--app-category-type=public.app-category.education", "--asar",
  `--extra-resource=${helper}`, `--extend-info=${plist}`];
const r = spawnSync("npx", args, { cwd: root, stdio: "inherit" });
rmSync(stage, { recursive: true, force: true });
rmSync(helper, { force: true }); rmSync(plist, { force: true });
if (r.status !== 0) process.exit(r.status || 1);
// A local (ad-hoc) signature over the whole bundle, so macOS remembers permissions for ALFA and not for "Electron".
if (process.platform === "darwin") {
  const signed = spawnSync("codesign", ["--force", "--deep", "--sign", "-", join(output, `ALFA-darwin-${arch}`, "ALFA.app")], { stdio: "inherit" });
  if (signed.status !== 0) process.exit(signed.status || 1);
}
console.log(`\nALFA.app جاهز في ${output}/ALFA-darwin-${arch}/ (غير موقّع من Apple: أول تشغيل بالضغط بالزر الأيمن ← فتح).`);
