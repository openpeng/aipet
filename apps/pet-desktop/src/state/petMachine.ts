export interface PetStateSpec {
  label?: string;
  group?: string;
  quickBar?: boolean;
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
  canvasSize: [number, number];
  states: Record<string, PetStateSpec>;
}

export interface ActionItem {
  id: string;
  label: string;
  group: string;
  quickBar: boolean;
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
