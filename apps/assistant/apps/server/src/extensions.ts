import { ActionRegistry } from "./actions/action-registry.js";
import { ChannelRegistry, type Channel } from "./channels/types.js";
import { ConnectorRegistry } from "./connectors/registry.js";
import type { Connector, NormalizedEvent } from "./connectors/types.js";
import type { ReminderService } from "./notify/reminder-service.js";
import type { LocalNotifyChannel } from "./channels/local-notify-channel.js";
import type { Store } from "./db/repositories.js";
import { EventBus } from "./events/event-bus.js";
import { FlowEngine } from "./flow/flow-engine.js";

export interface ExtensionLayer {
  registry: ConnectorRegistry;
  eventBus: EventBus;
  flowEngine: FlowEngine | null;
  actionRegistry: ActionRegistry | null;
  channelRegistry: ChannelRegistry;
}

/**
 * Builds the extension layer (L1 event bus + L3 flow engine + L4 actions).
 *
 * There is exactly ONE code path: every entry point normalizes and dispatches
 * through the returned EventBus. Plugins contribute connectors, channels,
 * actions and flow templates through this layer (Phase 2 host wiring).
 */
export function createExtensionLayer(opts: {
  store?: Store;
  /** Providers allowed to run without human confirmation (opt-in). */
  autoApproveProviders?: string[];
  reminder?: ReminderService | null;
  localNotify?: LocalNotifyChannel | null;
  /** Extra connectors to register (connector plugins). */
  extraConnectors?: Connector[];
  /** Message channels to register (core channels / channel plugins). */
  extraChannels?: Channel[];
}): ExtensionLayer {
  const channelRegistry = new ChannelRegistry();
  if (opts.localNotify) channelRegistry.register(opts.localNotify);
  for (const channel of opts.extraChannels ?? []) {
    channelRegistry.register(channel);
  }

  const registry = new ConnectorRegistry();
  for (const connector of opts.extraConnectors ?? []) {
    registry.register(connector);
  }

  const eventBus = new EventBus(registry, opts.store);

  if (!opts.store) {
    return {
      registry,
      eventBus,
      flowEngine: null,
      actionRegistry: null,
      channelRegistry,
    };
  }

  const actionRegistry = new ActionRegistry({
    store: opts.store,
    reminder: opts.reminder ?? null,
    localNotify: opts.localNotify ?? null,
    autoApproveProviders: opts.autoApproveProviders,
  });

  const flowEngine = new FlowEngine({
    store: opts.store,
    registry: actionRegistry,
  });
  eventBus.registerHandler(createFlowDispatchHandler(flowEngine));

  return {
    registry,
    eventBus,
    flowEngine,
    actionRegistry,
    channelRegistry,
  };
}

/** Bridges the event bus to the flow engine. */
function createFlowDispatchHandler(flowEngine: FlowEngine) {
  return {
    id: "flow.dispatch",
    accepts: () => true,
    async handle(event: NormalizedEvent) {
      const runIds = await flowEngine.dispatch(event);
      return { accepted: true, flowRunIds: runIds };
    },
  };
}
