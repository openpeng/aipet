#!/usr/bin/env node
/**
 * 隐私与交付门禁扫描（Phase 1 起在 CI / 发版前运行）。
 *
 * 用法：
 *   node scripts/privacy-scan.mjs
 *   PRIVACY_DENYLIST_FILE=D:/private/denylist.txt node scripts/privacy-scan.mjs
 *   node scripts/privacy-scan.mjs --require-denylist
 *
 * 说明：
 * - 词表文件每行一个词（# 开头为注释），放在私有 CI / 本机，**不要提交进公共仓库**；
 * - 默认扫描桌宠前端、Rust 壳、助理内核源码与构建产物、工作流与脚本；
 *   内部规划文档（docs/）不在此列；
 * - 同时拦截密钥/数据库/备份等敏感文件被误提交。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const requireDenylist = args.has("--require-denylist");

const SCAN_ROOTS = [
  "apps/assistant/packages",
  "apps/assistant/apps/server/src",
  "apps/assistant/apps/server/package.json",
  "apps/assistant/apps/web/src",
  "apps/assistant/apps/web/package.json",
  "apps/assistant/apps/web/index.html",
  "apps/assistant/flows",
  "apps/assistant/channels",
  "apps/assistant/plugins-examples",
  "apps/assistant/scripts",
  "apps/assistant/tools",
  "apps/assistant/build",
  "apps/assistant/apps/web/dist",
  "apps/pet-desktop/src",
  "apps/pet-desktop/src-tauri/src",
  "apps/pet-desktop/src-tauri/tauri.conf.json",
  "apps/pet-desktop/src-tauri/Cargo.toml",
  "apps/pet-desktop/src-tauri/resources/assistant",
  "apps/pet-desktop/package.json",
  ".github/workflows",
  "scripts",
];

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  "__pycache__",
  ".next",
  "coverage",
]);
const SKIP_FILES = new Set(["privacy-scan.mjs", "pnpm-lock.yaml", "package-lock.json"]);
const TEXT_EXT = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md", ".css", ".html",
  ".rs", ".toml", ".yml", ".yaml", ".ps1", ".sh", ".sql", ".txt", ".mts",
]);
const SENSITIVE_FILE_RE = /(^|[\\/])(\.env(\..+)?|chat_secret\.txt|pending_inputs\.json)$|\.(db|db-wal|db-shm|bak)$/i;
const SECRET_PATTERNS = [
  { name: "openai-like-key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: "bearer-token", re: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g },
  { name: "private-key", re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
];

function loadDenylist() {
  const file = process.env.PRIVACY_DENYLIST_FILE?.trim();
  const inline = process.env.PRIVACY_DENYLIST_TEXT?.trim();
  if (!file && !inline) {
    if (requireDenylist) {
      console.error("[privacy-scan] 缺少 PRIVACY_DENYLIST_FILE / PRIVACY_DENYLIST_TEXT（词表）");
      process.exit(2);
    }
    console.warn("[privacy-scan] 未配置隐私词表，跳过词表扫描（仅执行密钥/数据文件扫描）");
    return [];
  }
  if (file && !fs.existsSync(file)) {
    console.error(`[privacy-scan] 词表文件不存在：${file}`);
    process.exit(2);
  }
  const raw = file ? fs.readFileSync(file, "utf8") : inline;
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function termToRegex(term) {
  const ascii = /^[a-z0-9_]+$/i.test(term);
  if (ascii) {
    return new RegExp(`(?<![a-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9_])`, "i");
  }
  return new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

const denylist = loadDenylist().map((term) => ({ term, re: termToRegex(term) }));

/**
 * 可选放行表：PRIVACY_ALLOWLIST_FILE，每行 `词|路径片段`。
 * 仅用于第三方依赖/通用桌面软件名等已人工复核的非泄漏命中，例如：
 *   example|apps/assistant/build/server.mjs
 */
function loadAllowlist() {
  const file = process.env.PRIVACY_ALLOWLIST_FILE?.trim();
  const inline = process.env.PRIVACY_ALLOWLIST_TEXT?.trim();
  let raw = "";
  if (file && fs.existsSync(file)) raw = fs.readFileSync(file, "utf8");
  else if (inline) raw = inline;
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const idx = l.indexOf("|");
      return idx > 0
        ? { term: l.slice(0, idx).trim().toLowerCase(), pathPart: l.slice(idx + 1).trim() }
        : { term: l.toLowerCase(), pathPart: "" };
    });
}
const allowlist = loadAllowlist();
function isAllowed(term, rel) {
  const t = term.toLowerCase();
  return allowlist.some(
    (a) => (a.term === t || (a.term.startsWith("secret:") && t.startsWith("secret:") && a.term.includes(t.slice(7)))) &&
      (a.pathPart === "" || rel.includes(a.pathPart)),
  );
}

let scannedFiles = 0;
let scannedBytes = 0;
const hits = [];
const sensitiveFiles = [];

function walk(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    const base = path.basename(p);
    if (SKIP_DIRS.has(base)) return;
    for (const name of fs.readdirSync(p)) walk(path.join(p, name));
    return;
  }
  if (!st.isFile()) return;
  const base = path.basename(p);
  if (SKIP_FILES.has(base)) return;
  const rel = path.relative(repoRoot, p).replace(/\\/g, "/");
  scannedFiles += 1;

  if (SENSITIVE_FILE_RE.test(rel)) {
    sensitiveFiles.push(rel);
    return;
  }
  const ext = path.extname(p).toLowerCase();
  if (!TEXT_EXT.has(ext) && base !== "Dockerfile") return;
  if (st.size > 30 * 1024 * 1024) {
    console.warn(`[privacy-scan] skip large file: ${rel} (${st.size} bytes)`);
    return;
  }
  let text;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch {
    return;
  }
  scannedBytes += st.size;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { term, re } of denylist) {
      if (re.test(line) && !isAllowed(term, rel)) {
        hits.push({ file: rel, line: i + 1, term, excerpt: line.trim().slice(0, 160) });
      }
    }
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      if (re.test(line)) {
        hits.push({ file: rel, line: i + 1, term: `secret:${name}`, excerpt: "[redacted]" });
      }
    }
  }
}

for (const relRoot of SCAN_ROOTS) {
  const abs = path.join(repoRoot, relRoot);
  if (!fs.existsSync(abs)) continue;
  walk(abs);
}

console.log(
  `[privacy-scan] roots=${SCAN_ROOTS.length} files=${scannedFiles} bytes=${scannedBytes} denylist=${denylist.length}`,
);
if (sensitiveFiles.length > 0) {
  console.error("[privacy-scan] 敏感/数据文件被包含在扫描范围：");
  for (const f of sensitiveFiles) console.error(`  - ${f}`);
}
if (hits.length > 0) {
  console.error(`[privacy-scan] 命中 ${hits.length} 处：`);
  for (const h of hits.slice(0, 80)) {
    console.error(`  ${h.file}:${h.line} [${h.term}] ${h.excerpt}`);
  }
  if (hits.length > 80) console.error(`  ... 另有 ${hits.length - 80} 处`);
}
if (sensitiveFiles.length > 0 || hits.length > 0) {
  process.exit(1);
}
console.log("[privacy-scan] OK");
