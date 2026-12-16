import {
  completeSimple,
  getModel,
  streamSimple,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai/compat";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AppConfig, LlmTierConfig } from "../config.js";
import type { Store } from "../db/repositories.js";

function inferApiAndBaseUrl(tier: LlmTierConfig): {
  api: Api;
  baseUrl: string;
} {
  const p = tier.provider.toLowerCase();
  if (p === "anthropic") {
    return {
      api: "anthropic-messages",
      baseUrl: tier.baseUrl || "https://api.anthropic.com",
    };
  }
  if (p === "google" || p === "gemini") {
    return {
      api: "google-generative-ai",
      baseUrl:
        tier.baseUrl || "https://generativelanguage.googleapis.com/v1beta",
    };
  }
  if (p === "deepseek") {
    return {
      api: "openai-completions",
      baseUrl: tier.baseUrl || "https://api.deepseek.com/v1",
    };
  }
  return {
    api: "openai-completions",
    baseUrl: tier.baseUrl || "https://api.openai.com/v1",
  };
}

export function resolvePiModel(tier: LlmTierConfig): Model<Api> {
  if (!tier.baseUrl) {
    try {
      const builtin = getModel(
        tier.provider as Parameters<typeof getModel>[0],
        tier.model as never,
      );
      if (builtin) return builtin as Model<Api>;
    } catch {
      // fall through to custom Model object
    }
  }
  const { api, baseUrl } = inferApiAndBaseUrl(tier);
  return {
    id: tier.model,
    name: tier.model,
    api,
    provider: tier.provider,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
}

export function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text",
    )
    .map((part) => part.text)
    .join("\n")
    .trim();
}

export class PiRouter {
  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
  ) {}

  isConfigured(tier: "L1" | "L3" = "L1"): boolean {
    const cfg = tier === "L1" ? this.config.l1 : this.config.l3;
    return Boolean(cfg.apiKey);
  }

  getTierConfig(tier: "L1" | "L3"): LlmTierConfig {
    return tier === "L1" ? this.config.l1 : this.config.l3;
  }

  getModel(tier: "L1" | "L3"): Model<Api> {
    return resolvePiModel(this.getTierConfig(tier));
  }

  /**
   * Stateless one-shot completion via pi-ai (used by background L1 ingest pipeline).
   */
  async completeOnce(input: {
    tier: "L1" | "L3";
    systemPrompt: string;
    userPrompt: string;
    purpose: string;
    temperature?: number;
  }): Promise<string> {
    const cfg = this.getTierConfig(input.tier);
    const model = resolvePiModel(cfg);
    const context: Context = {
      systemPrompt: input.systemPrompt,
      messages: [
        {
          role: "user",
          content: input.userPrompt,
          timestamp: Date.now(),
        },
      ],
    };

    const options: SimpleStreamOptions = {
      apiKey: cfg.apiKey,
      temperature: input.temperature ?? 0.1,
    };

    const msg = await completeSimple(model, context, options);
    if (msg.stopReason === "error") {
      throw new Error(msg.errorMessage || "Pi model call failed");
    }

    this.store.logLlmUsage({
      tier: input.tier,
      model: model.id,
      promptTokens: msg.usage?.input ?? 0,
      completionTokens: msg.usage?.output ?? 0,
      purpose: input.purpose,
    });

    return extractAssistantText(msg);
  }

  /**
   * Stream function for pi-agent-core foreground Agent.
   */
  createAgentStreamFn(tier: "L1" | "L3" = "L3"): StreamFn {
    const cfg = this.getTierConfig(tier);
    return (model, context, options) =>
      streamSimple(model, context as unknown as Context, {
        ...options,
        apiKey: options?.apiKey ?? cfg.apiKey,
      });
  }
}
