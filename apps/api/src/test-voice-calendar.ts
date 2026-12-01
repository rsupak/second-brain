// Calendar follow-ups in voice (Dec 1 fix). Replays Richard's 10:53-10:55 session script against a fake ICS feed with
// a model stub that guesses wrong the way the live model did, and checks every answer comes from the calendar.
// Also: follow-up router, model-claim filter, promise filter, fresh re-fetch, and the model warm-up.
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-voice-calendar.ts
import { realpathSync, existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB; const liveDb = resolve("./data/brain.sqlite");
if (!dbPath || !existsSync(dbPath) || (existsSync(liveDb) && realpathSync(dbPath) === realpathSync(liveDb))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL; process.env.VOICE_WARM_ON_OPEN = "0";
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };

// ---------- router ----------
const F = await import("./voice/calendar-follow.js");
const cal0 = ["What's on my plate for tomorrow"];
const R = (t: string, prior: string[]) => F.calendarRoute(t, prior);
check("route: bare 'Thursday' after a calendar question", JSON.stringify(R("Thursday", cal0)) === JSON.stringify({ queries: ["what's on thursday"], recheck: false, reason: "bare" }), R("Thursday", cal0));
check("route: 'Friday' after 'Thursday' (chain)", R("Friday.", [...cal0, "Thursday"])?.queries[0] === "what's on friday");
check("route: 'And Thursday' / 'on Friday?' / 'what about the weekend'", R("And Thursday", cal0)?.queries[0] === "what's on thursday" && R("on Friday?", cal0)?.queries[0] === "what's on friday" && R("what about the weekend", cal0)?.queries[0] === "what's on the weekend");
const corr = R("I thought that was Wednesday", [...cal0, "Thursday", "Friday", "And Thursday"]);
check("route: 'I thought that was Wednesday' re-checks Wednesday and the day just asked (Thursday)", JSON.stringify(corr?.queries) === JSON.stringify(["what's on wednesday", "what's on thursday"]) && corr?.recheck === true, corr);
check("route: 'are you sure' re-runs the last calendar query", JSON.stringify(R("Are you sure?", [...cal0, "Friday"])) === JSON.stringify({ queries: ["what's on friday"], recheck: true, reason: "recheck" }));
check("route: 'double-checking' / 'that's wrong' / 'check again' re-check", ["I thought you were supposed to be double-checking", "That's wrong", "check again"].every(t => R(t, [...cal0, "Thursday"])?.recheck === true && R(t, [...cal0, "Thursday"])?.queries[0] === "what's on thursday"));
check("route: 'are you sure ... Friday' with calendar words is a fresh re-check of that text", R("Are you sure I don't have anything on the calendar Friday", cal0)?.recheck === true);
check("route: a plain calendar question is left to the normal path", R("What's on my calendar Friday?", cal0) === null);
check("route: bare day after a non-calendar thread is not calendar", R("Thursday", ["I'm building a smoker"]) === null && R("Are you sure?", ["Should I use hickory?"]) === null);
check("route: calendar thread broken by an unrelated turn", R("Friday", [...cal0, "How long do ribs take?"]) === null);
check("route: fresh session: 'what about tomorrow' is calendar, bare 'tomorrow' is not", R("What about tomorrow", [])?.queries[0] === "what's on tomorrow" && R("Tomorrow", []) === null);
check("route: other sentences with a day are left alone", R("Let's do the smoker Thursday", cal0) === null && R("Remind me Friday", cal0) === null);
check("claims: model asserting a day's contents is caught", JSON.stringify(F.calendarClaimDays("Thursday is clear, nothing scheduled yet.")) === '["what\'s on thursday"]'
  && F.calendarClaimDays("Friday you've got a meeting with the marketing team at 10 a.m.")[0] === "what's on friday" && F.calendarClaimDays("Tomorrow's pretty open, what's on your mind?")[0] === "what's on tomorrow");
check("claims: questions and day mentions without a claim pass", F.calendarClaimDays("Want me to check Friday?").length === 0 && F.calendarClaimDays("Bring a dish to the party on Friday, people love that.").length === 0);

// ---------- honesty: promises ----------
const I = await import("./voice/intent.js");
const hg = (t: string) => I.honestyGuard(t, false, "HINT").text;
check("promise: 'My bad, I'll double-check that for you.' is dropped", hg("My bad, I'll double-check that for you.") === I.PROMISE_FALLBACK, hg("My bad, I'll double-check that for you."));
check("promise: 'I'm on it. Just give me a sec' dropped; real content kept, no save hint", hg("Thursday has two things. I'm on it. Just give me a sec.") === "Thursday has two things.", hg("Thursday has two things. I'm on it. Just give me a sec."));
check("promise: 'let me look', 'hang on', 'I'm checking now' dropped", [hg("Let me look into that."), hg("Hang on."), hg("I'm checking now.")].every(x => x === I.PROMISE_FALLBACK));
check("promise: offers (questions) and 'let me know' kept", hg("Want me to look into it?") === "Want me to look into it?" && hg("Let me know if it changes.") === "Let me know if it changes.");
check("honesty: save claims still get the hint", /HINT/.test(hg("I've saved that idea for you.")));
const P = await import("./persona.js");
check("prompt: bans promising later checks and stating calendar contents", /never promise to check/.test(P.PERSONA_SYSTEM) && /can't see his calendar/.test(P.PERSONA_SYSTEM));

// ---------- warm-up ----------
const A = await import("./ai.js");
const lockFree = { tryAcquire: () => true, release: () => true }, lockBusy = { tryAcquire: () => false, release: () => true };
const reqs: Array<{ url: string; body?: any }> = [];
const fakeFetch = (loaded: boolean) => (async (url: any, init?: any) => { reqs.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
  return new Response(String(url).endsWith("/api/ps") ? JSON.stringify({ models: loaded ? [{ name: "gemma4:e4b-it-qat" }] : [] }) : "{}", { status: 200 }); }) as typeof fetch;
check("warm: busy lock -> skipped, no Ollama call", (await A.warmModel("gemma4:e4b-it-qat", { lock: lockBusy, fetchFn: fakeFetch(false) })) === "busy" && reqs.length === 0);
check("warm: already loaded -> no load", (await A.warmModel("gemma4:e4b-it-qat", { lock: lockFree, fetchFn: fakeFetch(true) })) === "already" && reqs.length === 1);
reqs.length = 0; const w = await A.warmModel("gemma4:e4b-it-qat", { lock: lockFree, fetchFn: fakeFetch(false), keepAlive: "30m", numCtx: 4096 });
const load = reqs.find(x => x.url.endsWith("/api/generate"));
check("warm: not loaded -> load-only request with keep_alive 30m and the voice num_ctx (no prompt)", w === "loaded" && load?.body.keep_alive === "30m" && load?.body.options.num_ctx === 4096 && !("prompt" in load.body) && load.body.model === "gemma4:e4b-it-qat", load?.body);

// ---------- replay of the 10:53-10:55 session (route level, real ICS parsing) ----------
const { createCalendar } = await import("./calendar.js");
const clock0 = Date.parse("2026-12-01T16:53:00Z"); let clock = clock0; // Tue Dec 1, 10:53 CST
const ev = (uid: string, start: string, end: string, title: string) => `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART:${start}\r\nDTEND:${end}\r\nSUMMARY:${title}\r\nEND:VEVENT\r\n`;
const base = [ev("w1", "20261202T140000Z", "20261202T150000Z", "Endocrinologist appointment"), ev("w2", "20261202T220000Z", "20261203T030000Z", "Work shift"),
  ev("t1", "20261203T180000Z", "20261203T190000Z", "Birthday lunch"), ev("t2", "20261203T220000Z", "20261203T230000Z", "Drop off the gift"),
  ev("f1", "20261204T210000Z", "20261205T020000Z", "Late shift"), ev("f2", "20261204T220000Z", "20261205T010000Z", "Truck yard with the guys")];
let feed = base; let fetches = 0;
const ics = () => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${feed.join("")}END:VCALENDAR\r\n`;
const cacheFile = `/tmp/test-voice-calendar-${process.pid}.ics`;
const cal = Object.assign(createCalendar({ source: async () => { fetches++; return ics(); }, now: () => clock, cacheFile, cacheMs: 3600e3, log: () => {} }), { __test: true });
const calls: string[] = [];
// The model stub guesses the way the live model did; every one of these must be caught.
const llm = async (m: Array<{ role: string; content: string }>) => { const u = m.filter(x => x.role === "user").at(-1)?.content ?? ""; calls.push(u);
  if (/^thursday|and thursday/i.test(u)) return "Thursday is clear, nothing scheduled yet.";
  if (/^friday/i.test(u)) return "Friday you've got a meeting with the marketing team at 10 a.m.";
  if (/dentist/i.test(u)) return "You have a dentist appointment Friday at 10.";
  if (/party/i.test(u)) return "Bring a dish to the party on Friday, people love that.";
  return "My bad, I'll double-check that for you."; };
const { resetVoiceTurn } = await import("./voice-turn-routes.js");
resetVoiceTurn({ llm: llm as any, generalAnswer: async (q: string) => llm([{ role: "user", content: q }]), embed: async (xs: string[]) => xs.map(() => [1, 0, 0]), calendar: cal, now: () => clock,
  deviceIdForRequest: (req: any) => String(req.headers["x-test-device"] ?? "phone:test-vcal"), createIdea: async (t: string) => ({ id: "x", title: t }) } as any);
const { app } = await import("./server.js"); await app.ready();
let sid: string | undefined;
const DEV = `phone:test-vcal-${process.pid}`; // own device per run: a reused DB copy never continues an older run's session
const say = async (text: string, device = DEV) => { clock += 15_000;
  const r = await app.inject({ method: "POST", url: "/voice/turn", headers: { "content-type": "application/json", "x-test-device": device }, payload: sid && device === DEV ? { text, sessionId: sid } : { text } });
  const j = r.json() as any; if (device === DEV) sid = j.sessionId; return String(j.reply ?? j.error); };
const script: Array<[string, RegExp, RegExp | null]> = [
  ["What about tomorrow", /^Tomorrow you have two things: Endocrinologist appointment at 8 a\.m\. and Work shift at 4 p\.m\.$/, null],
  ["What's on my plate for tomorrow", /^Tomorrow you have two things: Endocrinologist appointment/, null],
  ["Thursday", /^Thursday you have two things: Birthday lunch at 12 p\.m\. and Drop off the gift at 4 p\.m\.$/, /clear/],
  ["Friday", /^Friday you have two things: Late shift at 3 p\.m\. and Truck yard with the guys at 4 p\.m\.$/, /marketing/],
  ["Are you sure I don't have anything on the calendar Friday", /^I rechecked\. Friday you have three things: .*Bonfire at 6 p\.m\./, null], // feed changed: fresh fetch shows it
  ["And Thursday", /^Thursday you have two things: Birthday lunch/, /clear/],
  ["I thought that was Wednesday", /^I rechecked\. Tomorrow you have two things: Endocrinologist appointment.*Thursday you have two things: Birthday lunch/, /mixing/],
  ["I thought you were supposed to be double-checking", /^I rechecked\. Tomorrow you have two things: Endocrinologist appointment/, /double-check that|give me/],
];
const table: string[] = [];
for (const [i, [u, want, bad]] of script.entries()) {
  if (i === 4) feed = [...base, ev("f3", "20261205T000000Z", "20261205T020000Z", "Bonfire")]; // added to the feed after the first fetch
  const fetchesBefore = fetches; const modelBefore = calls.length;
  const reply = await say(u); table.push(`${u} -> ${reply}`);
  check(`replay ${i + 1}: "${u}" answered from the calendar, no model call`, want.test(reply) && !(bad && bad.test(reply)) && calls.length === modelBefore, reply);
  if (i === 4) check("replay 5: re-check re-fetched the ICS feed (cache skipped)", fetches === fetchesBefore + 1, { fetchesBefore, fetches });
  if (i === 2) check("replay 3: a plain follow-up uses the cached feed (no refetch)", fetches === fetchesBefore, { fetches });
}
check("replay: whole session stayed in one voice session", typeof sid === "string");
// model claims in a non-calendar turn
let r2 = await say("Did I book the dentist?", DEV + "-2");
check("claim filter: model's 'You have a dentist appointment Friday at 10' replaced by the real Friday", /^Friday you have three things: Late shift/.test(r2) && !/dentist/i.test(r2), r2);
r2 = await say("What should I bring to the party?", DEV + "-3");
check("claim filter: ordinary answers mentioning a day are untouched", r2 === "Bring a dish to the party on Friday, people love that.", r2);
r2 = await say("Can you look into my car insurance?", DEV + "-4");
check("promise filter in the voice route: 'I'll double-check that' never reaches the phone", !/double-check|give me a sec/i.test(r2) && /ask me again/i.test(r2), r2);

console.log("\nreplay transcript:\n  " + table.join("\n  "));
rmSync(cacheFile, { force: true }); await app.close();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
