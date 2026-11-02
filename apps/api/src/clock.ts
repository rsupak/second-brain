// Local clock context for every LLM prompt, plus an LLM-free fast path for plain time/date questions.
// Timezone: BRAIN_TZ (default America/Chicago); the Mac's clock is the source of truth.
export const BRAIN_TZ = process.env.BRAIN_TZ || "America/Chicago";

function parts(d: Date, tz: string) {
  const o: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "long" }).formatToParts(d)) o[p.type] = p.value;
  return o;
}
const zoneShort = (name: string) => name.replace(/ (Standard|Daylight) Time$/, "").replace(/ Time$/, "");

/** e.g. "It is Sunday, November 1, 2026, 7:54 PM Central." */
export function nowSentence(d = new Date(), tz = BRAIN_TZ): string {
  const p = parts(d, tz);
  return `It is ${p.weekday}, ${p.month} ${p.day}, ${p.year}, ${p.hour}:${p.minute} ${p.dayPeriod} ${zoneShort(p.timeZoneName ?? "")}.`.replace(/ \./, ".");
}

/** Calendar wording: honest "no access" unless the read-only calendar module is configured (GOOGLE_FAMILY_ICS_URL). */
export function calendarNote(): string {
  return /^https:\/\//i.test(process.env.GOOGLE_FAMILY_ICS_URL ?? "")
    ? "Richard's family calendar is connected read-only; calendar questions are answered separately from the calendar itself, so never invent events, times or meetings here."
    : "You have no calendar or schedule access; if asked about meetings or events, say so honestly.";
}
/** Appended to system prompts. */
export function clockContext(d = new Date(), tz = BRAIN_TZ): string {
  return `\n\nCURRENT DATE AND TIME (local, ${tz}): ${nowSentence(d, tz)} Use this when asked about the time, date, or day. ${calendarNote()}`;
}

/** Adds clock context to the first system message (or prepends one). */
export function withClock<M extends { role: string; content: string }>(messages: M[], d = new Date()): M[] {
  const i = messages.findIndex(m => m.role === "system");
  if (i < 0) return [{ role: "system", content: clockContext(d).trim() } as M, ...messages];
  if (messages[i]!.content.includes("CURRENT DATE AND TIME")) return messages;
  return messages.map((m, j) => j === i ? { ...m, content: m.content + clockContext(d) } : m);
}

const norm = (t: string) => t.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
const LEAD = "(?:(?:hey |hi |ok(?:ay)? )?bailey )?(?:(?:hey|ok(?:ay)?|so|um|uh) )?(?:(?:can|could) you (?:please )?tell me |(?:do you know |please tell me |tell me ))?";
const TAIL = "(?: (?:right )?now| please| today| bailey| again)*";
const TIME_RE = new RegExp(`^${LEAD}(?:what(?:'s| is) the (?:current )?time|what time is it|what time it is)${TAIL}$`);
const DATE_RE = new RegExp(`^${LEAD}(?:what(?:'s| is) (?:the |today's )?date|what date is it|what(?:'s| is) today's date|what date it is)${TAIL}$`);
const DAY_RE = new RegExp(`^${LEAD}(?:what day is (?:it|today)|what(?:'s| is) today|what day it is|what day of the week is (?:it|today))${TAIL}$`);

/** Spoken answer for a plain time/date/day question, or null (then the LLM handles it). */
export function timeFastPath(text: string, d = new Date(), tz = BRAIN_TZ): string | null {
  const t = norm(text);
  if (!t || t.split(" ").length > 12) return null;
  const p = parts(d, tz);
  const h24 = Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(d));
  if (TIME_RE.test(t)) {
    const when = h24 < 5 ? "at night" : h24 < 12 ? "in the morning" : h24 < 17 ? "in the afternoon" : h24 < 21 ? "in the evening" : "at night";
    const clock = p.minute === "00" ? `${p.hour} o'clock` : `${p.hour}:${p.minute}`;
    if (h24 === 12 && p.minute === "00") return "It's noon.";
    if (h24 === 0 && p.minute === "00") return "It's midnight.";
    return `It's ${clock} ${when}.`;
  }
  if (DATE_RE.test(t)) return `Today is ${p.weekday}, ${p.month} ${p.day}, ${p.year}.`;
  if (DAY_RE.test(t)) return `It's ${p.weekday}, ${p.month} ${p.day}.`;
  return null;
}
