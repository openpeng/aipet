import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'web',
  source_meta TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  record_type TEXT NOT NULL DEFAULT 'note',
  processing_status TEXT NOT NULL DEFAULT 'pending',
  error_message TEXT,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_records_created_at ON records(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_occurred_at ON records(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_records_content_hash ON records(content_hash);
CREATE INDEX IF NOT EXISTS idx_records_status ON records(processing_status);

CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
  record_id UNINDEXED,
  content,
  summary,
  tags,
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
  INSERT INTO records_fts(record_id, content, summary, tags)
  VALUES (new.id, new.content, COALESCE(new.summary, ''), new.tags);
END;

CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE ON records BEGIN
  DELETE FROM records_fts WHERE record_id = old.id;
  INSERT INTO records_fts(record_id, content, summary, tags)
  VALUES (new.id, new.content, COALESCE(new.summary, ''), new.tags);
END;

CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
  DELETE FROM records_fts WHERE record_id = old.id;
END;

CREATE TABLE IF NOT EXISTS focuses (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  focus_type TEXT NOT NULL DEFAULT 'todo',
  lifecycle TEXT NOT NULL DEFAULT 'until_done',
  priority TEXT NOT NULL DEFAULT 'active',
  stop_condition TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  current_summary TEXT,
  metric_value REAL,
  due_at TEXT,
  due_text TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_focuses_status ON focuses(status);
CREATE INDEX IF NOT EXISTS idx_focuses_due_at ON focuses(due_at);

CREATE TABLE IF NOT EXISTS focus_events (
  id TEXT PRIMARY KEY,
  focus_id TEXT NOT NULL REFERENCES focuses(id) ON DELETE CASCADE,
  record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  event_summary TEXT NOT NULL,
  delta_json TEXT NOT NULL DEFAULT '{}',
  prev_snapshot_json TEXT,
  status TEXT NOT NULL DEFAULT 'applied',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_focus_events_focus_id ON focus_events(focus_id, created_at DESC);

CREATE TABLE IF NOT EXISTS external_links (
  id TEXT PRIMARY KEY,
  focus_id TEXT NOT NULL REFERENCES focuses(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  external_url TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  synced_at TEXT NOT NULL,
  UNIQUE(provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_external_links_focus_id ON external_links(focus_id);

CREATE TABLE IF NOT EXISTS calendar_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'schedule',
  start_at TEXT NOT NULL,
  end_at TEXT,
  all_day INTEGER NOT NULL DEFAULT 0,
  due_text TEXT,
  recurrence_rule TEXT,
  focus_id TEXT REFERENCES focuses(id) ON DELETE SET NULL,
  source_record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calendar_events_start_at ON calendar_events(start_at);

CREATE TABLE IF NOT EXISTS digests (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  digest_type TEXT NOT NULL DEFAULT 'topic',
  period_date TEXT,
  prompt TEXT NOT NULL,
  content_md TEXT NOT NULL,
  source_record_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_digests_period ON digests(period_date DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS llm_usage_logs (
  id TEXT PRIMARY KEY,
  tier TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  purpose TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS flows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger_json TEXT NOT NULL DEFAULT '{}',
  guard_json TEXT NOT NULL DEFAULT '{}',
  steps_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_flows_enabled ON flows(enabled);

CREATE TABLE IF NOT EXISTS flow_runs (
  id TEXT PRIMARY KEY,
  flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  event_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  step_index INTEGER NOT NULL DEFAULT 0,
  run_at TEXT,
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_flow_runs_flow_id ON flow_runs(flow_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_flow_runs_status ON flow_runs(status, run_at ASC);

CREATE TABLE IF NOT EXISTS pending_actions (
  id TEXT PRIMARY KEY,
  flow_run_id TEXT REFERENCES flow_runs(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  provider TEXT NOT NULL,
  target_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  source_record_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  executed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_actions_status ON pending_actions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pending_actions_flow_run ON pending_actions(flow_run_id);

-- 巡检任务（WatchJob）：事件驱动启动、条件满足自动停止（http 探针；插件可注册更多）。
CREATE TABLE IF NOT EXISTS watch_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  check_json TEXT NOT NULL,
  interval_seconds REAL NOT NULL DEFAULT 60,
  timeout_seconds REAL NOT NULL DEFAULT 600,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  next_run_at TEXT NOT NULL,
  finished_at TEXT,
  last_result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watch_jobs_status ON watch_jobs(status, next_run_at ASC);

-- 已安装插件元数据（代码在 <data>/plugins/<id>/，配置与私有数据在 <data>/plugin-data/<id>/）
CREATE TABLE IF NOT EXISTS installed_plugins (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'file',
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT
);
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA_SQL);
  return db;
}

export function backupDatabaseIfNeeded(dbPath: string): void {
  if (dbPath === ":memory:" || !fs.existsSync(dbPath)) return;
  const backupDir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const target = path.join(backupDir, `aibotnote-${today}.db.bak`);
  if (!fs.existsSync(target)) {
    fs.copyFileSync(dbPath, target);
  }
  // Keep latest 7 daily backups
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith(".db.bak"))
    .sort()
    .reverse();
  for (const stale of files.slice(7)) {
    fs.rmSync(path.join(backupDir, stale), { force: true });
  }
}
