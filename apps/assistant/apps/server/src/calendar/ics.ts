import type { CalendarEventItem, FocusItem } from "@aibotnote/shared";

function escapeIcsText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function formatIcsDateTime(iso: string, allDay: boolean): string {
  const clean = iso.replace(/[-:]/g, "");
  if (allDay || clean.length < 13) {
    return clean.slice(0, 8);
  }
  return clean.slice(0, 15);
}

export function buildIcsCalendar(input: {
  events: CalendarEventItem[];
  focuses: FocusItem[];
}): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//aibotnote//Local AI Assistant//ZH",
    "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:aibotnote 研发日程与关注",
  ];

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

  for (const ev of input.events) {
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${ev.id}@aibotnote.local`);
    lines.push(`DTSTAMP:${stamp}`);
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatIcsDateTime(ev.startAt, true)}`);
    } else {
      lines.push(`DTSTART:${formatIcsDateTime(ev.startAt, false)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.title)}`);
    if (ev.dueText) {
      lines.push(`DESCRIPTION:${escapeIcsText(`来源时间：${ev.dueText}`)}`);
    }
    lines.push("END:VEVENT");
  }

  for (const f of input.focuses) {
    if (!f.dueAt || f.status === "archived") continue;
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:focus-${f.id}@aibotnote.local`);
    lines.push(`DTSTAMP:${stamp}`);
    lines.push(`DTSTART;VALUE=DATE:${formatIcsDateTime(f.dueAt, true)}`);
    lines.push(`SUMMARY:${escapeIcsText(`[截止] ${f.title}`)}`);
    if (f.currentSummary) {
      lines.push(`DESCRIPTION:${escapeIcsText(f.currentSummary)}`);
    }
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return `${lines.join("\r\n")}\r\n`;
}
