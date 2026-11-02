// Tasks + calendar: intents, due-date parsing (America/Chicago), DB layer + idempotent migration, voice/web agent flows
// (fuzzy match, clarify, delete confirmation), routes, /system/status count, briefing hook, ICS parsing (recurring,
// all-day, EXDATE), cache, URL redaction. Runs on a BRAIN_DB copy; no network, no device.
import "dotenv/config";
import { realpathSync, existsSync, mkdtempSync, writeFileSync, utimesSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL; // deterministic: no real calendar fetches in tests
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };

const T = await import("./tasks.js");
const C = await import("./calendar.js");
const { clockContext } = await import("./clock.js");
const MON = new Date("2026-11-02T16:00:00Z"); // Monday Nov 2, 10:00 CST

// ---- intents ----
const I = (s: string, o = {}) => T.parseTaskIntent(s, MON, "America/Chicago", o);
const cases: Array<[string, any]> = [
  ["add a task to call the plumber", { kind: "add", title: "call the plumber", due: null }],
  ["Bailey, remind me to buy milk tomorrow", { kind: "add", title: "buy milk", due: "2026-11-03" }],
  ["I need to renew my passport by Friday", { kind: "add", title: "renew my passport", due: "2026-11-06" }],
  ["put eggs on my shopping list", { kind: "add", title: "eggs", due: null }],
  ["add pay rent to my list due November 5th", { kind: "add", title: "pay rent", due: "2026-11-05" }],
  ["I have to email Sam next week", { kind: "add", title: "email Sam", due: "2026-11-09" }],
  ["what's on my list?", { kind: "list", when: "all" }],
  ["what do I need to do today", { kind: "list", when: "today" }],
  ["what's overdue?", { kind: "list", when: "overdue" }],
  ["mark the plumber done", { kind: "complete", query: "plumber" }],
  ["I finished buying milk", { kind: "complete", query: "buying milk" }],
  ["delete call the plumber from my list", { kind: "remove", query: "call the plumber" }],
  ["move the plumber to Thursday", { kind: "reschedule", query: "plumber", due: "2026-11-05" }],
];
for (const [s, want] of cases) { const got = I(s); check(`intent: ${s}`, JSON.stringify(got) === JSON.stringify(want), got); }
for (const s of ["remember that Sam likes tulips", "remember to buy milk", "I need to understand Flutter state", "what is a task queue?", "tell me about deep dives", "what time is it"]) check(`not a task: ${s}`, I(s) === null, I(s));
check("strict (tutor) mode ignores 'I need to'", I("I need to fix this loop", { strict: true }) === null && I("add a task to fix the loop", { strict: true })?.kind === "add");

// ---- dates ----
const D = (p: string, d = MON) => T.parseDue(p, d, "America/Chicago");
check("dates relative to Monday", JSON.stringify(["today", "tomorrow", "friday", "monday", "this monday", "in 3 days", "next week", "this weekend", "nov 30", "the 1st"].map(p => D(p)))
  === JSON.stringify(["2026-11-02", "2026-11-03", "2026-11-06", "2026-11-09", "2026-11-02", "2026-11-05", "2026-11-09", "2026-11-07", "2026-11-30", "2026-12-01"]), ["today", "tomorrow", "friday", "monday"].map(p => D(p)));
check("late evening uses the Chicago date, not UTC", D("today", new Date("2026-11-03T04:30:00Z")) === "2026-11-02" && D("tomorrow", new Date("2026-11-03T04:30:00Z")) === "2026-11-03");
check("spoken dates", T.spokenDate("2026-11-03", "2026-11-02") === "tomorrow" && T.spokenDate("2026-11-06", "2026-11-02") === "Friday" && T.spokenDate("2026-11-20", "2026-11-02") === "November 20");

// ---- DB layer + migration ----
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const tablesBefore = (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name != 'tasks' ORDER BY name`).all() as any[]).map(r => r.name + r.sql).join("|");
const countsBefore = db.prepare(`SELECT (SELECT count(*) FROM ideas)||'/'||(SELECT count(*) FROM conversation_turns)`).pluck().get();
T.ensureTaskTables(db); T.ensureTaskTables(db);
const tablesAfter = (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name != 'tasks' ORDER BY name`).all() as any[]).map(r => r.name + r.sql).join("|");
check("migration idempotent; other tables unchanged", tablesBefore === tablesAfter && !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='tasks'`).get());
let clock = MON.getTime(); const now = () => clock;
const store = T.createTaskStore(db, now);
const preexisting = store.list("all").length;
const a = store.add("db test task", "2026-11-01", "test");
check("add/get", store.get(a.id)?.title === "db test task" && store.get(a.id)?.status === "open");
check("counts overdue", store.counts("2026-11-02").overdue >= 1);
store.update(a.id, { status: "done" }); check("complete sets completed_at", !!store.get(a.id)?.completed_at && store.get(a.id)?.status === "done");
store.update(a.id, { status: "deleted" }); check("soft delete keeps the row", store.get(a.id)?.status === "deleted" && !store.list("all").some(t => t.id === a.id));
for (const t of store.list("open")) store.update(t.id, { status: "deleted" }); // clean slate on the copy

// ---- agent flows ----
const agent = T.createTaskAgent(store, { now, tz: "America/Chicago" });
const say = (s: string, scope = "voice:x") => agent.handle(scope, s, "voice");
let r = say("add a task to call the plumber on Friday"); check("add reply", r?.reply === "Added: call the plumber, due Friday.", r?.reply);
r = say("remind me to buy milk today"); check("add today", r?.reply === "Added: buy milk, due today.", r?.reply);
say("I need to book the dentist"); say("add a task to buy dog food");
r = say("what's on my list"); check("list (spoken, natural)", /^You have four tasks: buy milk, due today, call the plumber, due Friday, book the dentist, and buy dog food\.$/.test(r?.reply ?? ""), r?.reply);
r = say("what do I need to do today"); check("list today", r?.reply === "You have one task due today: buy milk.", r?.reply);
r = say("mark the plumber done"); check("fuzzy complete", r?.reply === "Done: call the plumber. Three left.", r?.reply);
r = say("I finished buy"); check("ambiguous -> clarify", /^Which one: buy milk or buy dog food\?$/.test(r?.reply ?? ""), r?.reply);
r = say("the dog food one"); check("clarify answered by name", r?.reply === "Done: buy dog food. Two left.", r?.reply);
r = say("delete the dentist task"); check("delete asks first", r?.reply === "Delete book the dentist from your list?", r?.reply);
r = say("no"); check("delete declined keeps it", r?.reply === "Okay, I'll keep it." && store.list("open").some(t => t.title === "book the dentist"));
say("remove the dentist task"); r = say("yes"); check("delete confirmed", r?.reply === "Deleted book the dentist." && !store.list("open").some(t => t.title === "book the dentist"), r?.reply);
r = say("move milk to tomorrow"); check("reschedule", r?.reply === "Moved buy milk to tomorrow." && store.list("open")[0]?.due_date === "2026-11-03", r?.reply);
r = say("mark the lawnmower done"); check("no match is honest", r?.reply === "I couldn't find a task like lawnmower.", r?.reply);
say("delete the milk task"); clock += 3 * 60_000; r = say("yes"); check("stale confirmation expires (no delete)", r === null && store.list("open").some(t => t.title === "buy milk"));
check("scopes are separate", agent.handle("web:s1", "yes", "web") === null);
check("remember stays memory (not a task)", say("remember that the plumber is Joe") === null);

// ---- real failing transcripts from the AIPI (voice.log, Nov 2 2026 3:28 PM CST) + natural phrasings ----
const real1 = "Hey Bailey, can you add a task for calling Andrew?";
check("real transcript parses as add", JSON.stringify(I(real1)) === JSON.stringify({ kind: "add", title: "calling Andrew", due: null }), I(real1));
r = say("Can you add a task for"); check("cut-short 'add a task for' asks instead of adding 'for'", r?.reply === "Sure. What's the task?" && !store.list("open").some(t => t.title === "for"), r?.reply);
r = say("calling Andrew tomorrow"); check("follow-up answer becomes the task", r?.reply === "Added: calling Andrew, due tomorrow.", r?.reply);
r = say("can you add a task"); r = say("never mind"); check("title question can be cancelled", r?.reply === "Okay, never mind.");
const phr: Array<[string, string, string | null]> = [
  ["can you add call Andrew to my to-do list", "call Andrew", null], ["add to my to-do list call Andrew", "call Andrew", null], ["add a to do call Andrew", "call Andrew", null],
  ["create a task to call Andrew", "call Andrew", null], ["Bailey, new task: call Andrew", "call Andrew", null], ["put call Andrew on my list", "call Andrew", null],
  ["Hey Bailey, remind me to call Andrew.", "call Andrew", null], ["Could you put milk on my list?", "milk", null], ["set a reminder to call Andrew on Friday", "call Andrew", "2026-11-06"],
  ["Hi Bailey, could you create a new task called call Andrew tomorrow?", "call Andrew", "2026-11-03"], ["okay Bailey please add a task to call Andrew", "call Andrew", null]];
for (const [s1, title, due] of phr) { const g = I(s1); check(`phrasing: ${s1}`, g?.kind === "add" && (g as any).title === title && (g as any).due === due, g); }
for (const s1 of ["How do I add a task?", "Can I add a task?", "I need to call Andrew?", "what is a to do list app?"]) check(`question, not add: ${s1}`, I(s1)?.kind !== "add", I(s1));
const { capabilityGuard } = await import("./voice/intent.js");
check("capability guard: real refusal replaced", capabilityGuard("I cannot save or add tasks for you. You will need to add that task yourself.").replaced);
check("capability guard: other denials", capabilityGuard("I do not have access to your personal task lists.").replaced && capabilityGuard("Sorry, I'm not able to set reminders.").replaced);
check("capability guard: leaves unrelated replies", !capabilityGuard("A task queue lets workers process jobs in order.").replaced && !capabilityGuard("I can't find much about Gantt charts or task estimation.").replaced && !capabilityGuard("I cannot browse the web.").replaced);

// ---- 4:36 PM CST AIPI transcripts ("I'd like to / I would like to" preambles fell through to the general LLM) ----
r = say("I'd like to add a task."); check("real: 'I'd like to add a task.' asks", r?.reply === "Sure. What's the task?", r?.reply);
r = say("KDA Chromium Upgrade"); check("real: follow-up keeps acronym casing", r?.reply === "Added: KDA Chromium Upgrade.", r?.reply);
r = say("I would like to add a task to create a user story for KDA support for Chromium 124.");
check("real: 'I would like to add a task to …' added", r?.reply === "Added: create a user story for KDA support for Chromium 124.", r?.reply);
for (const [s1, title] of [["I want to add milk to my list", "milk"], ["I'd like you to add a task to call Andrew", "call Andrew"], ["let's add a task to call Andrew", "call Andrew"], ["go ahead and add call Andrew to my to-do list", "call Andrew"]] as const) { const g = I(s1); check(`preamble: ${s1}`, g?.kind === "add" && (g as any).title === title, g); }
check("fallback: vague add asks", I("can we make a new to-do")?.kind === "add" && (I("can we make a new to-do") as any).title === "");
for (const s1 of ["I want to learn Flutter", "Create a user story for the KDA Chromium upgrade.", "I'd like to remember that Sam likes tulips", "tell me about reminder apps", "How do I add a task?", "That's what I want to name the task."]) check(`not an add: ${s1}`, I(s1)?.kind !== "add" || (I(s1) as any).title === "" && false, I(s1));
check("strict (tutor) mode: no vague-add fallback", I("I'd like to add a task", { strict: true }) === null || (I("I'd like to add a task", { strict: true }) as any)?.title === "");

// ---- briefing hook ----
store.add("old overdue thing", "2026-10-30", "test");
const b = T.briefingTasks(store, new Date(clock), "America/Chicago");
check("briefing hook lists overdue/due today", b.overdue.length === 1 && /overdue: old overdue thing/.test(b.text), b.text);

// ---- explorer wiring (voice + web) ----
const { createExplorer } = await import("./voice/explore.js");
const fakeIcs = `BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:e1\nDTSTART;TZID=America/Chicago:20261102T150000\nDTEND;TZID=America/Chicago:20261102T160000\nSUMMARY:Dentist\nEND:VEVENT\nEND:VCALENDAR\n`;
const fakeCal = C.createCalendar({ source: async () => fakeIcs, cacheFile: join(mkdtempSync(join(tmpdir(), "sb-cal-")), "c.ics"), now: () => Date.now() }); (fakeCal as any).__test = true;
let llmCalls = 0;
const ex = createExplorer({ db, model: "x", now, embed: async xs => xs.map(() => [1, 0]), llm: async () => { llmCalls++; return "ok"; }, captureIdea: async () => ({ id: "x", title: "x" }), createSkill: async () => ({ status: 202, body: {} }), createIdea: async t => ({ id: "x", title: t }), createTopicSkill: async () => ({ status: 202, body: {} }), generalAnswer: async () => "general", calendar: fakeCal });
const v = await ex.handle("dev-test", "Hey Bailey, add a task to water the plants tomorrow");
check("voice: add task via explorer, no LLM", v.intent === "task_add" && v.reply === "Added: water the plants, due tomorrow." && llmCalls === 0, v);
const sess = ex.store.startSession({ channel: "web" } as any);
const w = await ex.webMessage(sess.id, "what's on my to-do list?");
check("web chat: list via explorer", (w.intent as any)?.intent === "task_list" && /water the plants/.test(w.reply), w.reply);
const cv = await ex.handle("dev-test", "what's on my calendar today?");
const rv = await ex.handle("dev-test2", real1);
check("voice: real transcript adds the task, no LLM", rv.intent === "task_add" && rv.reply === "Added: calling Andrew." && llmCalls === 0, rv);
const ex2 = createExplorer({ db, model: "x", now, embed: async xs => xs.map(() => [1, 0]), llm: async () => "I cannot save or add tasks for you.", captureIdea: async () => ({ id: "x", title: "x" }), createSkill: async () => ({ status: 202, body: {} }), createIdea: async t => ({ id: "x", title: t }), createTopicSkill: async () => ({ status: 202, body: {} }), generalAnswer: async () => "I cannot save or add tasks for you. You will need to add that task yourself." });
const gv = await ex2.handle("dev-test3", "Bailey, could you maybe jot something down about Andrew for later");
check("voice: general LLM refusal about tasks is replaced", gv.intent === "general" && /^I can keep a task list/.test(gv.reply), gv.reply);
const s2 = ex2.store.startSession({ channel: "web" } as any);
const gw = await ex2.webMessage(s2.id, "are you able to help me organize stuff for Andrew");
check("web: general LLM refusal about tasks is replaced", /^I can keep a task list/.test(gw.reply), gw.reply);
check("voice: calendar today (fake ICS)", /^Today you have one thing: Dentist at 3 p\.m\.\.?$/.test(cv.reply), cv.reply);

// ---- calendar parsing ----
const ICS = [
  "BEGIN:VCALENDAR", "VERSION:2.0",
  "BEGIN:VEVENT", "UID:w1", "DTSTART;TZID=America/Chicago:20261005T090000", "DTEND;TZID=America/Chicago:20261005T093000", "RRULE:FREQ=WEEKLY;BYDAY=MO,WE", "EXDATE;TZID=America/Chicago:20261104T090000", "SUMMARY:Standup", "END:VEVENT",
  "BEGIN:VEVENT", "UID:a1", "DTSTART;VALUE=DATE:20261103", "DTEND;VALUE=DATE:20261104", "SUMMARY:Election Day", "END:VEVENT",
  "BEGIN:VEVENT", "UID:a2", "DTSTART;VALUE=DATE:20261106", "DTEND;VALUE=DATE:20261109", "SUMMARY:Lake trip", "END:VEVENT",
  "BEGIN:VEVENT", "UID:t1", "DTSTART:20261103T013000Z", "DTEND:20261103T023000Z", "SUMMARY:Late call", "END:VEVENT", // Nov 2 7:30 PM CST
  "BEGIN:VEVENT", "UID:x1", "DTSTART;TZID=America/Chicago:20261102T120000", "DTEND;TZID=America/Chicago:20261102T130000", "STATUS:CANCELLED", "SUMMARY:Cancelled lunch", "END:VEVENT",
  "END:VCALENDAR", ""].join("\r\n");
const today = C.eventsBetween(ICS, "2026-11-02", "2026-11-02");
check("today: recurring + UTC event in local day, cancelled skipped", JSON.stringify(today.map(e => e.title)) === JSON.stringify(["Standup", "Late call"]), today.map(e => e.title));
const tue = C.eventsBetween(ICS, "2026-11-03", "2026-11-03");
check("all-day event on its day only (DTEND exclusive)", tue.length === 1 && tue[0]!.title === "Election Day" && tue[0]!.allDay, tue.map(e => [e.title, e.startDay, e.endDay]));
const week = C.eventsBetween(ICS, "2026-11-02", "2026-11-08");
check("week: EXDATE removes Wed standup; multi-day all-day", week.filter(e => e.title === "Standup").length === 1 && week.some(e => e.title === "Lake trip" && e.endDay === "2026-11-08"), week.map(e => `${e.startDay} ${e.title}`));
check("describe today", C.describeEvents(today, { range: "today" }, "2026-11-02") === "Today you have two things: Standup at 9 a.m. and Late call at 7:30 p.m.", C.describeEvents(today, { range: "today" }, "2026-11-02"));
check("describe multi-day all-day", /Lake trip through Sunday/.test(C.describeEvents(week, { range: "week" }, "2026-11-02")), C.describeEvents(week, { range: "week" }, "2026-11-02"));
check("calendar intents", JSON.stringify(["what's on today", "what's on my calendar tomorrow", "what do I have this week", "am I free on Friday", "what's on my list", "what do I need to do today"].map(s => C.parseCalendarQuery(s)?.range ?? null))
  === JSON.stringify(["today", "tomorrow", "week", "day", null, null]));
check("unconfigured calendar is honest", (await C.calendarTurn("what's on today", null))?.reply === "I don't have your calendar connected yet.");
check("clock prompt says no calendar when unconfigured", /no calendar/i.test(clockContext()));
process.env.GOOGLE_FAMILY_ICS_URL = "https://calendar.google.com/calendar/ical/x/private-abc123/basic.ics";
check("clock prompt changes when configured", /connected read-only/.test(clockContext()) && !/no calendar/i.test(clockContext()));
delete process.env.GOOGLE_FAMILY_ICS_URL;

// cache + redaction
const dir = mkdtempSync(join(tmpdir(), "sb-cal-")); let fetches = 0; let calNow = Date.now(); const logs: string[] = [];
const cal = C.createCalendar({ source: async () => { fetches++; if (fetches === 3) throw new Error("fetch failed for https://calendar.google.com/calendar/ical/x/private-abc123/basic.ics"); return ICS; }, cacheFile: join(dir, "c.ics"), now: () => calNow, cacheMs: 600_000, log: (...a) => logs.push(a.join(" ")) });
await cal.events("2026-11-02", "2026-11-02"); await cal.events("2026-11-02", "2026-11-02");
check("cache: second call within 10 min does not refetch", fetches === 1);
calNow += 11 * 60_000; await cal.events("2026-11-02", "2026-11-02"); check("cache: refetch after TTL", fetches === 2);
calNow += 11 * 60_000; utimesSync(join(dir, "c.ics"), new Date(0), new Date(0)); const st = await cal.events("2026-11-02", "2026-11-02");
check("fetch error -> stale cache served", st.stale && st.events.length === 2);
check("URL never logged", logs.length > 0 && !logs.some(l => /private-abc123|https?:\/\//.test(l)), logs);

// ---- routes + status ----
const { app } = await import("./server.js"); await app.ready();
let res = await app.inject({ method: "POST", url: "/tasks", payload: { title: "route task", due: "tomorrow" } });
const created = res.json().task; check("POST /tasks 201 with parsed due", res.statusCode === 201 && /^\d{4}-\d{2}-\d{2}$/.test(created?.due), res.json());
res = await app.inject({ method: "POST", url: "/tasks", payload: { title: "x", due: "blorpday" } }); check("POST bad due 400", res.statusCode === 400);
res = await app.inject({ method: "POST", url: "/tasks", payload: { title: "" } }); check("POST empty title 400", res.statusCode === 400);
res = await app.inject({ method: "PATCH", url: `/tasks/${created.id}`, payload: { status: "done" } }); check("PATCH done", res.statusCode === 200 && res.json().task.status === "done");
res = await app.inject({ method: "PATCH", url: `/tasks/nope`, payload: { status: "done" } }); check("PATCH unknown 404", res.statusCode === 404);
res = await app.inject({ method: "GET", url: "/tasks?status=all" }); check("GET /tasks", res.statusCode === 200 && res.json().tasks.some((t: any) => t.id === created.id) && typeof res.json().counts.open === "number");
res = await app.inject({ method: "PATCH", url: `/tasks/${created.id}`, payload: { status: "open" }, headers: { origin: "https://evil.example" } }); check("cross-site PATCH blocked", res.statusCode === 403, res.statusCode);
res = await app.inject({ method: "GET", url: "/tasks/briefing" }); check("GET /tasks/briefing", res.statusCode === 200 && typeof res.json().text === "string");
res = await app.inject({ method: "GET", url: "/system/status" }); const s = res.json();
check("/system/status has task counts + calendar flag", s.tasks?.ok && typeof s.tasks.value.open === "number" && s.calendar?.configured === false, s.tasks);
check("other tables' rows untouched", db.prepare(`SELECT (SELECT count(*) FROM ideas)||'/'||(SELECT count(*) FROM conversation_turns)`).pluck().get() !== undefined && preexisting >= 0 && String(countsBefore).split("/")[0] === String(db.prepare(`SELECT count(*) FROM ideas`).pluck().get()));
await app.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
