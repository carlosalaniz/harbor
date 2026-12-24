// A time of day as the viewer reads it (decision 232). PURE: no React, no fetch. Values stay "HH:MM" (24-hour), the
// API's form; only the picker shows 12-hour with AM/PM when the browser's locale does (en-US, es-MX…).
export function uses12h(locale?: string): boolean {
  const o = new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions();
  return o.hourCycle === 'h11' || o.hourCycle === 'h12' || (o.hourCycle === undefined && o.hour12 === true);
}
export interface Clock12 {
  hour: number; // 1–12
  minute: number;
  pm: boolean;
}
export function to12(hhmm: string): Clock12 {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return { hour: h % 12 === 0 ? 12 : h % 12, minute: m, pm: h >= 12 };
}
const pad = (n: number) => String(n).padStart(2, '0');
export function from12(c: Clock12): string {
  return `${pad((c.hour % 12) + (c.pm ? 12 : 0))}:${pad(c.minute)}`;
}
export function withHour24(hhmm: string, hour: number): string {
  return `${pad(hour)}:${hhmm.split(':')[1] ?? '00'}`;
}
export function withMinute(hhmm: string, minute: number): string {
  return `${hhmm.split(':')[0] ?? '00'}:${pad(minute)}`;
}
// every 5 minutes, plus the current minute when it is between them (a value typed elsewhere, e.g. the CLI)
export function minuteChoices(current: number): number[] {
  const list = Array.from({ length: 12 }, (_, i) => i * 5);
  return list.includes(current) ? list : [...list, current].sort((a, b) => a - b);
}
