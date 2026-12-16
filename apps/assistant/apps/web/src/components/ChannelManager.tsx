import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cable, Plus, X } from "lucide-react";
import { useState } from "react";
import { api, type ChannelStatusView } from "../api";

interface WizardDraft {
  id: string;
  secret: string;
  verify: "hmac" | "body-secret";
  text: string;
  chat: string;
  sender: string;
  defaultScope: string;
}

function emptyDraft(): WizardDraft {
  return {
    id: "",
    secret: "",
    verify: "hmac",
    text: "message",
    chat: "",
    sender: "",
    defaultScope: "",
  };
}

/** 接入向导 + 通道状态（Phase 3 分发形态）：声明即接入，无需改代码。 */
export function ChannelManager({ onNotify }: { onNotify: (msg: string) => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WizardDraft>(emptyDraft());

  const statusQuery = useQuery({
    queryKey: ["channels"],
    queryFn: api.getChannels,
    refetchInterval: 10000,
  });
  const declaredQuery = useQuery({
    queryKey: ["channelsDeclared"],
    queryFn: api.getDeclaredChannels,
    enabled: open,
  });
  const statuses = statusQuery.data ?? {};
  const declared = declaredQuery.data?.items ?? [];

  const saveMutation = useMutation({
    mutationFn: (d: WizardDraft) =>
      api.saveDeclaredChannel({
        id: d.id.trim(),
        secret: d.secret.trim(),
        verify: d.verify,
        mapping: {
          text: d.text.trim(),
          ...(d.chat.trim() ? { chat: d.chat.trim() } : {}),
          ...(d.sender.trim() ? { sender: d.sender.trim() } : {}),
        },
        ...(d.defaultScope.trim() ? { defaultScope: d.defaultScope.trim() } : {}),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["channels"] });
      qc.invalidateQueries({ queryKey: ["channelsDeclared"] });
      onNotify(
        res.status.configured
          ? `已接入通道 ${res.item.id}（已激活）`
          : `已声明通道 ${res.item.id}（密钥未配置，暂未激活）`,
      );
      setDraft(emptyDraft());
    },
    onError: (err) =>
      onNotify(
        `保存失败：${err instanceof Error ? err.message : String(err)}`,
      ),
  });

  function submit() {
    if (!draft.id.trim()) {
      onNotify("通道 id 不能为空（小写字母/数字/下划线）");
      return;
    }
    if (!draft.secret.trim()) {
      onNotify("密钥不能为空（建议填 ${CHANNEL_<ID>_SECRET} 占位符）");
      return;
    }
    saveMutation.mutate(draft);
  }

  return (
    <section className="rounded-xl border border-sky-200 bg-sky-50/50 p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm font-semibold text-sky-900">
          <Cable className="h-4 w-4 text-sky-600" />
          外部消息通道（Channel）
        </div>
        <button
          onClick={() => setOpen((v) => !v)}
          className="rounded border border-sky-300 bg-white px-2 py-1 text-xs font-medium text-sky-700 hover:bg-sky-100"
        >
          {open ? "收起向导" : "接入新来源"}
        </button>
      </div>

      {/* ---------- 状态列表 ---------- */}
      <div className="space-y-1">
        {Object.entries(statuses).length === 0 && (
          <p className="text-xs text-sky-700">
            暂无通道。可在下方声明一个 Webhook 源接入（更多通道类型由插件提供）。
          </p>
        )}
        {Object.entries(statuses).map(([id, s]) => (
          <div
            key={id}
            className="flex items-center justify-between rounded bg-white px-3 py-1.5 text-xs"
          >
            <span className="font-medium text-slate-700">{id}</span>
            <span
              className={
                s.configured
                  ? "rounded bg-emerald-100 px-2 py-0.5 font-medium text-emerald-700"
                  : "rounded bg-slate-100 px-2 py-0.5 font-medium text-slate-500"
              }
            >
              {s.configured ? s.state : "未配置"}
            </span>
          </div>
        ))}
      </div>

      {/* ---------- 接入向导 ---------- */}
      {open && (
        <div className="mt-3 space-y-2 rounded-lg border border-sky-300 bg-white p-3">
          <div className="text-xs font-semibold text-slate-700">
            声明一个新的 Webhook 来源（写入 channels.yaml，立即生效）
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs text-slate-600">
            <label className="block">
              通道 id（URL 路径段）
              <input
                value={draft.id}
                onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                placeholder="github_webhook"
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="block">
              密钥（{"${ENV}"} 占位符）
              <input
                value={draft.secret}
                onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
                placeholder="${CHANNEL_GITHUB_SECRET}"
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="block">
              验签方式
              <select
                value={draft.verify}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    verify: e.target.value as WizardDraft["verify"],
                  })
                }
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              >
                <option value="hmac">hmac（请求头签名）</option>
                <option value="body-secret">body-secret（请求体密钥）</option>
              </select>
            </label>
            <label className="block">
              消息文本路径（dot-path）
              <input
                value={draft.text}
                onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                placeholder="message.text"
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="block">
              scope 路径（可选）
              <input
                value={draft.chat}
                onChange={(e) => setDraft({ ...draft, chat: e.target.value })}
                placeholder="chat.id"
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="block">
              发送者路径（可选）
              <input
                value={draft.sender}
                onChange={(e) => setDraft({ ...draft, sender: e.target.value })}
                placeholder="sender.id"
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
            <label className="block col-span-2">
              默认 scope（可选）
              <input
                value={draft.defaultScope}
                onChange={(e) =>
                  setDraft({ ...draft, defaultScope: e.target.value })
                }
                placeholder="github"
                className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm"
              />
            </label>
          </div>
          {declared.length > 0 && (
            <div className="text-xs text-slate-500">
              已有声明：{declared.map((d) => d.id).join("、")}（同 id 重复声明 = 替换）
            </div>
          )}
          <div className="flex gap-2">
            <button
              onClick={submit}
              disabled={saveMutation.isPending}
              className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
            >
              <Plus className="h-3 w-3" /> 保存声明
            </button>
            <button
              onClick={() => {
                setOpen(false);
                setDraft(emptyDraft());
              }}
              className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
            >
              <X className="h-3 w-3" /> 取消
            </button>
          </div>
          <p className="text-[11px] leading-relaxed text-slate-400">
            保存后写入 channels.yaml 并热注册；外部系统向{" "}
            <code className="rounded bg-slate-100 px-1">POST /api/channels/{draft.id || "&lt;id&gt;"}</code>{" "}
            推送即可。未配置密钥的通道一律 403 拒入（安全底线：无签名不入站）。
          </p>
        </div>
      )}
    </section>
  );
}
