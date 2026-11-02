// Clock context + time fast path. Pure checks, then explorer prompts on a DB COPY (fake LLM, no network, no speech).
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { timeFastPath, nowSentence, withClock, clockContext } from "./clock.js";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };
const TZ = "America/Chicago";
const at = (iso: string) => new Date(iso);
const eve = at("2026-11-02T01:54:00Z"); // Sun Nov 1 2026 7:54 PM CST

check("nowSentence", nowSentence(eve, TZ) === "It is Sunday, November 1, 2026, 7:54 PM Central.", nowSentence(eve, TZ));
check("DST: summer is Central too", nowSentence(at("2026-07-04T14:05:00Z"), TZ) === "It is Saturday, July 4, 2026, 9:05 AM Central.", nowSentence(at("2026-07-04T14:05:00Z"), TZ));
for (const [q, want] of [
  ["What time is it?", "It's 7:54 in the evening."], ["what time is it", "It's 7:54 in the evening."], ["Hey Bailey, what time is it right now?", "It's 7:54 in the evening."],
  ["What's the time?", "It's 7:54 in the evening."], ["Can you tell me what time it is?", "It's 7:54 in the evening."], ["What’s the time now", "It's 7:54 in the evening."],
  ["What's the date?", "Today is Sunday, November 1, 2026."], ["What is today's date?", "Today is Sunday, November 1, 2026."],
  ["What day is it?", "It's Sunday, November 1."], ["What's today?", "It's Sunday, November 1."], ["What day of the week is it today?", "It's Sunday, November 1."],
] as const) check(`fast path "${q}"`, timeFastPath(q, eve, TZ) === want, timeFastPath(q, eve, TZ));
for (const q of ["How much time will this take?", "What time is my meeting?", "What time does the store close?", "What's the date of the launch?", "What day is the meeting?",
  "Is it time to go?", "What time zone am I in?", "What's today's plan?", "Remind me what time it is in Tokyo", "what time is it in London", "Tell me about time management", ""])
  check(`no fast path "${q}"`, timeFastPath(q, eve, TZ) === null, timeFastPath(q, eve, TZ));
check("morning / noon / midnight / o'clock", timeFastPath("what time is it", at("2026-11-01T14:07:00Z"), TZ) === "It's 8:07 in the morning." && timeFastPath("what time is it", at("2026-11-01T18:00:00Z"), TZ) === "It's noon."
  && timeFastPath("what time is it", at("2026-11-02T06:00:00Z"), TZ) === "It's midnight." && timeFastPath("what time is it", at("2026-11-01T20:00:00Z"), TZ) === "It's 2 o'clock in the afternoon.");
const wc = withClock([{ role: "system", content: "SYS" }, { role: "user", content: "hi" }], eve);
check("withClock appends to system once", wc[0]!.content.startsWith("SYS") && wc[0]!.content.includes("Sunday, November 1, 2026") && withClock(wc, eve)[0]!.content === wc[0]!.content && wc[1]!.content === "hi");
check("withClock adds a system message when missing", withClock([{ role: "user", content: "x" }], eve)[0]!.role === "system");
check("clockContext mentions no calendar", /no calendar/i.test(clockContext(eve)));

// ---------- explorer on a DB copy ----------
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath);
const { createExplorer } = await import("./voice/explore.js");
const prompts: string[] = []; let generalCalls = 0;
const ex = createExplorer({ db, model: "fake", now: () => eve.getTime(), embed: async xs => xs.map(() => Array(768).fill(0.01)),
  llm: async (m) => { prompts.push(m.find(x => x.role === "system")?.content ?? ""); return "I have no calendar access, so I can't see your meetings."; },
  captureIdea: async c => ({ id: "x", title: c }), createSkill: async () => ({ status: 202, body: { skillId: "s" } }), createIdea: async t => ({ id: "i", title: t }),
  createTopicSkill: async () => ({ status: 202, body: { skillId: "t" } }), generalAnswer: async () => { generalCalls++; return "General."; } });
const v = await ex.handle("test:clock", "What time is it?");
check("voice fast path: instant, no LLM", v.reply === "It's 7:54 in the evening." && v.intent === "time" && generalCalls === 0 && prompts.length === 0, v);
const sid = ex.store.startSession({ channel: "web", ideaId: null }).id;
{
  const w = await ex.webMessage(sid, "What time is my meeting?");
  check("web: meeting question goes to LLM with date in prompt", prompts.length > 0 && prompts.at(-1)!.includes("Sunday, November 1, 2026, 7:54 PM Central"), { reply: w.reply, n: prompts.length });
  const w2 = await ex.webMessage(sid, "What's the date?");
  check("web fast path date", w2.reply === "Today is Sunday, November 1, 2026.", w2.reply);

  ex.setTutor(sid, true, ["Dart"]);
  const w3 = await ex.webMessage(sid, "Explain async in Dart");
  check("tutor prompt has date", prompts.at(-1)!.includes("CURRENT DATE AND TIME") && prompts.at(-1)!.includes("7:54 PM"), { n: prompts.length });
}
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
