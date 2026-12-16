import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const petDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(petDir, "..", "..");
const assistantDir = path.join(repoRoot, "apps", "assistant");
const resDir = path.join(petDir, "src-tauri", "resources", "assistant");

function run(cmd, args, cwd) {
  console.log(`[prepare-assistant] ${cmd} ${args.join(" ")} (cwd=${cwd})`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
}

run("pnpm", ["--filter", "@aibotnote/web", "build"], assistantDir);
run("node", ["tools/bundle-server.mjs"], assistantDir);

const serverBundle = path.join(assistantDir, "build", "server.mjs");
const webDist = path.join(assistantDir, "apps", "web", "dist");
const templatesDir = path.join(assistantDir, "flows", "templates");
const examplesDir = path.join(assistantDir, "plugins-examples");
if (!fs.existsSync(serverBundle)) throw new Error(`missing ${serverBundle}`);
if (!fs.existsSync(path.join(webDist, "index.html"))) throw new Error("missing web dist");

fs.rmSync(resDir, { recursive: true, force: true });
fs.mkdirSync(resDir, { recursive: true });
fs.writeFileSync(
  path.join(resDir, "README.md"),
  [
    "# resources/assistant（生成目录）",
    "",
    "由 `apps/pet-desktop/scripts/prepare-assistant-resources.mjs` 生成（server.mjs / web/ / flows/ / node/），生成物不入库。",
    "未生成资源时，开发模式回退到 apps/assistant 的 tsx 直跑。",
    "",
  ].join("\n"),
  "utf8",
);

fs.copyFileSync(serverBundle, path.join(resDir, "server.mjs"));
fs.cpSync(webDist, path.join(resDir, "web"), { recursive: true });
fs.mkdirSync(path.join(resDir, "flows", "templates"), { recursive: true });
for (const name of fs.readdirSync(templatesDir)) {
  if (name.endsWith(".yaml") || name.endsWith(".yml")) {
    fs.copyFileSync(path.join(templatesDir, name), path.join(resDir, "flows", "templates", name));
  }
}
if (fs.existsSync(examplesDir)) {
  fs.cpSync(examplesDir, path.join(resDir, "plugins-examples"), { recursive: true });
}

// Bundle the Node runtime used by the sidecar (must be Node >= 24 for node:sqlite).
const nodeBinDir = path.join(resDir, "node");
fs.mkdirSync(nodeBinDir, { recursive: true });
const nodeTarget = path.join(nodeBinDir, process.platform === "win32" ? "node.exe" : "node");
fs.copyFileSync(process.execPath, nodeTarget);

console.log(
  `[prepare-assistant] staged ${resDir} (node ${process.version}, server ${(fs.statSync(serverBundle).size / 1024 / 1024).toFixed(2)} MB)`,
);
