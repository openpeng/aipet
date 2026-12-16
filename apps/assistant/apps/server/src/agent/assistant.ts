import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import type { ActionRegistry } from "../actions/action-registry.js";
import { localDateString, type Store } from "../db/repositories.js";
import type { ExtensionLayer } from "../extensions.js";
import { extractAssistantText, type PiRouter } from "../llm/pi-client.js";

export interface ChatResponse {
  reply: string;
  sourceRecordIds: string[];
  mode: "pi-agent" | "local-fallback";
  digestId?: string;
}

/**
 * Build agent tools from the action registry.
 * One generic `run_action` tool covers every registered action, so the tool
 * list grows with the registry instead of with hardcoded code.
 */
export function buildActionTools(registry: ActionRegistry): AgentTool<any>[] {
  const actions = registry.list();
  if (actions.length === 0) return [];

  const runActionTool: AgentTool<any> = {
    name: "run_action",
    label: "执行扩展动作",
    description: `执行一个已注册的扩展动作。可用动作：${actions.join("、")}。涉及外部写操作的动作可能需要人工确认。`,
    parameters: Type.Object({
      actionType: Type.String({ description: `动作标识，可选：${actions.join("、")}` }),
      params: Type.Optional(
        Type.Object(
          {},
          {
            description: "动作参数（对象）",
            additionalProperties: true,
          },
        ),
      ),
    }),
    execute: async (_id, params: Record<string, unknown>) => {
      const actionType = String(params.actionType ?? "").trim();
      if (!actionType) {
        return {
          content: [{ type: "text", text: "缺少 actionType" }],
          details: {},
          isError: true,
        };
      }
      const result = await registry.execute(
        actionType,
        (params.params as Record<string, unknown>) ?? {},
        {
          event: {
            type: "agent_tool",
            source: "agent",
            origin: "manual",
            payload: {},
          },
          guard: {},
          output: {},
        },
      );
      return {
        content: [
          { type: "text", text: JSON.stringify(result.output ?? {}, null, 2) },
        ],
        details: { ok: result.ok, error: result.error },
        isError: !result.ok,
      };
    },
  };

  return [runActionTool];
}

export class ForegroundAssistant {
  private extension?: ExtensionLayer;
  private readonly extraTools = new Map<string, AgentTool<any>>();

  constructor(
    private readonly store: Store,
    private readonly pi: PiRouter,
  ) {}

  /** Shared extension layer (preferred wiring). */
  setExtension(extension: ExtensionLayer): void {
    this.extension = extension;
  }

  /** Register an Agent tool contributed by a plugin (name must be unique). */
  registerTool(tool: AgentTool<any>): void {
    if (this.extraTools.has(tool.name)) {
      throw new Error(`工具名已存在：${tool.name}`);
    }
    this.extraTools.set(tool.name, tool);
  }

  /** Remove a plugin-contributed tool (disable/uninstall cleanup). */
  unregisterTool(name: string): boolean {
    return this.extraTools.delete(name);
  }

  async chat(input: {
    message: string;
    focusId?: string;
    saveAsDigest?: boolean;
    digestTitle?: string;
  }): Promise<ChatResponse> {
    const focusContext = input.focusId
      ? this.store.getFocusById(input.focusId)
      : null;

    if (!this.pi.isConfigured("L3")) {
      return this.localFallback(input, focusContext?.title ?? null);
    }

    const referencedRecordIds = new Set<string>();

    const searchRecordsTool: AgentTool<any> = {
      name: "search_records",
      label: "检索历史记录",
      description:
        "按关键词或日期范围检索本地 SQLite 中的“记一记”原始记录，返回带 recordId 的条目供梳理和溯源。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "关键词（可空）" })),
        fromDate: Type.Optional(
          Type.String({ description: "起始日期 YYYY-MM-DD" }),
        ),
        toDate: Type.Optional(
          Type.String({ description: "结束日期 YYYY-MM-DD" }),
        ),
        limit: Type.Optional(Type.Number({ description: "最多返回条数，默认 20" })),
      }),
      execute: async (_id, params: Record<string, unknown>) => {
        const items = this.store.searchRecords({
          query: typeof params.query === "string" ? params.query : undefined,
          fromDate:
            typeof params.fromDate === "string" ? params.fromDate : undefined,
          toDate: typeof params.toDate === "string" ? params.toDate : undefined,
          limit: typeof params.limit === "number" ? params.limit : 20,
        });
        for (const r of items) referencedRecordIds.add(r.id);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                items.map((r) => ({
                  id: r.id,
                  date: r.occurredAt.slice(0, 10),
                  type: r.recordType,
                  tags: r.tags,
                  summary: r.summary,
                  content: r.content,
                })),
                null,
                2,
              ),
            },
          ],
          details: { count: items.length },
        };
      },
    };

    const listFocusesTool: AgentTool<any> = {
      name: "list_focuses",
      label: "查看我的关注",
      description: "获取当前的关注卡片列表（进度 / 待办 / 监测 / 统计）。",
      parameters: Type.Object({
        status: Type.Optional(
          Type.Union([
            Type.Literal("active"),
            Type.Literal("completed"),
            Type.Literal("all"),
          ]),
        ),
      }),
      execute: async (_id, params: Record<string, unknown>) => {
        const status =
          (params.status as "active" | "completed" | "all" | undefined) ??
          "active";
        const items = this.store.listFocuses({ status, includeDetails: true });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                items.map((f) => ({
                  id: f.id,
                  title: f.title,
                  type: f.focusType,
                  lifecycle: f.lifecycle,
                  priority: f.priority,
                  status: f.status,
                  summary: f.currentSummary,
                  dueAt: f.dueAt,
                  externalLinks: f.externalLinks?.map((l) => ({
                    provider: l.provider,
                    externalId: l.externalId,
                  })),
                })),
                null,
                2,
              ),
            },
          ],
          details: { count: items.length },
        };
      },
    };

    const today = localDateString();

    // Tools are built dynamically from the action registry so that adding an
    // external integration does NOT require touching this file.
    const actionRegistry = this.extension?.actionRegistry;
    const actionTools = actionRegistry ? buildActionTools(actionRegistry) : [];

    const pluginTools = Array.from(this.extraTools.values());
    const tools: AgentTool<any>[] = [
      searchRecordsTool,
      listFocusesTool,
      ...pluginTools,
      ...actionTools,
    ];
    const readToolNames = tools
      .filter((t) => t.name !== "run_action")
      .map((t) => t.name);
    const actionNames = actionRegistry?.list() ?? [];

    const systemPrompt = `你是小金助理 —— 用户的本地个人 AI 助理（负责“理一理”和日常问答）。
当前本地日期：${today}。
规则：
1. 必须先调用本地只读工具（${readToolNames.join(" / ")}）查询真实数据，严禁凭空编造记录。
2. 回答简洁、结构化、中文输出，优先使用要点列表或时间线。
3. 引用具体记录时，在句末标注原始记录编号（例如 \`[rec_xxx]\`），方便用户溯源。
4. 涉及外部写操作时提醒用户在界面中确认。${
      actionNames.length > 0
        ? `\n5. 可用的扩展动作（通过 run_action 调用）：${actionNames.join("、")}。写外部系统的动作会被安全闸门拦截或转人工确认。`
        : ""
    }${
      focusContext
        ? `\n\n用户当前正在查看关注卡片：${focusContext.title}（id=${focusContext.id}，摘要：${focusContext.currentSummary ?? "无"}）。`
        : ""
    }`;

    const agent = new Agent({
      initialState: {
        systemPrompt,
        model: this.pi.getModel("L3"),
        thinkingLevel: "low",
        tools,
      },
      streamFn: this.pi.createAgentStreamFn("L3"),
    });

    await agent.prompt(input.message);
    await agent.waitForIdle();

    const lastAssistant = [...agent.state.messages]
      .reverse()
      .find((m) => m.role === "assistant");

    const reply =
      lastAssistant && lastAssistant.role === "assistant"
        ? extractAssistantText(lastAssistant) || "已完成查询，但未生成文本回复。"
        : "未能获取到模型回复，请检查模型配置。";

    const sourceRecordIds = Array.from(referencedRecordIds);
    let digestId: string | undefined;
    if (input.saveAsDigest) {
      const digest = this.store.createDigest({
        title: input.digestTitle?.trim() || `${today} 梳理报告`,
        digestType: "topic",
        periodDate: today,
        prompt: input.message,
        contentMd: reply,
        sourceRecordIds,
      });
      digestId = digest.id;
    }

    return {
      reply,
      sourceRecordIds,
      mode: "pi-agent",
      digestId,
    };
  }

  private localFallback(
    input: {
      message: string;
      saveAsDigest?: boolean;
      digestTitle?: string;
    },
    focusTitle: string | null,
  ): ChatResponse {
    const today = localDateString();
    const records = this.store.searchRecords({
      query: focusTitle ? focusTitle.replace(/^#\d+\s*/, "").slice(0, 8) : undefined,
      limit: 15,
    });
    const focuses = this.store.listFocuses({ status: "active" });

    const lines: string[] = [
      `> 当前未配置云端 API Key，已使用**本地 SQLite 检索模式**为你梳理（在设置中填入模型 API Key 后将自动启用完整 Agent 推理）。`,
      "",
      `### 当前活跃关注（${focuses.length} 项）`,
      ...focuses.map(
        (f) =>
          `- **${f.title}**（${f.status}）${f.currentSummary ? `：${f.currentSummary}` : ""}`,
      ),
      "",
      `### 最近记录（${records.length} 条）`,
      ...(records.length > 0
        ? records.map(
            (r) =>
              `- [${r.occurredAt.slice(0, 10)}] ${r.summary ?? r.content} \`[${r.id}]\``,
          )
        : ["- 暂无记录，先在顶部“记一记”随手发一条试试！"]),
    ];

    const reply = lines.join("\n");
    const sourceRecordIds = records.map((r) => r.id);
    let digestId: string | undefined;
    if (input.saveAsDigest) {
      const digest = this.store.createDigest({
        title: input.digestTitle?.trim() || `${today} 本地梳理`,
        digestType: "topic",
        periodDate: today,
        prompt: input.message,
        contentMd: reply,
        sourceRecordIds,
      });
      digestId = digest.id;
    }

    return {
      reply,
      sourceRecordIds,
      mode: "local-fallback",
      digestId,
    };
  }
}
