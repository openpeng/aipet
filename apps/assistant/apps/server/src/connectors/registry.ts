import { registerRecordSource, unregisterRecordSource } from "@aibotnote/shared";
import type { Connector } from "./types.js";

/**
 * Registry of external system adapters.
 * Each connector id is also a valid record source: registering adds it to the
 * runtime source registry, unregistering removes it again.
 */
export class ConnectorRegistry {
  private readonly connectors = new Map<string, Connector>();

  register(connector: Connector): void {
    if (!/^[a-z][a-z0-9_]*$/.test(connector.id)) {
      throw new Error(
        `Connector id 必须是小写字母/数字/下划线：${connector.id}`,
      );
    }
    this.connectors.set(connector.id, connector);
    registerRecordSource(connector.id);
  }

  /** Remove a connector and its record source (plugin disable/uninstall). */
  unregister(id: string): boolean {
    const existed = this.connectors.delete(id);
    if (existed) unregisterRecordSource(id);
    return existed;
  }

  has(id: string): boolean {
    return this.connectors.has(id);
  }

  get(id: string): Connector | undefined {
    return this.connectors.get(id);
  }

  list(): Connector[] {
    return Array.from(this.connectors.values());
  }

  resolve(type: string): { connector: Connector; action: string } | null {
    const idx = type.indexOf(".");
    if (idx <= 0) return null;
    const connector = this.connectors.get(type.slice(0, idx));
    if (!connector) return null;
    return { connector, action: type.slice(idx + 1) };
  }
}
