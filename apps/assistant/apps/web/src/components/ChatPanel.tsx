import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, BookmarkPlus, Send, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api } from "../api";

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
  mode?: string;
  digestId?: string;
}

export function ChatPanel({
  scopedFocus,
  onClearScope,
  externalPrompt,
  onConsumeExternalPrompt,
}: {
  scopedFocus: { id: string; title: string } | null;
  onClearScope: () => void;
  externalPrompt: string | null;
  onConsumeExternalPrompt: () => void;
}) {
  const qc = useQueryClient();
  const [input, setInput] = useState("");
  const [saveAsDigest, setSaveAsDigest] = useState(false);
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      id: "welcome",
      role: "assistant",
      text: "你好，我是你的本地研发助理 **aibotnote**。随时可以让我帮你 **“理一理”** 历史记录、未闭环异常或本周周报。",
    },
  ]);

  const chatMutation = useMutation({
    mutationFn: (payload: {
      message: string;
      focusId?: string;
      saveAsDigest?: boolean;
    }) => api.chat(payload),
    onSuccess: (res) => {
      setMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: "assistant",
          text: res.reply,
          mode: res.mode,
          digestId: res.digestId,
        },
      ]);
      if (res.digestId) {
        qc.invalidateQueries({ queryKey: ["digests"] });
        qc.invalidateQueries({ queryKey: ["calendar"] });
      }
    },
    onError: (err) => {
      setMessages((prev) => [
        ...prev,
        {
          id: `e_${Date.now()}`,
          role: "assistant",
          text: `调用失败：${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
    },
  });

  const send = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || chatMutation.isPending) return;
    setMessages((prev) => [
      ...prev,
      { id: `u_${Date.now()}`, role: "user", text: trimmed },
    ]);
    setInput("");
    chatMutation.mutate({
      message: trimmed,
      focusId: scopedFocus?.id,
      saveAsDigest,
    });
  };

  useEffect(() => {
    if (externalPrompt) {
      send(externalPrompt);
      onConsumeExternalPrompt();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalPrompt]);

  return (
    <aside className="flex h-[calc(100vh-7rem)] flex-col rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-indigo-600 text-white">
            <Bot className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold text-slate-900">
              AI 助理 · 理一理
            </div>
            <div className="text-[11px] text-slate-400">
              Pi Agent + 本地 SQLite 检索
            </div>
          </div>
        </div>
      </div>

      {scopedFocus && (
        <div className="flex items-center justify-between border-b border-indigo-100 bg-indigo-50/70 px-3 py-1.5 text-xs text-indigo-800">
          <span className="truncate">当前聚焦：{scopedFocus.title}</span>
          <button
            onClick={onClearScope}
            className="ml-2 rounded p-0.5 hover:bg-indigo-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {messages.map((m) => (
          <div
            key={m.id}
            className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
          >
            <div
              className={`max-w-[92%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ${
                m.role === "user"
                  ? "bg-indigo-600 text-white"
                  : "border border-slate-100 bg-slate-50 text-slate-800"
              }`}
            >
              {m.role === "assistant" ? (
                <div className="prose prose-sm max-w-none prose-p:my-1 prose-ul:my-1 prose-headings:my-1.5">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>
                    {m.text}
                  </ReactMarkdown>
                </div>
              ) : (
                m.text
              )}
              {m.digestId && (
                <div className="mt-1.5 inline-flex items-center gap-1 rounded bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700">
                  <BookmarkPlus className="h-3.5 w-3.5" />
                  已沉淀到整理库
                </div>
              )}
            </div>
          </div>
        ))}
        {chatMutation.isPending && (
          <div className="text-xs text-slate-400">AI 正在检索并梳理...</div>
        )}
      </div>

      <div className="border-t border-slate-100 p-3">
        <div className="mb-2 flex flex-wrap gap-1.5">
          {[
            "帮我理一下今天的进展和工时",
            "还有哪些异常排查没闭环？",
            "汇总本周工作周报",
          ].map((q) => (
            <button
              key={q}
              onClick={() => send(q)}
              className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
            >
              <Sparkles className="h-3 w-3" />
              {q}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send(input);
              }
            }}
            placeholder="问 AI 理一理..."
            className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm outline-none focus:border-indigo-500"
          />
          <button
            onClick={() => send(input)}
            disabled={chatMutation.isPending || !input.trim()}
            className="inline-flex items-center justify-center rounded-lg bg-indigo-600 p-2 text-white hover:bg-indigo-700 disabled:opacity-40"
          >
            <Send className="h-4 w-4" />
          </button>
        </div>

        <label className="mt-2 flex cursor-pointer items-center gap-1.5 text-xs text-slate-500">
          <input
            type="checkbox"
            checked={saveAsDigest}
            onChange={(e) => setSaveAsDigest(e.target.checked)}
            className="rounded border-slate-300"
          />
          同时将本次梳理保存为整理报告（挂到日历与整理库）
        </label>
      </div>
    </aside>
  );
}
