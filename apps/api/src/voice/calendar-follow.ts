// Calendar follow-ups in a voice conversation (Dec 1 fix: 10:53-10:55 session).
// Short follow-ups ("Thursday", "and Friday?", "I thought that was Wednesday", "are you sure?") used to fall to the
// general model, which answered from chat history and invented or mixed up events. Here they are resolved to real
// calendar queries, deterministically, from the session's earlier user turns. No model call.
import { parseCalendarQuery } from "../calendar.js";

const DAY = String.raw`today|tonight|tomorrow|this week|the week|this weekend|the weekend|sunday|monday|tuesday|wednesday|thursday|friday|saturday`;
const DAY_RE = new RegExp(String.raw`\b(${DAY})\b`, "g");
const norm = (t: string) => t.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z' -]+/g, " ").replace(/\s+/g, " ").trim()
  .replace(/^(?:hey |hi |ok(?:ay)? )?bailey,? /, "").replace(/^(?:um+|uh+|hmm+|ok(?:ay)?|so|well|wait|no|yeah)\b,? ?/, "").trim();
const daysIn = (t: string) => [...new Set([...norm(t).matchAll(DAY_RE)].map(m => m[1]!))];
const q = (day: string) => `what's on ${day}`;

/** "Thursday", "and Thursday", "on Friday?", "what about tomorrow", "how about the weekend". */
const BARE = new RegExp(String.raw`^(?:and |on |and on |or |then |what about |how about |and what about |and how about |what about on |how about on )?(?:this )?(${DAY})(?: then| too| instead)?$`);
/** "I thought that was Wednesday", "isn't that on Wednesday", "wasn't it Wednesday", "it's Wednesday", "that's on Wednesday". */
const CORRECTION = new RegExp(String.raw`^(?:i thought (?:that|it|those|they) (?:was|were|is|are)|isn't (?:that|it)|wasn't (?:that|it)|aren't (?:those|they)|(?:that|it)'s|(?:that|it) (?:is|was)|i think (?:that|it)'s|pretty sure (?:that|it)'s)(?: on| for)? (${DAY})\b`);
/** Asking to re-check the last answer. */
const RECHECK = /\b(?:are you sure|you sure|are you certain|double[- ]?check(?:ing|ed)?|check (?:that |it )?again|re-?check|look again|that's (?:wrong|not right|incorrect)|that is (?:wrong|not right|incorrect)|that doesn't sound right|that's not what i have)\b/;

export type CalendarRoute = { queries: string[]; recheck: boolean; reason: "bare" | "correction" | "recheck" };

/** Resolves one earlier user turn to the calendar query it stood for, given the query before it. */
function resolveOne(text: string, before: string | null): { query: string | null; calendar: boolean } {
  if (parseCalendarQuery(text)) return { query: text, calendar: true };
  const t = norm(text).replace(/\?$/, "");
  const b = BARE.exec(t); if (b) return { query: q(b[1]!), calendar: true };
  const c = CORRECTION.exec(t); if (c) return { query: q(c[1]!), calendar: true };
  if (RECHECK.test(t)) { const d = daysIn(t); return { query: d.length ? q(d[d.length - 1]!) : before, calendar: true }; }
  return { query: null, calendar: false };
}

/** The calendar thread the conversation is in: the last calendar query asked, or null when the latest user turns
 *  are not a calendar thread anchored on a real calendar question. */
export function calendarThread(priorUserTexts: string[], maxBack = 8): string | null {
  const recent = priorUserTexts.slice(-maxBack);
  let start = -1; // the newest run of calendar turns must begin with a real calendar question
  for (let i = recent.length - 1; i >= 0; i--) {
    const r = resolveOne(recent[i]!, null); if (!r.calendar) break;
    if (parseCalendarQuery(recent[i]!)) start = i;
  }
  if (start < 0) return null;
  let last: string | null = null;
  for (let i = start; i < recent.length; i++) last = resolveOne(recent[i]!, last).query ?? last;
  return last;
}

/** Routes a follow-up to calendar queries, or null to leave the turn to the normal flow.
 *  [priorUserTexts]: this session's earlier user turns, oldest first. */
export function calendarRoute(text: string, priorUserTexts: string[]): CalendarRoute | null {
  const t = norm(text).replace(/\?$/, "");
  const recheckWords = RECHECK.test(t);
  if (parseCalendarQuery(text)) return recheckWords ? { queries: [text], recheck: true, reason: "recheck" } : null; // the normal calendar path handles it
  const last = calendarThread(priorUserTexts);
  const fresh = !priorUserTexts.length;
  const b = BARE.exec(t);
  // with no conversation yet, only the explicit "what/how about <day>" counts as a calendar question
  if (b && (last || (fresh && /^(?:and )?(?:what|how) about/.test(t)))) return { queries: [q(b[1]!)], recheck: false, reason: "bare" };
  if (!last) return null;
  const c = CORRECTION.exec(t);
  if (c) { const named = q(c[1]!); return { queries: named === last ? [named] : [named, last], recheck: true, reason: "correction" }; }
  if (recheckWords) { const d = daysIn(t); return { queries: d.length ? d.map(q) : [last], recheck: true, reason: "recheck" }; }
  return null;
}

// ---------- model replies that state calendar contents ----------
const CLAIM = /\b(?:you(?:'ve| have)(?: got)?|you got|there(?:'s| is| are)|(?:'s|is|are) (?:pretty |totally |completely |wide |all |still )?(?:free|open|clear|empty|busy|packed|booked)|looks? (?:free|open|clear|empty|busy|packed|pretty)|nothing (?:on|planned|scheduled|going on)|you're (?:free|busy|open|clear|booked)|on (?:your|the) calendar|scheduled|appointment|meeting)\b/;
/** Days whose contents a model reply asserts ("Thursday is clear", "Friday you've got a meeting at 10"). The model never
 *  sees the calendar, so any such sentence is a guess and gets replaced with a real lookup. */
export function calendarClaimDays(reply: string): string[] {
  const out: string[] = [];
  for (const s of reply.match(/[^.!?]+[.!?]*/g) ?? [reply]) {
    // a question back ("want me to check Friday?") asserts nothing; "Tomorrow's pretty open, what's on your mind?" still does
    const body = /\?\s*$/.test(s) ? s.replace(/[^,;]*\?\s*$/, "") : s; if (!body.trim()) continue;
    if (!CLAIM.test(norm(body))) continue;
    for (const d of daysIn(body)) if (!out.includes(d)) out.push(d);
  }
  return out.map(q);
}
