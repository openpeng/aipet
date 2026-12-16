/**
 * 时间显示统一走本地时区（ISO UTC 字符串 -> 本地时间）。
 * 服务器存的是 UTC ISO；直接 slice 会显示成 UTC，中国时区会差 +8 小时。
 */

/** ISO UTC -> 本地时区（"MM-DD HH:mm:ss"；timeOnly 时 "HH:mm:ss"）。 */
export function formatLocalTime(
  iso: string | null | undefined,
  timeOnly = false,
): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 19);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return timeOnly ? `${hh}:${mi}:${ss}` : `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/** ISO UTC -> 本地日期（"YYYY-MM-DD"）。 */
export function formatLocalDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const y = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${mm}-${dd}`;
}
