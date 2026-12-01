// Read-only calendar: fetches a Google private iCal URL (env GOOGLE_FAMILY_ICS_URL, from .env; the URL is a secret and is
// never logged or returned), expands recurring and all-day events, caches the raw ICS locally for CALENDAR_CACHE_MS
// (default 10 min), and answers "what's on today / tomorrow / this week".
import "dotenv/config";
import ical from "node-ical";
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { BRAIN_TZ } from "./clock.js";
import { localYMD, addDays, spokenDate, joinList, words } from "./tasks.js";

export type CalEvent = { title: string; start: Date; end: Date; allDay: boolean; startDay: string; endDay: string; location: string | null };
export const CALENDAR_CACHE_MS = Number(process.env.CALENDAR_CACHE_MS ?? 10 * 60_000);
const CACHE_FILE = process.env.CALENDAR_CACHE_FILE ?? "./data/calendar-cache.ics";

export function calendarConfigured(): boolean { return /^https:\/\//i.test(process.env.GOOGLE_FAMILY_ICS_URL ?? ""); }

/** Removes any URL / secret path from error text before it is logged. */
export function redact(s: string): string { return s.replace(/https?:\/\/\S+/gi, "<url>").replace(/private-[a-z0-9]+/gi, "private-<redacted>"); }

const local = (d: Date, tz: string) => localYMD(d, tz);
const ymdOfDateOnly = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Parses ICS text and returns event instances overlapping [fromDay, toDay] (local dates, inclusive). */
export function eventsBetween(icsText: string, fromDay: string, toDay: string, tz = BRAIN_TZ): CalEvent[] {
  const data = ical.sync.parseICS(icsText);
  // generous UTC window, then filter precisely by local day
  const from = new Date(Date.parse(fromDay + "T00:00:00Z") - 36 * 3600e3), to = new Date(Date.parse(toDay + "T23:59:59Z") + 36 * 3600e3);
  const out: CalEvent[] = [];
  for (const v of Object.values(data) as any[]) {
    if (!v || v.type !== "VEVENT" || v.status === "CANCELLED") continue;
    let inst: Array<{ start: Date; end: Date; isFullDay: boolean; summary?: any; event?: any }>;
    try {
      inst = v.rrule ? ical.expandRecurringEvent(v, { from, to, expandOngoing: true }) as any
        : [{ start: v.start, end: v.end ?? v.start, isFullDay: v.datetype === "date" || v.start?.dateOnly === true, summary: v.summary }];
    } catch { continue; }
    for (const i of inst) {
      if (!i.start) continue;
      const allDay = !!i.isFullDay;
      const end = i.end ?? i.start;
      const startDay = allDay ? ymdOfDateOnly(i.start) : local(i.start, tz);
      // all-day DTEND is exclusive
      const endDay = allDay ? addDays(ymdOfDateOnly(end), end.getTime() > i.start.getTime() ? -1 : 0) : local(new Date(Math.max(i.start.getTime(), end.getTime() - 1)), tz);
      if (endDay < fromDay || startDay > toDay) continue;
      const sum = (i as any).summary ?? v.summary; const title = String(typeof sum === "object" ? sum?.val ?? "" : sum ?? "").trim() || "Busy";
      out.push({ title, start: i.start, end, allDay, startDay, endDay, location: v.location ? String(typeof v.location === "object" ? v.location.val : v.location) : null });
    }
  }
  return out.sort((a, b) => a.startDay.localeCompare(b.startDay) || Number(b.allDay) - Number(a.allDay) || a.start.getTime() - b.start.getTime());
}

export type IcsSource = () => Promise<string>;
/** Fetch with a local cache file (data/, mode 600). Never includes the URL in errors or logs. */
export function createCalendar(opts: { source?: IcsSource; now?: () => number; cacheFile?: string; cacheMs?: number; log?: (...a: unknown[]) => void } = {}) {
  const now = opts.now ?? (() => Date.now()); const file = opts.cacheFile ?? CACHE_FILE; const ttl = opts.cacheMs ?? CALENDAR_CACHE_MS;
  const log = opts.log ?? ((...a: unknown[]) => console.error("[calendar]", ...a));
  let mem: { at: number; text: string } | null = null;
  const source: IcsSource = opts.source ?? (async () => {
    const url = process.env.GOOGLE_FAMILY_ICS_URL; if (!url) throw new Error("not configured");
    let res: Response;
    try { res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { accept: "text/calendar" } }); }
    catch (e: any) { throw new Error(`fetch failed (${e?.name ?? "error"})`); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text(); if (!/BEGIN:VCALENDAR/.test(text)) throw new Error("response is not iCal");
    return text;
  });
  /** [o.fresh]: skip the memory and file cache and fetch the feed now (a "double-check"); falls back to the saved copy if the fetch fails. */
  async function ics(o: { fresh?: boolean } = {}): Promise<{ text: string; stale: boolean }> {
    if (!o.fresh && mem && now() - mem.at < ttl) return { text: mem.text, stale: false };
    if (!o.fresh) try { const st = statSync(file); if (now() - st.mtimeMs < ttl) { mem = { at: st.mtimeMs, text: readFileSync(file, "utf8") }; return { text: mem.text, stale: false }; } } catch {}
    try {
      const text = await source(); mem = { at: now(), text };
      try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file + ".tmp", text, { mode: 0o600 }); renameSync(file + ".tmp", file); chmodSync(file, 0o600); } catch (e: any) { log("cache write failed", redact(String(e?.message ?? e))); }
      return { text, stale: false };
    } catch (e: any) {
      log("refresh failed:", redact(String(e?.message ?? e)));
      if (mem) return { text: mem.text, stale: true };
      try { const text = readFileSync(file, "utf8"); mem = { at: 0, text }; return { text, stale: true }; } catch {}
      throw new Error("calendar unavailable");
    }
  }
  return { ics, async events(fromDay: string, toDay: string, o: { fresh?: boolean } = {}) { const r = await ics(o); return { events: eventsBetween(r.text, fromDay, toDay), stale: r.stale }; } };
}

// ---------- intent + spoken answer ----------
export type CalQuery = { range: "today" | "tomorrow" | "week" | "weekend" | "day"; day?: string };
const DOWS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
export function parseCalendarQuery(raw: string): CalQuery | null {
  const t = raw.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim().replace(/^(?:hey |hi |ok(?:ay)? )?bailey /, "");
  const when = /\b(today|tonight|tomorrow|this week|the week|this weekend|the weekend|(?:on )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/.exec(t);
  const calendarish = /\b(calendar|schedule|agenda|events?|meetings?|appointments?|plans|planned|happening|going on)\b/.test(t)
    || /^(?:what(?:'s| is| do i have| have i got) on|what do i have|anything on|is there anything (?:on|happening)|am i (?:busy|free))\b/.test(t);
  if (!calendarish || /\b(task|tasks|to ?do|list|need to do|have to do)\b/.test(t)) return null;
  if (!when) return /\b(calendar|schedule|agenda)\b/.test(t) && /^(what|anything|is there|do i|read|tell|check)/.test(t) ? { range: "today" } : null;
  const w = when[1]!;
  if (w === "today" || w === "tonight") return { range: "today" };
  if (w === "tomorrow") return { range: "tomorrow" };
  if (/week$/.test(w) && !/weekend/.test(w)) return { range: "week" };
  if (/weekend/.test(w)) return { range: "weekend" };
  return { range: "day", day: when[2]! };
}
const timeOf = (d: Date, tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d).replace(":00", "").replace(" AM", " a.m.").replace(" PM", " p.m.");
export function rangeDays(q: CalQuery, today: string): [string, string, string] {
  const dow = new Date(today + "T12:00:00Z").getUTCDay();
  if (q.range === "today") return [today, today, "today"];
  if (q.range === "tomorrow") return [addDays(today, 1), addDays(today, 1), "tomorrow"];
  if (q.range === "week") return [today, addDays(today, 6), "this week"];
  if (q.range === "weekend") { const sat = addDays(today, dow === 0 ? -1 : (6 - dow)); return [dow === 0 ? today : sat, addDays(sat, 1), "this weekend"]; }
  let n = (DOWS.indexOf(q.day!) - dow + 7) % 7; const d = addDays(today, n);
  return [d, d, n === 0 ? "today" : spokenDate(d, today)];
}
export function describeEvents(events: CalEvent[], q: CalQuery, today: string, tz = BRAIN_TZ, max = 6): string {
  const [, , label] = rangeDays(q, today);
  if (!events.length) return `Nothing on your calendar ${label === "today" || label === "tomorrow" || label.startsWith("this") ? label : "on " + label}.`;
  const multi = q.range === "week" || q.range === "weekend";
  const item = (e: CalEvent) => {
    const day = multi ? `${spokenDate(e.startDay < today ? today : e.startDay, today)}, ` : "";
    return e.allDay ? `${day}${e.title}${e.endDay > e.startDay ? ` through ${spokenDate(e.endDay, today)}` : " all day"}` : `${day}${e.title} at ${timeOf(e.start, tz)}`;
  };
  const shown = events.slice(0, max); const more = events.length - shown.length;
  const head = `${label.charAt(0).toUpperCase() + label.slice(1)} you have ${words(events.length).toLowerCase()} ${events.length === 1 ? "thing" : "things"}`;
  return `${head}: ${joinList(shown.map(item))}${more > 0 ? `, and ${words(more).toLowerCase()} more` : ""}`.replace(/\.?$/, ".");
}

/** Answers a calendar question, or returns null if the text is not one. */
export async function calendarTurn(text: string, cal: ReturnType<typeof createCalendar> | null, now = new Date(), tz = BRAIN_TZ, o: { fresh?: boolean } = {}): Promise<{ reply: string; intent: "calendar" } | null> {
  const q = parseCalendarQuery(text); if (!q) return null;
  if (!cal || !calendarConfigured() && !(cal as any).__test) return { reply: "I don't have your calendar connected yet.", intent: "calendar" };
  const today = localYMD(now, tz); const [from, to] = rangeDays(q, today);
  try { const r = await cal.events(from, to, o); return { reply: describeEvents(r.events, q, today, tz) + (r.stale ? " That's from my last saved copy." : ""), intent: "calendar" }; }
  catch { return { reply: "Sorry, I couldn't reach your calendar just now.", intent: "calendar" }; }
}
