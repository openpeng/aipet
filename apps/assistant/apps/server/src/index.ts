import { serve } from "@hono/node-server";
import path from "node:path";
import { ForegroundAssistant } from "./agent/assistant.js";
import { createApp } from "./app.js";
import {
  loadChannelsFile,
  type WebhookChannelFile,
} from "./channels/channel-files.js";
import { WebhookChannel } from "./channels/webhook-channel.js";
import { LocalNotifyChannel } from "./channels/local-notify-channel.js";
import { PetDesktopChannel } from "./channels/pet-desktop-channel.js";
import { SchedulerChannel } from "./channels/scheduler-channel.js";
import { loadConfig } from "./config.js";
import { backupDatabaseIfNeeded, openDatabase } from "./db/database.js";
import { Store } from "./db/repositories.js";
import { createExtensionLayer } from "./extensions.js";
import { loadFlowsFile, syncFlowsFile } from "./flow/flow-files.js";
import { BatchIngestQueue } from "./ingest/batch-queue.js";
import { IngestPipeline } from "./ingest/ingest-pipeline.js";
import { PiRouter } from "./llm/pi-client.js";
import { ReminderService } from "./notify/reminder-service.js";
import { PluginHost } from "./plugins/host.js";
import { createProbeRunner } from "./watch/probes.js";
import { WatchRunner } from "./watch/watch-runner.js";

const config = loadConfig();
const db = openDatabase(config.dbPath);
backupDatabaseIfNeeded(config.dbPath);

const store = new Store(db);
const pi = new PiRouter(config, store);
let pluginHost: PluginHost | null = null;
const ingest = new IngestPipeline(
  store,
  pi,
  () => pluginHost?.getExtractionExtensions() ?? [],
);
const batchQueue = new BatchIngestQueue(config.ingest, store, ingest);
const assistant = new ForegroundAssistant(store, pi);

// 出站提醒通道：本地通知兜底 + 桌宠本地 Webhook。
const localNotify = new LocalNotifyChannel(
  path.join(config.dataDir, "notify.log"),
  config.localNotify,
);
const petDesktop = new PetDesktopChannel(config.petDesktop);
// 出站通道统一从 ChannelRegistry 动态获取（见下方 setChannelProvider），
// 这样插件注册的出站通道也会自动参与提醒分发。
const reminder = new ReminderService(config.reminder, store, []);

const scheduler = new SchedulerChannel(config.scheduler);

// 唯一事件链路：所有入站/插件事件经共享 EventBus 派发到流程引擎。
const extension = createExtensionLayer({
  store,
  reminder,
  localNotify,
  extraChannels: [petDesktop],
  extraConnectors: [],
});
scheduler.setEventBus(extension.eventBus);
extension.channelRegistry.register(scheduler);
reminder.setChannelProvider(() => extension.channelRegistry.list());

// 巡检框架（内核内置 http 探针；插件可注册更多探针类型）。
const watchRunner = new WatchRunner({
  store,
  eventBus: extension.eventBus,
  probeRunner: createProbeRunner(),
});

// 声明式 webhook 通道（channels.yaml 驱动；加载失败仅告警、不影响启动）。
let webhookChannels: WebhookChannelFile[] = [];
try {
  webhookChannels = loadChannelsFile(config.channelsFile);
  if (webhookChannels.length > 0) {
    console.log(
      `[channels] loaded ${webhookChannels.length} webhook channel(s) from ${config.channelsFile}`,
    );
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[channels] failed to load ${config.channelsFile}: ${msg}`);
}
for (const wc of webhookChannels) {
  if (extension.channelRegistry.get(wc.id)) {
    console.warn(`[channels] skipped ${wc.id}: 通道 id 已被占用`);
    continue;
  }
  extension.channelRegistry.register(
    new WebhookChannel(
      wc.id,
      {
        secret: wc.secret,
        verify: wc.verify,
        mapping: {
          text: wc.mappingText,
          chat: wc.mappingChat,
          sender: wc.mappingSender,
        },
        defaultScope: wc.defaultScope,
      },
      extension.eventBus,
    ),
  );
}

assistant.setExtension(extension);

pluginHost = new PluginHost({
  store,
  extension,
  assistant,
  reminder,
  ingest,
  batchQueue,
  dataDir: config.dataDir,
  pluginsDir: config.pluginsDir,
  pluginDataDir: config.pluginDataDir,
  catalogDir: config.pluginCatalogDir,
});
await pluginHost.init();

// 流程定义（YAML 优先；没有文件时把当前 DB 定义写出来，便于版本管理）。
try {
  const loaded = loadFlowsFile(store, config.flowsFile);
  if (loaded === 0) {
    syncFlowsFile(store, config.flowsFile);
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[flows] failed to load ${config.flowsFile}: ${msg}`);
}

batchQueue.startPeriodicSweep();
reminder.start();
extension.channelRegistry.startAll();
watchRunner.start();
extension.flowEngine?.start();

const app = createApp({
  store,
  pi,
  ingest,
  batchQueue,
  assistant,
  reminder,
  extension,
  flowsFile: config.flowsFile,
  flowTemplatesDir: config.flowTemplatesDir,
  channelsFile: config.channelsFile,
  webDistDir: config.webDistDir,
  pluginHost: pluginHost ?? undefined,
});

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(
      `[assistant-server] listening on http://${info.address}:${info.port} | data=${config.dataDir} | LLM=${pi.isConfigured("L1") ? `${config.l1.provider}/${config.l1.model}` : "heuristic/local"} | chat=${pi.isConfigured("L3") ? config.l3.model : "local-fallback"}`,
    );
  },
);

function shutdown() {
  void pluginHost?.deactivateAll();
  watchRunner.stop();
  extension.flowEngine?.stop();
  reminder.stop();
  extension.channelRegistry.stopAll();
  batchQueue.stop();
  server.close();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
