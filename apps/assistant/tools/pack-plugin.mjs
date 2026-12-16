#!/usr/bin/env node
/**
 * 打包 .aibotplugin（zip：manifest.json + dist/ + 可选 ui/、flows/）。
 *
 * 用法：
 *   node tools/pack-plugin.mjs <pluginDir> [output.aibotplugin]
 *   node tools/pack-plugin.mjs ../my-plugin
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { zipSync } from "fflate";

const [, , pluginDirArg, outArg] = process.argv;
if (!pluginDirArg) {
  console.error("用法: node tools/pack-plugin.mjs <pluginDir> [output.aibotplugin]");
  process.exit(2);
}
const pluginDir = path.resolve(pluginDirArg);
const manifestPath = path.join(pluginDir, "manifest.json");
if (!fs.existsSync(manifestPath)) {
  console.error(`缺少 ${manifestPath}`);
  process.exit(1);
}
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
} catch {
  console.error("manifest.json 不是合法 JSON");
  process.exit(1);
}
if (!/^[a-z][a-z0-9_]{0,31}$/.test(String(manifest.id ?? ""))) {
  console.error("manifest.id 必须匹配 ^[a-z][a-z0-9_]{0,31}$");
  process.exit(1);
}
if (manifest.apiVersion !== 1) {
  console.error("manifest.apiVersion 必须为 1");
  process.exit(1);
}
if (manifest.entry) {
  const entry = path.resolve(pluginDir, String(manifest.entry));
  if (!entry.startsWith(pluginDir + path.sep) || !fs.existsSync(entry)) {
    console.error(`manifest.entry 指向的入口不存在：${manifest.entry}`);
    process.exit(1);
  }
}

function collect(dir, prefix = "", out = {}) {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === ".DS_Store") continue;
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.lstatSync(full);
    if (st.isDirectory()) collect(full, rel, out);
    else if (st.isFile()) out[rel] = new Uint8Array(fs.readFileSync(full));
  }
  return out;
}

const files = collect(pluginDir);
const zipped = zipSync(files, { level: 6 });
const outFile = path.resolve(
  outArg || `${manifest.id}-${manifest.version || "0.0.0"}.aibotplugin`,
);
fs.writeFileSync(outFile, zipped);
const sha256 = crypto.createHash("sha256").update(zipped).digest("hex");
console.log(
  `[pack-plugin] ${manifest.id}@${manifest.version} files=${Object.keys(files).length} bytes=${zipped.byteLength}`,
);
console.log(`[pack-plugin] output: ${outFile}`);
console.log(`[pack-plugin] sha256: ${sha256}`);
