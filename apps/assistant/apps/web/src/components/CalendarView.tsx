import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../api";
import { formatLocalDate } from "../format";

function fmtDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function CalendarView({
  onAskAiForDay,
}: {
  onAskAiForDay: (date: string) => void;
}) {
  const qc = useQueryClient();
  const [viewMode, setViewMode] = useState<"month" | "week">("week");
  const [cursor, setCursor] = useState(() => new Date());
  const [selectedDate, setSelectedDate] = useState<string | null>(() =>
    fmtDate(new Date()),
  );

  const year = cursor.getFullYear();
  const month = cursor.getMonth();

  const { from, to, days, headerLabel } = useMemo(() => {
    if (viewMode === "week") {
      const weekday = (cursor.getDay() + 6) % 7; // Monday = 0
      const monday = new Date(
        cursor.getFullYear(),
        cursor.getMonth(),
        cursor.getDate() - weekday,
      );
      const grid: Date[] = [];
      for (let i = 0; i < 7; i++) {
        grid.push(
          new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i),
        );
      }
      return {
        from: fmtDate(grid[0]),
        to: fmtDate(grid[6]),
        days: grid,
        headerLabel: `${fmtDate(grid[0])} ~ ${fmtDate(grid[6])}`,
      };
    }

    const first = new Date(year, month, 1);
    const startWeekday = (first.getDay() + 6) % 7; // Monday = 0
    const start = new Date(year, month, 1 - startWeekday);
    const grid: Date[] = [];
    for (let i = 0; i < 42; i++) {
      grid.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
    }
    return {
      from: fmtDate(grid[0]),
      to: fmtDate(grid[grid.length - 1]),
      days: grid,
      headerLabel: `${year} 年 ${month + 1} 月`,
    };
  }, [viewMode, cursor, year, month]);

  const calQuery = useQuery({
    queryKey: ["calendar", from, to],
    queryFn: () => api.getCalendar(from, to),
  });

  const dayRecordsQuery = useQuery({
    queryKey: ["records", "day", selectedDate],
    queryFn: () => api.getRecords(),
    enabled: Boolean(selectedDate),
  });

  const deleteEventMutation = useMutation({
    mutationFn: (id: string) => api.deleteCalendarEvent(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["calendar"] });
    },
  });

  const todayStr = fmtDate(new Date());
  const data = calQuery.data;

  const byDate = useMemo(() => {
    const map = new Map<
      string,
      {
        events: NonNullable<typeof data>["events"];
        focuses: NonNullable<typeof data>["focuses"];
        digestCount: number;
      }
    >();
    const ensure = (d: string) => {
      let entry = map.get(d);
      if (!entry) {
        entry = {
          events: [],
          focuses: [],
          digestCount: 0,
        };
        map.set(d, entry);
      }
      return entry;
    };

    for (const ev of data?.events ?? []) {
      ensure(formatLocalDate(ev.startAt)).events.push(ev);
    }
    for (const f of data?.focuses ?? []) {
      if (f.dueAt) ensure(formatLocalDate(f.dueAt)).focuses.push(f);
    }
    for (const dig of data?.digests ?? []) {
      if (dig.periodDate) ensure(dig.periodDate).digestCount += 1;
    }
    return map;
  }, [data]);

  const selectedEntry = selectedDate ? byDate.get(selectedDate) : undefined;
  const selectedDayRecords = useMemo(() => {
    if (!selectedDate || !dayRecordsQuery.data) return [];
    return dayRecordsQuery.data.items.filter(
      (r) => formatLocalDate(r.occurredAt) === selectedDate,
    );
  }, [selectedDate, dayRecordsQuery.data]);

  return (
    <div className="flex flex-col gap-4 lg:flex-row">
      <div className="flex-1 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CalendarIcon className="h-5 w-5 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">
              {headerLabel}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-lg bg-slate-100 p-0.5 text-xs font-medium">
              <button
                onClick={() => setViewMode("week")}
                className={`rounded-md px-2.5 py-1 transition ${
                  viewMode === "week"
                    ? "bg-white text-indigo-700 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                周视图
              </button>
              <button
                onClick={() => setViewMode("month")}
                className={`rounded-md px-2.5 py-1 transition ${
                  viewMode === "month"
                    ? "bg-white text-indigo-700 shadow-xs"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                月视图
              </button>
            </div>
            <a
              href="/api/calendar.ics"
              download="aibotnote.ics"
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
              title="导出标准 .ics 日历文件（可导入手机/系统日历）"
            >
              导出 .ics
            </a>
            <div className="flex items-center gap-1">
              <button
                onClick={() =>
                  setCursor(
                    viewMode === "week"
                      ? new Date(
                          cursor.getFullYear(),
                          cursor.getMonth(),
                          cursor.getDate() - 7,
                        )
                      : new Date(year, month - 1, 1),
                  )
                }
                className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
                title={viewMode === "week" ? "上一周" : "上个月"}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                onClick={() => {
                  const now = new Date();
                  setCursor(now);
                  setSelectedDate(fmtDate(now));
                }}
                className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                今天
              </button>
              <button
                onClick={() =>
                  setCursor(
                    viewMode === "week"
                      ? new Date(
                          cursor.getFullYear(),
                          cursor.getMonth(),
                          cursor.getDate() + 7,
                        )
                      : new Date(year, month + 1, 1),
                  )
                }
                className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50"
                title={viewMode === "week" ? "下一周" : "下个月"}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-7 gap-1 text-center text-xs font-medium text-slate-400">
          {["一", "二", "三", "四", "五", "六", "日"].map((w) => (
            <div key={w} className="py-1">
              周{w}
            </div>
          ))}
        </div>

        <div className="mt-1 grid grid-cols-7 gap-1.5">
          {days.map((d) => {
            const key = fmtDate(d);
            const inMonth = viewMode === "week" || d.getMonth() === month;
            const isToday = key === todayStr;
            const isSelected = key === selectedDate;
            const info = byDate.get(key);

            return (
              <button
                key={key}
                onClick={() => setSelectedDate(key)}
                className={`flex ${
                  viewMode === "week" ? "min-h-[260px]" : "min-h-[92px]"
                } flex-col items-start rounded-lg border p-2 text-left transition ${
                  isSelected
                    ? "border-indigo-500 bg-indigo-50/40 ring-1 ring-indigo-500"
                    : "border-slate-100 hover:border-slate-300 hover:bg-slate-50/70"
                } ${!inMonth ? "opacity-40" : ""}`}
              >
                <div className="flex w-full items-center justify-between">
                  <span
                    className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${
                      isToday
                        ? "bg-indigo-600 text-white"
                        : "text-slate-700"
                    }`}
                  >
                    {d.getDate()}
                  </span>
                </div>

                <div className="mt-1.5 flex w-full flex-col gap-1 overflow-hidden">
                  {info?.focuses
                    .slice(0, viewMode === "week" ? 6 : 2)
                    .map((f) => (
                      <div
                        key={f.id}
                        title={`截止: ${f.title}`}
                        className={`${
                          viewMode === "week" ? "break-words" : "truncate"
                        } rounded bg-rose-50 px-1.5 py-0.5 text-xs text-rose-700`}
                      >
                        截止: {f.title}
                      </div>
                    ))}
                  {info?.events
                    .slice(0, viewMode === "week" ? 6 : 2)
                    .map((ev) => (
                      <div
                        key={ev.id}
                        title={ev.title}
                        className={`${
                          viewMode === "week" ? "break-words" : "truncate"
                        } rounded bg-sky-50 px-1.5 py-0.5 text-xs text-sky-700`}
                      >
                        {ev.title}
                      </div>
                    ))}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Day Drawer */}
      {selectedDate && (
        <div className="w-full shrink-0 rounded-xl border border-slate-200 bg-white p-4 shadow-xs lg:w-80">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div>
              <div className="text-sm font-semibold text-slate-900">
                {selectedDate}
              </div>
              <div className="text-xs text-slate-500">当日全貌抽屉</div>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => onAskAiForDay(selectedDate)}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
              >
                <Sparkles className="h-3.5 w-3.5" />
                理一理这天
              </button>
              <button
                onClick={() => setSelectedDate(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="mt-3 space-y-4 text-xs">
            {/* Deadlines & Events */}
            <div>
              <div className="mb-1.5 font-semibold text-slate-700">
                日程与截止节点
              </div>
              {(selectedEntry?.focuses.length ?? 0) === 0 &&
              (selectedEntry?.events.length ?? 0) === 0 ? (
                <p className="text-slate-400">当日无排期或截止项</p>
              ) : (
                <div className="space-y-1.5">
                  {selectedEntry?.focuses.map((f) => (
                    <div
                      key={f.id}
                      className="rounded-lg border border-rose-100 bg-rose-50/70 p-2 text-rose-800"
                    >
                      <div className="font-medium">截止：{f.title}</div>
                      {f.currentSummary && (
                        <div className="mt-0.5 text-[11px] opacity-80">
                          {f.currentSummary}
                        </div>
                      )}
                    </div>
                  ))}
                  {selectedEntry?.events.map((ev) => (
                    <div
                      key={ev.id}
                      className="flex items-start justify-between rounded-lg border border-sky-100 bg-sky-50/70 p-2 text-sky-900"
                    >
                      <div>
                        <div className="font-medium">{ev.title}</div>
                        <div className="text-[11px] text-sky-700">
                          {ev.dueText || ev.startAt.slice(11, 16)}
                        </div>
                      </div>
                      <button
                        onClick={() => deleteEventMutation.mutate(ev.id)}
                        className="rounded p-0.5 text-sky-400 hover:bg-sky-100 hover:text-rose-600"
                        title="删除日程"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Records */}
            <div>
              <div className="mb-1.5 font-semibold text-slate-700">
                当日记一记（{selectedDayRecords.length}）
              </div>
              {selectedDayRecords.length === 0 ? (
                <p className="text-slate-400">当日暂无记录</p>
              ) : (
                <div className="space-y-1.5">
                  {selectedDayRecords.map((r) => (
                    <div
                      key={r.id}
                      className="rounded-lg border border-slate-100 bg-slate-50/80 p-2 text-slate-700"
                    >
                      <div>{r.content}</div>
                      <div className="mt-1 text-[10px] text-slate-400">
                        {r.occurredAt.slice(11, 16)} · {r.recordType}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
