#!/usr/bin/env node
/**
 * 小金桌面提醒 CLI —— 一行命令把任意脚本的提醒推到桌宠上。
 *
 * 用法：
 *   node scripts/pet-notify.mjs "构建完成" "前端打包已通过，耗时 12s"
 *   node scripts/pet-notify.mjs "告警" "接口 500" --action 05_生气
 *   node scripts/pet-notify.mjs "CI" "流水线失败" --source GitHub --url https://github.com/org/repo/actions
 *   node scripts/pet-notify.mjs "日报" "该写今天的总结了" --duration 8000
 */

const DEFAULTS = {
  port: 19820,
  action: undefined,
  duration: undefined,
  source: undefined,
  url: undefined,
  linkLabel: "打开",
};

function parseArgs(argv) {
  const positional = [];
  const opts = { ...DEFAULTS };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      i += 1;
      return v;
    };

    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "-a":
      case "--action":
        opts.action = next();
        break;
      case "-d":
      case "--duration":
        opts.duration = Number(next());
        break;
      case "-s":
      case "--source":
        opts.source = next();
        break;
      case "-u":
      case "--url":
        opts.url = next();
        break;
      case "-l":
      case "--link-label":
        opts.linkLabel = next();
        break;
      case "--port":
        opts.port = Number(next());
        break;
      default:
        if (arg.startsWith("--")) throw new Error(`未知参数 ${arg}`);
        positional.push(arg);
    }
  }

  return { positional, opts };
}

const HELP = `小金桌面提醒 CLI

用法: node scripts/pet-notify.mjs "标题" "内容" [选项]

选项:
  -a, --action <id>      指定动作，如 03_开心 / 05_生气 / 01_吃饭
  -d, --duration <ms>    气泡与动作持续毫秒数（默认 6000）
  -s, --source <name>    来源标识，配合设置里的「来源」规则匹配
  -u, --url <url>        在气泡里加一个打开链接的按钮
  -l, --link-label <t>   按钮文案（默认「打开」）
      --port <n>         默认 19820
  -h, --help             显示这段帮助

示例:
  node scripts/pet-notify.mjs "构建完成" "已通过，耗时 12s"
  node scripts/pet-notify.mjs "告警" "接口返回 500" -a 05_生气 -s jenkins
`;

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`✖ ${err.message}`);
    console.error(HELP);
    process.exit(1);
  }

  const { positional, opts } = parsed;
  if (opts.help) {
    console.log(HELP);
    return;
  }

  const body = positional[1] ?? positional[0];
  if (!body) {
    console.error("✖ 至少需要一个参数作为正文内容");
    console.error(HELP);
    process.exit(1);
  }
  const title = positional.length >= 2 ? positional[0] : undefined;

  const payload = { body };
  if (title) payload.title = title;
  if (opts.action) payload.action = opts.action;
  if (opts.duration) payload.durationMs = opts.duration;
  if (opts.source) payload.source = opts.source;
  if (opts.url) payload.actions = [{ label: opts.linkLabel, url: opts.url }];

  const endpoint = `http://127.0.0.1:${opts.port}/notify`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(`✖ 推送失败 (${res.status}): ${text}`);
      process.exit(1);
    }
    console.log(`✔ 已推送到小金：${title ? title + " · " : ""}${body}`);
  } catch (err) {
    const reason = err?.name === "AbortError" ? "请求超时" : err.message;
    console.error(`✖ 连不上 http://127.0.0.1:${opts.port} —— 小金是不是没在运行？（${reason}）`);
    process.exit(1);
  } finally {
    clearTimeout(timer);
  }
}

main();
