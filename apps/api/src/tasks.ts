// Task tracking (voice + web chat + API). Deterministic regex intents (no LLM), fuzzy matching with a clarifying
// question, confirmation before delete (soft delete: status='deleted', rows are never dropped).
// Due dates are local calendar dates (YYYY-MM-DD) in BRAIN_TZ (America/Chicago) via clock.ts.
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { BRAIN_TZ } from "./clock.js";

export type Task = { id: string; title: string; notes: string | null; status: "open" | "done" | "deleted"; due_date: string | null; source: string; created_at: number; updated_at: number; completed_at: number | null };

// ---------- schema (idempotent, additive: only creates the new table) ----------
export function ensureTaskTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','deleted')),
    due_date TEXT,
    source TEXT NOT NULL DEFAULT 'api',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS tasks_status_due ON tasks(status, due_date);`);
}

// ---------- local dates ----------
export function localYMD(d = new Date(), tz = BRAIN_TZ): string { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
const ymdToUTC = (s: string) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y!, m! - 1, d!)); };
export function addDays(ymd: string, n: number) { const d = ymdToUTC(ymd); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const DOW = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const dow = (ymd: string) => ymdToUTC(ymd).getUTCDay();

/** Speakable date relative to today: "today", "tomorrow", "Friday", "November 12". */
export function spokenDate(ymd: string, today: string): string {
  if (ymd === today) return "today";
  if (ymd === addDays(today, 1)) return "tomorrow";
  if (ymd === addDays(today, -1)) return "yesterday";
  const d = ymdToUTC(ymd); const diff = Math.round((d.getTime() - ymdToUTC(today).getTime()) / 864e5);
  const name = DOW[d.getUTCDay()]!; const cap = name[0]!.toUpperCase() + name.slice(1);
  if (diff > 1 && diff < 7) return cap;
  const m = MONTHS[d.getUTCMonth()]!; return `${m[0]!.toUpperCase() + m.slice(1)} ${d.getUTCDate()}`;
}

const DATE_SRC = String.raw`(?:today|tonight|this (?:morning|afternoon|evening)|tomorrow(?: (?:morning|afternoon|evening|night))?|the day after tomorrow|(?:this |next |on |by |this coming )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)|in (?:a|one|two|three|four|five|six|seven|\d+) (?:days?|weeks?)|next week|this weekend|(?:on |by )?(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.? \d{1,2}(?:st|nd|rd|th)?|(?:on |by )?(?:the )?\d{1,2}(?:st|nd|rd|th)(?: of (?:january|february|march|april|may|june|july|august|september|october|november|december))?)`;
const NUM: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7 };

/** Parses a date phrase (whole string) to YYYY-MM-DD in local time, or null. */
export function parseDue(phrase: string, now = new Date(), tz = BRAIN_TZ): string | null {
  const p = phrase.toLowerCase().replace(/[,.]/g, " ").replace(/\s+/g, " ").trim().replace(/^(?:due|for|by|on) /, "");
  const today = localYMD(now, tz);
  if (/^(today|tonight|this (morning|afternoon|evening))$/.test(p)) return today;
  if (/^tomorrow/.test(p)) return addDays(today, 1);
  if (p === "the day after tomorrow") return addDays(today, 2);
  let m = /^in (\w+) (day|week)s?$/.exec(p);
  if (m) { const n = NUM[m[1]!] ?? Number(m[1]); if (Number.isFinite(n)) return addDays(today, n * (m[2] === "week" ? 7 : 1)); }
  if (p === "next week") return addDays(today, ((8 - dow(today)) % 7) || 7); // next Monday
  if (p === "this weekend") { const n = (6 - dow(today) + 7) % 7; return addDays(today, n); }
  m = /^(this |next |on |by |this coming )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(p);
  if (m) {
    let n = (DOW.indexOf(m[2]!) - dow(today) + 7) % 7;
    if (n === 0) n = m[1] === "this " ? 0 : 7; // "Friday" said on a Friday means next week, "this Friday" means today
    return addDays(today, n);
  }
  m = /^(?:on |by )?([a-z]+) (\d{1,2})(?:st|nd|rd|th)?$/.exec(p);
  if (m) {
    const mi = MONTHS.findIndex(x => x.startsWith(m![1]!.slice(0, 3))); const day = Number(m[2]);
    if (mi >= 0 && day >= 1 && day <= 31) { let y = Number(today.slice(0, 4)); let s = `${y}-${String(mi + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`; if (s < today) s = `${y + 1}${s.slice(4)}`; return s; }
  }
  m = /^(?:on |by )?(?:the )?(\d{1,2})(?:st|nd|rd|th)(?: of ([a-z]+))?$/.exec(p);
  if (m) {
    const day = Number(m[1]); const [y, mo] = today.split("-").map(Number) as [number, number];
    const mi = m[2] ? MONTHS.indexOf(m[2]) : mo - 1; if (mi < 0 || day < 1 || day > 31) return null;
    let s = `${y}-${String(mi + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (s < today) s = m[2] ? `${y + 1}${s.slice(4)}` : (mi === 11 ? `${y + 1}-01-${s.slice(8)}` : `${y}-${String(mi + 2).padStart(2, "0")}-${s.slice(8)}`);
    return s;
  }
  return null;
}
/** Splits "call the plumber on Friday" -> { title: "call the plumber", due: "2026-11-06" }. */
export function splitDue(text: string, now = new Date(), tz = BRAIN_TZ): { title: string; due: string | null } {
  const m = new RegExp(String.raw`[\s,]+(?:due |for |by |on )?(${DATE_SRC})[\s.!?]*$`, "i").exec(text);
  if (m) { const due = parseDue(m[1]!, now, tz); if (due) return { title: text.slice(0, m.index).trim(), due }; }
  const lead = new RegExp(String.raw`^(${DATE_SRC})[\s,]+(?:i need to |i have to )?`, "i").exec(text);
  if (lead) { const due = parseDue(lead[1]!, now, tz); if (due) return { title: text.slice(lead[0].length).trim(), due }; }
  return { title: text.trim(), due: null };
}

// ---------- store ----------
export function createTaskStore(db: Database.Database, now = () => Date.now()) {
  ensureTaskTables(db);
  const get = (id: string) => db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as Task | undefined;
  return {
    get,
    add(title: string, due: string | null = null, source = "api", notes: string | null = null): Task {
      const t = now(); const id = randomUUID();
      db.prepare(`INSERT INTO tasks (id, title, notes, status, due_date, source, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?)`).run(id, title, notes, due, source, t, t);
      return get(id)!;
    },
    list(status: "open" | "done" | "deleted" | "all" = "open"): Task[] {
      const order = `ORDER BY due_date IS NULL, due_date, created_at`;
      return (status === "all" ? db.prepare(`SELECT * FROM tasks WHERE status != 'deleted' ${order}`).all() : db.prepare(`SELECT * FROM tasks WHERE status = ? ${order}`).all(status)) as Task[];
    },
    update(id: string, p: { title?: string; due_date?: string | null; status?: Task["status"]; notes?: string | null }): Task | undefined {
      const cur = get(id); if (!cur) return undefined; const t = now();
      const status = p.status ?? cur.status;
      db.prepare(`UPDATE tasks SET title = ?, due_date = ?, status = ?, notes = ?, updated_at = ?, completed_at = ? WHERE id = ?`)
        .run(p.title ?? cur.title, p.due_date === undefined ? cur.due_date : p.due_date, status, p.notes === undefined ? cur.notes : p.notes, t, status === "done" ? (cur.completed_at ?? t) : null, id);
      return get(id);
    },
    counts(today = localYMD(new Date(now()))) {
      const r = db.prepare(`SELECT
        SUM(status='open') open, SUM(status='done') done,
        SUM(status='open' AND due_date IS NOT NULL AND due_date < ?) overdue,
        SUM(status='open' AND due_date = ?) dueToday FROM tasks`).get(today, today) as any;
      return { open: r.open ?? 0, done: r.done ?? 0, overdue: r.overdue ?? 0, dueToday: r.dueToday ?? 0 };
    }
  };
}
export type TaskStore = ReturnType<typeof createTaskStore>;

// ---------- 7 AM briefing hook ----------
/** Open tasks that are overdue or due today, plus a short spoken sentence. Used by the (future) M4 morning briefing. */
export function briefingTasks(store: TaskStore, now = new Date(), tz = BRAIN_TZ) {
  const today = localYMD(now, tz);
  const open = store.list("open");
  const overdue = open.filter(t => t.due_date && t.due_date < today);
  const dueToday = open.filter(t => t.due_date === today);
  const parts: string[] = [];
  if (dueToday.length) parts.push(`${dueToday.length === 1 ? "One task is" : `${words(dueToday.length)} tasks are`} due today: ${joinList(dueToday.map(t => t.title))}.`);
  if (overdue.length) parts.push(`${overdue.length === 1 ? "One is" : `${words(overdue.length)} are`} overdue: ${joinList(overdue.map(t => t.title))}.`);
  return { today, overdue, dueToday, openCount: open.length, text: parts.join(" ") || (open.length ? `Nothing is due today; you have ${words(open.length).toLowerCase()} open ${open.length === 1 ? "task" : "tasks"}.` : "") };
}

// ---------- fuzzy matching ----------
const STOP = new Set(["the", "a", "an", "to", "my", "task", "tasks", "item", "one", "thing", "about", "for", "of", "on", "and", "with", "that"]);
const toks = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w && !STOP.has(w)).map(w => w.replace(/(ing|ed|es|s)$/, ""));
const bigrams = (s: string) => { const x = s.toLowerCase().replace(/[^a-z0-9]+/g, ""); const out = new Set<string>(); for (let i = 0; i < x.length - 1; i++) out.add(x.slice(i, i + 2)); return out; };
export function similarity(query: string, title: string): number {
  const q = toks(query), t = new Set(toks(title)); if (!q.length) return 0;
  const tokenScore = q.filter(w => t.has(w) || [...t].some(x => x.length > 3 && (x.startsWith(w) || w.startsWith(x)))).length / q.length;
  const a = bigrams(query), b = bigrams(title); let inter = 0; for (const g of a) if (b.has(g)) inter++;
  const dice = a.size + b.size ? (2 * inter) / (a.size + b.size) : 0;
  return Math.max(tokenScore, dice * 0.9);
}
export const TASK_MATCH = { floor: Number(process.env.TASK_MATCH_FLOOR ?? 0.5), margin: Number(process.env.TASK_MATCH_MARGIN ?? 0.15) };
export function matchTasks(query: string, tasks: Task[]): { kind: "one" | "ambiguous" | "none"; top: Task[] } {
  const ranked = tasks.map(t => ({ t, s: similarity(query, t.title) })).filter(x => x.s >= TASK_MATCH.floor).sort((a, b) => b.s - a.s);
  if (!ranked.length) return { kind: "none", top: [] };
  if (ranked.length === 1 || ranked[0]!.s - ranked[1]!.s >= TASK_MATCH.margin) return { kind: "one", top: [ranked[0]!.t] };
  const best = ranked[0]!.s; return { kind: "ambiguous", top: ranked.filter(x => best - x.s < TASK_MATCH.margin).slice(0, 3).map(x => x.t) };
}

// ---------- intents ----------
export type TaskIntent =
  | { kind: "add"; title: string; due: string | null }
  | { kind: "list"; when: "all" | "today" | "tomorrow" | "week" | "overdue" }
  | { kind: "complete"; query: string }
  | { kind: "remove"; query: string }
  | { kind: "reschedule"; query: string; due: string }
  | { kind: "rename"; query: string; title: string };

const clean = (t: string) => t.replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
const LEAD = String.raw`^(?:(?:hey |hi |ok(?:ay)? )?bailey[,.!]? )?(?:(?:ok(?:ay)?|so|um|uh|and|also)[,]? )*(?:please |can you |could you |would you |will you |i'd like (?:you )?to |i would like (?:you )?to |i want (?:you )?to |i wanna |i'd love (?:you )?to |let's |let me |help me |go ahead and |just |quickly )*`;
const strip = (s: string) => s.replace(/[\s.!?]+$/, "").replace(/^(?:to |that i |that )/i, "").replace(/\s+(?:please|for me|bailey)$/i, "").trim();
/** "Call Andrew" -> "call Andrew", but keep acronyms/names like "KDA Chromium upgrade". */
const lcFirst = (x: string) => /^[A-Z][a-z]/.test(x) ? x.charAt(0).toLowerCase() + x.slice(1) : x;
const FILLER_ONLY = /^(?:(?:for|to|a|an|the|that|called|me|um+|uh+|like|so|please|it|this|something)[\s,.!?]*)*$/i;
const NOT_TASK = /^(?:know|understand|learn|figure out|decide|think|ask you|talk|tell you|find out|explain|see|check whether|remember)\b/i;

/** Detects a task request. Returns null for anything else (including "remember ..." memory requests). */
/** strict: only explicit phrasings ("add a task…", "mark … done"); used in tutor mode, where "I need to…" / "I finished…" is about code. */
export function parseTaskIntent(raw: string, now = new Date(), tz = BRAIN_TZ, opts: { strict?: boolean } = {}): TaskIntent | null {
  const text = clean(raw); const t = text.toLowerCase();
  if (/^(?:please )?remember\b/i.test(text.replace(new RegExp(LEAD, "i"), ""))) return null; // memory, not tasks
  const R = (s: string) => new RegExp(LEAD + s, "i");
  let m: RegExpExecArray | null;

  // list
  if (R(String.raw`(?:what(?:'s| is| are)(?: (?:on|in))? (?:my|the) (?:to-?do |task |tasks? )?list|what are my (?:tasks|to-?dos)|(?:list|show|read|tell)(?: me)? (?:all )?my (?:tasks|to-?dos|to-?do list|list)|do i have any (?:tasks|to-?dos)|any tasks)(?: for)?(?: (today|tomorrow|this week))?[\s.?!]*$`).test(text)
    || R(String.raw`what do i (?:need|have|got) to do(?: (today|tomorrow|this week))?[\s.?!]*$`).test(text)
    || R(String.raw`what(?:'s| is) (overdue|due(?: (today|tomorrow|this week))?)[\s.?!]*$`).test(text)) {
    const when = /overdue/.test(t) ? "overdue" : /today/.test(t) ? "today" : /tomorrow/.test(t) ? "tomorrow" : /this week/.test(t) ? "week" : /\bdue\b/.test(t) ? "today" : "all";
    return { kind: "list", when };
  }
  // reschedule / rename
  if ((m = R(String.raw`(?:move|change|reschedule|push|set)(?: the)?(?: task)? (.+?) (?:to|until|for|due) (${DATE_SRC})[\s.!?]*$`).exec(text))) {
    const due = parseDue(m[2]!, now, tz); if (due) return { kind: "reschedule", query: strip(m[1]!).replace(/^(?:the )?due date (?:of|for) /i, ""), due };
  }
  if ((m = R(String.raw`(?:rename|change)(?: the)?(?: task)? (.+?) (?:to say|to|into) (.+)$`).exec(text)) && /\b(?:rename|task)\b/i.test(text)) return { kind: "rename", query: strip(m[1]!), title: strip(m[2]!) };
  // complete
  if ((m = R(String.raw`(?:mark|check|tick|cross)(?: off)?(?: the)?(?: task)? (.+?)(?: as)?(?: (?:done|complete|completed|finished|off))?(?: (?:off )?(?:my |the )?list)?[\s.!?]*$`).exec(text)) && /\b(?:done|complete|completed|finished|off)\b/i.test(text)) return { kind: "complete", query: strip(m[1]!) };
  if ((m = R(String.raw`(?:i(?:'ve| have)? (?:just )?(?:finished|completed|done with|did)|i'm done with|done with|finished) (?:the task )?(.+?)[\s.!?]*$`).exec(text)) && !/\?$/.test(text) && !opts.strict) return { kind: "complete", query: strip(m[1]!) };
  if ((m = R(String.raw`(?:the )?(.+?) (?:task )?is (?:done|finished|complete|completed)[\s.!?]*$`).exec(text)) && text.split(" ").length <= 10) return { kind: "complete", query: strip(m[1]!) };
  // remove
  if ((m = R(String.raw`(?:remove|delete|cancel|drop|get rid of|scratch|take)(?: the)?(?: task)? (.+?)(?: off| from)?(?: (?:my|the) (?:to-?do |task )?list)?[\s.!?]*$`).exec(text)) && (/\b(?:task|list|to-?do)\b/i.test(text) || /^(?:remove|delete|scratch|drop)\b/i.test(text.replace(new RegExp(LEAD, "i"), "")))) return { kind: "remove", query: strip(m[1]!) };
  // add
  const addRes = [
    String.raw`(?:add|create|make|put|new|set|start)(?: me)?(?: a| an| the)?(?: new)? (?:task|to[- ]?do(?: item)?|reminder)(?: (?:to|on) (?:my|the) (?:to[- ]?do |task )?list)?(?:(?: to| for| called| that says| saying)?[:,]? (.+?))?[\s.!?]*$`,
    String.raw`(?:add|put|write|stick) (.+?) (?:to|on|in|onto) (?:my|the) (?:to[- ]?do |task |tasks |shopping )?list(.*)$`,
    String.raw`(?:add|put) (?:(?:this |something )?(?:to|on) )?(?:my|the) (?:to[- ]?do |task |tasks )?list[:,]?(?: that i need to| to)? (.+)$`,
    String.raw`remind me (?:to |that i need to |that i have to )(.+)$`,
    String.raw`(?:don't let me forget|make sure i (?:remember )?)(?: to)? (.+)$`,
    String.raw`(?:i need to|i have to|i've got to|i gotta|i must|i should) (.+)$`
  ];
  // Fallback: clearly about adding a task but in a shape the patterns above don't cover ("I'd like to add a task.",
  // "can we make a new to-do") -> ask for the title instead of falling through to the general LLM.
  const addFallback = () => {
    const bare = text.replace(new RegExp(LEAD, "i"), "");
    if (/^(?:how|what|why|where|when|which|who|do|does|did|is|are|should|can i|could i)\b/i.test(bare)) return null;
    if (/\b(?:add|create|make|put|new|set up|set|start|log|jot)\b[^.!?]{0,30}\b(?:task|to[- ]?do|reminder)s?\b/i.test(text) && text.split(" ").length <= 12) return { kind: "add", title: "", due: null } as TaskIntent;
    return null;
  };
  for (let i = 0; i < addRes.length; i++) {
    if (!(m = R(addRes[i]!).exec(text))) continue;
    let body = ((m[1] ?? "") + (i === 1 ? (m[2] ?? "") : "")).trim();
    // "can you add a task for X?" is a request; "how do I add a task?" or "I need to…?" is a question
    if (/\?$/.test(text) && (i >= 4 || /^(?:how|what|why|where|when|which|who|do|does|did|is|are|should|can i|could i)\b/i.test(text.replace(new RegExp(LEAD, "i"), "")))) return null;
    if (opts.strict && i >= 4) return null;
    if (i <= 2 && FILLER_ONLY.test(body)) return { kind: "add", title: "", due: null }; // "add a task for…" cut short: ask what
    if (i === 5 && (NOT_TASK.test(body) || body.split(" ").length > 14)) return null;
    const { title, due } = splitDue(body, now, tz);
    const tt = strip(title).replace(/^(?:for|to|that|called)\s+/i, ""); if (FILLER_ONLY.test(tt)) return { kind: "add", title: "", due }; if (!tt || tt.split(" ").length > 20) return null;
    return { kind: "add", title: lcFirst(tt), due };
  }
  return opts.strict ? null : addFallback();
}

// ---------- conversation handler (shared by voice and web) ----------
type Pending = { kind: "delete"; id: string; at: number } | { kind: "title"; due: string | null; at: number } | { kind: "choose"; action: "complete" | "remove" | "reschedule" | "rename"; ids: string[]; due?: string; title?: string; at: number };
export const PENDING_TTL_MS = 2 * 60_000;
const YES = /^(?:yes|yeah|yep|yup|sure|ok(?:ay)?|do it|go ahead|please do|correct|right|confirm|delete it|yes please)\b/i;
const NO = /^(?:no|nope|nah|cancel|don't|do not|never ?mind|keep it|stop)\b/i;
const ORD: Array<[RegExp, number]> = [[/\b(first|one|1st|1)\b/i, 0], [/\b(second|two|2nd|2)\b/i, 1], [/\b(third|three|3rd|3)\b/i, 2]];
export function words(n: number) { return ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"][n] ?? String(n); }
export function joinList(xs: string[]) { return xs.length <= 1 ? (xs[0] ?? "") : xs.length === 2 ? `${xs[0]} and ${xs[1]}` : `${xs.slice(0, -1).join(", ")}, and ${xs[xs.length - 1]}`; }

export type TaskReply = { reply: string; intent: string; taskIds?: string[] };
export function createTaskAgent(store: TaskStore, opts: { now?: () => number; tz?: string; maxSpoken?: number } = {}) {
  const now = opts.now ?? (() => Date.now()); const tz = opts.tz ?? BRAIN_TZ; const maxSpoken = opts.maxSpoken ?? 5;
  const pending = new Map<string, Pending>();
  const dueText = (t: Task, today: string) => t.due_date ? (t.due_date < today ? `, overdue since ${spokenDate(t.due_date, today)}` : `, due ${spokenDate(t.due_date, today)}`) : "";
  const leftText = () => { const n = store.list("open").length; return n === 0 ? "Your list is clear." : `${words(n)} left.`; };

  function act(action: "complete" | "remove" | "reschedule" | "rename", t: Task, scope: string, extra: { due?: string; title?: string }): TaskReply {
    const today = localYMD(new Date(now()), tz);
    if (action === "complete") { store.update(t.id, { status: "done" }); return { reply: `Done: ${t.title}. ${leftText()}`, intent: "task_complete", taskIds: [t.id] }; }
    if (action === "reschedule") { store.update(t.id, { due_date: extra.due! }); return { reply: `Moved ${t.title} to ${spokenDate(extra.due!, today)}.`, intent: "task_edit", taskIds: [t.id] }; }
    if (action === "rename") { store.update(t.id, { title: extra.title! }); return { reply: `Renamed it to ${extra.title}.`, intent: "task_edit", taskIds: [t.id] }; }
    pending.set(scope, { kind: "delete", id: t.id, at: now() });
    return { reply: `Delete ${t.title} from your list?`, intent: "task_confirm_delete", taskIds: [t.id] };
  }

  /** Handles a turn if it is about tasks (or answers a pending task question); returns null otherwise. */
  function handle(scope: string, text: string, source: "voice" | "web" = "voice", o: { strict?: boolean } = {}): TaskReply | null {
    const p = pending.get(scope); const t = clean(text).replace(/^(?:bailey[,.!]? )/i, "");
    if (p && now() - p.at > PENDING_TTL_MS) pending.delete(scope);
    else if (p) {
      if (p.kind === "title") {
        pending.delete(scope);
        if (NO.test(t) || /^(?:never ?mind|cancel|forget it)\b/i.test(t)) return { reply: "Okay, never mind.", intent: "task_add" };
        const again = parseTaskIntent(text, new Date(now()), tz, o);
        if (!again || again.kind === "add") {
          const sp = again?.kind === "add" && again.title ? { title: again.title, due: again.due } : splitDue(t, new Date(now()), tz);
          const title = strip(sp.title).replace(/^(?:to|for)\s+/i, ""); const due = sp.due ?? p.due;
          if (title && !FILLER_ONLY.test(title)) { const task = store.add(lcFirst(title), due, source); return { reply: `Added: ${task.title}${task.due_date ? `, due ${spokenDate(task.due_date, localYMD(new Date(now()), tz))}` : ""}.`, intent: "task_add", taskIds: [task.id] }; }
        }
      } else if (p.kind === "delete") {
        if (YES.test(t)) { pending.delete(scope); const task = store.get(p.id); if (!task || task.status === "deleted") return { reply: "That task is already gone.", intent: "task_remove" }; store.update(p.id, { status: "deleted" }); return { reply: `Deleted ${task.title}.`, intent: "task_remove", taskIds: [p.id] }; }
        if (NO.test(t)) { pending.delete(scope); return { reply: "Okay, I'll keep it.", intent: "task_remove" }; }
        pending.delete(scope);
      } else {
        const opts2 = p.ids.map(id => store.get(id)).filter((x): x is Task => !!x && x.status === "open");
        if (NO.test(t)) { pending.delete(scope); return { reply: "Okay, never mind.", intent: `task_${p.action}` }; }
        let chosen: Task | undefined;
        // a name ("the dog food one") wins over an ordinal ("the first one"/"that one")
        const named = t.replace(/^(?:the|that)\s+/i, "").replace(/\s+one[.!?]?$/i, "");
        if (!parseTaskIntent(t, new Date(now()), tz)) { const mm = matchTasks(named, opts2); if (mm.kind === "one") chosen = mm.top[0]; }
        if (!chosen) for (const [re, i] of ORD) if (re.test(t) && t.split(" ").length <= 5) { chosen = opts2[i]; break; }
        if (chosen) { pending.delete(scope); return act(p.action, chosen, scope, p); }
        pending.delete(scope);
      }
    }
    const intent = parseTaskIntent(text, new Date(now()), tz, o); if (!intent) return null;
    const today = localYMD(new Date(now()), tz);
    if (intent.kind === "add") {
      if (!intent.title) { pending.set(scope, { kind: "title", due: intent.due, at: now() }); return { reply: "Sure. What's the task?", intent: "task_add" }; }
      const task = store.add(intent.title, intent.due, source);
      return { reply: `Added: ${task.title}${task.due_date ? `, due ${spokenDate(task.due_date, today)}` : ""}.`, intent: "task_add", taskIds: [task.id] };
    }
    if (intent.kind === "list") {
      let open = store.list("open"); const all = open.length;
      const end = addDays(today, 6);
      if (intent.when === "today") open = open.filter(x => x.due_date && x.due_date <= today);
      if (intent.when === "tomorrow") open = open.filter(x => x.due_date === addDays(today, 1));
      if (intent.when === "week") open = open.filter(x => x.due_date && x.due_date <= end);
      if (intent.when === "overdue") open = open.filter(x => x.due_date && x.due_date < today);
      const label = { all: "", today: " due today", tomorrow: " due tomorrow", week: " due this week", overdue: " overdue" }[intent.when];
      if (!open.length) return { reply: all === 0 ? "Your task list is empty." : intent.when === "all" ? "Your task list is empty." : `Nothing${label.replace(" due", " is due").replace(" overdue", " is overdue")}. You have ${words(all).toLowerCase()} open ${all === 1 ? "task" : "tasks"} in total.`, intent: "task_list" };
      const shown = open.slice(0, source === "voice" ? maxSpoken : 50);
      const items = shown.map(x => x.title + (intent.when === "all" || intent.when === "week" || (intent.when === "today" && x.due_date! < today) ? dueText(x, today) : ""));
      const more = open.length - shown.length;
      return { reply: `You have ${words(open.length).toLowerCase()} ${open.length === 1 ? "task" : "tasks"}${label}: ${source === "voice" ? joinList(items) : items.join("; ")}${more > 0 ? `, and ${words(more).toLowerCase()} more` : ""}.`, intent: "task_list", taskIds: shown.map(x => x.id) };
    }
    const open = store.list("open");
    if (!open.length) return { reply: "Your task list is empty.", intent: `task_${intent.kind}` };
    const m = matchTasks(intent.query, open);
    const action = intent.kind === "complete" ? "complete" : intent.kind === "remove" ? "remove" : intent.kind === "reschedule" ? "reschedule" : "rename";
    const extra = { due: (intent as any).due, title: (intent as any).title };
    if (m.kind === "none") return { reply: `I couldn't find a task like ${intent.query}.`, intent: `task_${action}` };
    if (m.kind === "ambiguous") {
      pending.set(scope, { kind: "choose", action, ids: m.top.map(x => x.id), ...extra, at: now() });
      const ts = m.top.map(x => x.title);
      return { reply: `Which one: ${ts.slice(0, -1).join(", ")} or ${ts[ts.length - 1]}?`, intent: "task_clarify", taskIds: m.top.map(x => x.id) };
    }
    return act(action, m.top[0]!, scope, extra);
  }
  return { handle, pending };
}
