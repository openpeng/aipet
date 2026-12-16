import { describe, expect, it } from "vitest";
import {
  KNOWN_RECORD_SOURCES,
  registerRecordSource,
  unregisterRecordSource,
} from "@aibotnote/shared";
import { createTestApp } from "./test-support.js";
import type { Channel } from "./channels/types.js";
import { ReminderService } from "./notify/reminder-service.js";

async function waitForResult(
  app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> },
  requestId: string,
  timeoutMs = 3000,
) {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const res = await app.request(`/api/pet/input/${requestId}`);
    expect(res.status).toBe(200);
    last = (await res.json()) as Record<string, unknown>;
    if (last.status === "done" || last.status === "failed") return last;
    await new Promise((r) => setTimeout(r, 20));
  }
  return last;
}

describe("assistant core (zero plugins)", () => {
  it("health reports ok and generic sources only", async () => {
    const { app } = createTestApp();
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      sources: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.sources).toContain("pet_desktop");
    expect(body.sources).toContain("web");
    // 零插件内核只暴露内置通用来源，不包含任何外部系统来源
    expect(new Set(body.sources)).toEqual(
      new Set(["web", "pet_desktop", "scheduler", "webhook"]),
    );
  });

  it("accepts pet_desktop as a record source (regression: was rejected with 400)", async () => {
    const { app } = createTestApp();
    const res = await app.request("/api/records", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "明天下午三点评审，先写接口文档",
        source: "pet_desktop",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { record: { source: string; content: string } };
    expect(body.record.source).toBe("pet_desktop");
    expect(body.record.content).toContain("评审");
  });

  it("rejects unknown record sources", async () => {
    const { app } = createTestApp();
    const res = await app.request("/api/records", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "x", source: "unknown_source" }),
    });
    expect(res.status).toBe(400);
  });

  it("pet input note: persists first, acks 202, then extracts asynchronously", async () => {
    const { app, store } = createTestApp();
    const res = await app.request("/api/pet/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "note",
        content: "异常排查：接口报错超时，我先查一下",
        dedupeKey: "k-1",
      }),
    });
    expect(res.status).toBe(202);
    const ack = (await res.json()) as {
      requestId: string;
      recordId: string;
      status: string;
    };
    expect(ack.status).toBe("pending");
    expect(ack.requestId).toBeTruthy();
    expect(ack.recordId).toBeTruthy();

    // persisted immediately
    const stored = store.getRecordById(ack.recordId);
    expect(stored?.source).toBe("pet_desktop");
    expect(stored?.content).toContain("异常排查");

    const result = await waitForResult(app, ack.requestId);
    expect(result.status).toBe("done");
    const outcome = result.outcome as {
      record: { processingStatus: string; summary: string };
      createdFocusId: string | null;
    };
    expect(outcome.record.processingStatus).toBe("processed");
    expect(outcome.record.summary).toBeTruthy();
    expect(outcome.createdFocusId).toBeTruthy();
  });

  it("pet input note dedupes retries with the same dedupeKey and content", async () => {
    const { app } = createTestApp();
    const payload = JSON.stringify({
      kind: "note",
      content: "重复投递测试",
      dedupeKey: "same-key",
    });
    const headers = { "content-type": "application/json" };
    const r1 = await app.request("/api/pet/input", { method: "POST", headers, body: payload });
    const a1 = (await r1.json()) as { requestId: string; recordId: string };
    await waitForResult(app, a1.requestId);

    const r2 = await app.request("/api/pet/input", { method: "POST", headers, body: payload });
    expect(r2.status).toBe(202);
    const a2 = (await r2.json()) as { requestId: string; recordId: string };
    expect(a2.recordId).toBe(a1.recordId);
  });

  it("pet input ask returns a local fallback reply when no L3 key is configured", async () => {
    const { app } = createTestApp();
    const res = await app.request("/api/pet/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "ask", content: "今天记了什么" }),
    });
    expect(res.status).toBe(202);
    const ack = (await res.json()) as { requestId: string };
    const result = await waitForResult(app, ack.requestId);
    expect(result.status).toBe("done");
    expect(String(result.reply)).toContain("当前活跃关注");
  });

  it("pet input signal is dispatched to the event bus", async () => {
    const { app, extension } = createTestApp();
    const seen: string[] = [];
    extension.eventBus.registerHandler({
      id: "test.signal",
      accepts: (e) => e.type.startsWith("pet.signal."),
      async handle(e) {
        seen.push(e.type);
        return { accepted: true };
      },
    });
    const res = await app.request("/api/pet/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "signal", signal: "pomodoro_done" }),
    });
    expect(res.status).toBe(202);
    const ack = (await res.json()) as { requestId: string };
    await waitForResult(app, ack.requestId);
    expect(seen).toContain("pet.signal.pomodoro_done");
  });

  it("pet summary exposes focus/calendar/pending/digest fields", async () => {
    const { app } = createTestApp();
    const res = await app.request("/api/pet/summary");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.activeFocuses)).toBe(true);
    expect(typeof body.todayCalendarCount).toBe("number");
    expect(typeof body.pendingConfirmCount).toBe("number");
    expect(typeof body.todayDigest).toBe("boolean");
  });

  it("runtime record source registry supports register/unregister but keeps builtin sources", () => {
    expect(KNOWN_RECORD_SOURCES.has("pet_desktop")).toBe(true);
    registerRecordSource("demo_source");
    expect(KNOWN_RECORD_SOURCES.has("demo_source")).toBe(true);
    expect(unregisterRecordSource("demo_source")).toBe(true);
    expect(KNOWN_RECORD_SOURCES.has("demo_source")).toBe(false);
    expect(unregisterRecordSource("pet_desktop")).toBe(false);
    expect(KNOWN_RECORD_SOURCES.has("pet_desktop")).toBe(true);
  });

  it("reminder dispatches to channels registered later (plugin outbound channel support)", async () => {
    const { store, extension } = createTestApp();
    const reminder = new ReminderService(
      { enabled: false, pinnedStaleHours: 4 },
      store,
      [],
    );
    reminder.setChannelProvider(() => extension.channelRegistry.list());
    const sent: Array<{ title: string; body: string }> = [];
    const fake: Channel = {
      id: "fake_out",
      direction: "out",
      replacesSystemToast: true,
      isConfigured: () => true,
      getStatus: () => ({
        configured: true,
        state: "running",
        lastError: null,
        receivedCount: sent.length,
        lastMessageAt: null,
      }),
      start: () => {},
      stop: () => {},
      send: async (title, body) => {
        sent.push({ title, body });
        return true;
      },
    };
    extension.channelRegistry.register(fake);
    await reminder.notify("标题", "正文");
    expect(sent).toEqual([{ title: "标题", body: "正文" }]);
    extension.channelRegistry.unregister("fake_out");
    await reminder.notify("标题2", "正文2");
    expect(sent).toHaveLength(1);
  });
});
