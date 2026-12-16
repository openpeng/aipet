import path from "node:path";
import { ForegroundAssistant } from "./agent/assistant.js";
import { createApp } from "./app.js";
import { LocalNotifyChannel } from "./channels/local-notify-channel.js";
import type { AppConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { Store } from "./db/repositories.js";
import { createExtensionLayer } from "./extensions.js";
import { BatchIngestQueue } from "./ingest/batch-queue.js";
import { IngestPipeline } from "./ingest/ingest-pipeline.js";
import { PiRouter } from "./llm/pi-client.js";
import { PluginHost } from "./plugins/host.js";

/**
 * Shared in-memory test harness mirroring production wiring (index.ts).
 * Core-only: no provider-specific plugins/connectors are registered.
 */
export function createTestApp(
  overrides: {
    flowTemplatesDir?: string;
    plugins?: {
      dataDir: string;
      pluginsDir?: string;
      pluginDataDir?: string;
      catalogDir?: string;
    };
  } = {},
) {
  const db = openDatabase(":memory:");
  const config: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir: ":memory:",
    dbPath: ":memory:",
    flowsFile: ":memory:",
    flowTemplatesDir: overrides.flowTemplatesDir ?? ":memory:",
    webDistDir: ":memory:",
    pluginsDir: ":memory:/plugins",
    pluginDataDir: ":memory:/plugin-data",
    pluginCatalogDir: ":memory:/catalog",
    l1: { provider: "openai", model: "gpt-4o-mini", baseUrl: "", apiKey: "" },
    l3: { provider: "openai", model: "gpt-4o-mini", baseUrl: "", apiKey: "" },
    ingest: { batchWindowMs: 60000, batchMaxSize: 20 },
    reminder: { enabled: false, pinnedStaleHours: 4 },
    channelsFile: ":memory:",
    scheduler: { everyMinutes: 0, at: "" },
    localNotify: { popup: false },
    petDesktop: {
      enabled: false,
      url: "",
      source: "assistant",
      action: "",
      timeoutMs: 2000,
      suppressToast: true,
    },
  };
  const store = new Store(db);
  const pi = new PiRouter(config, store);
  const ingest = new IngestPipeline(store, pi);
  const batchQueue = new BatchIngestQueue(config.ingest, store, ingest);
  const assistant = new ForegroundAssistant(store, pi);
  const localNotify = new LocalNotifyChannel(
    path.join(config.dataDir, "notify.log"),
    config.localNotify,
  );
  const extension = createExtensionLayer({
    store,
    localNotify,
  });
  let pluginHost: PluginHost | undefined;
  if (overrides.plugins) {
    pluginHost = new PluginHost({
      store,
      extension,
      assistant,
      ingest,
      batchQueue,
      dataDir: overrides.plugins.dataDir,
      pluginsDir: overrides.plugins.pluginsDir,
      pluginDataDir: overrides.plugins.pluginDataDir,
      catalogDir: overrides.plugins.catalogDir,
    });
  }
  const app = createApp({
    store,
    pi,
    ingest,
    batchQueue,
    assistant,
    extension,
    flowsFile: config.flowsFile,
    flowTemplatesDir: config.flowTemplatesDir,
    channelsFile: config.channelsFile,
    pluginHost,
  });
  return { app, store, config, pi, ingest, extension, assistant, pluginHost };
}
