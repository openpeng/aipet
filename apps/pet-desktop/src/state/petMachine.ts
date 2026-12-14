export interface PetStateSpec {
  label?: string;
  group?: string;
  quickBar?: boolean;
  /** 给模型看的语义说明：什么时候适合做这个动作 */
  description?: string;
  /** 语义标签，便于跨角色包映射：happy / comfort / sleepy ... */
  tags?: string[];
  dir: string;
  frames: string[];
  durationsMs: number[];
  loop: boolean;
  /** 可选：动作音效/台词文件，相对角色包根目录，例如 "audio/hi.mp3" */
  audio?: string;
  /** 可选：音量 0~1，默认 0.7 */
  volume?: number;
}

export interface PetManifest {
  schemaVersion: string;
  id: string;
  name: string;
  /** 可选：说话气泡的署名主体名；缺省时从 name 推断 */
  speaker?: string;
  /** 可选：AI 聊天时注入的角色性格与口吻 */
  persona?: string;
  canvasSize: [number, number];
  states: Record<string, PetStateSpec>;
}

/**
 * 取角色说话时的主体名（气泡落款）。
 * 优先显式 speaker；否则用 name 去掉括号后缀（如「小金（留灯所）」→「小金」）；
 * 都没有时回退到「小金」，保证旧角色包不改也能跑。
 */
export function getSpeakerName(manifest: PetManifest | null | undefined): string {
  const explicit = manifest?.speaker?.trim();
  if (explicit) return explicit;
  const raw = manifest?.name?.trim();
  if (!raw) return "小金";
  const stripped = raw.replace(/[（(][^）)]*[）)]/g, "").trim();
  return stripped || raw;
}

export interface ActionItem {
  id: string;
  label: string;
  group: string;
  quickBar: boolean;
  description?: string;
  tags?: string[];
}

export function getActionLabel(id: string, spec?: PetStateSpec): string {
  if (spec?.label) return spec.label;
  const idx = id.indexOf("_");
  return idx >= 0 ? id.slice(idx + 1) : id;
}

export function extractActionItems(manifest: PetManifest | null): ActionItem[] {
  if (!manifest?.states) return [];
  return Object.entries(manifest.states).map(([id, spec]) => ({
    id,
    label: getActionLabel(id, spec),
    group: spec.group ?? "其他",
    quickBar: Boolean(spec.quickBar),
    description: spec.description,
    tags: spec.tags,
  }));
}

export function groupActionItems(items: ActionItem[]): Record<string, ActionItem[]> {
  const grouped: Record<string, ActionItem[]> = {};
  for (const item of items) {
    if (!grouped[item.group]) grouped[item.group] = [];
    grouped[item.group].push(item);
  }
  return grouped;
}

export interface InstalledPack {
  id: string;
  name: string;
  author: string;
  cover?: string | null;
  actionCount: number;
  active: boolean;
  bundled: boolean;
}

/** 市场目录条目：{ packs: MarketPack[] } 或直接数组 */
export interface MarketPack {
  id?: string;
  name: string;
  author?: string;
  cover?: string;
  url: string;
  description?: string;
}
