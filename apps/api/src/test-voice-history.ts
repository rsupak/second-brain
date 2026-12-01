// Voice conversation memory: history limits, one session per device for every answer path, no turns appended to
// ended or idle sessions, calendar "what about tomorrow" follow-ups, and history reaching the model (general + idea).
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-voice-history.ts
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB; const liveDb = resolve("./data/brain.sqlite");
if (!dbPath || !existsSync(dbPath) || (existsSync(liveDb) && realpathSync(dbPath) === realpathSync(liveDb))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL;
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };

const E = await import("./voice/explore.js");
const T = (role: string, text: string, i: number) => ({ id: String(i), session_id: "s", role, text, channel: "voice", created_at: i }) as any;
{
  const turns = Array.from({ length: 12 }, (_, i) => T(i % 2 ? "assistant" : "user", `turn ${i}`, i));
  const h = E.voiceHistory(turns);
  check("history: at most 8 turns, newest kept, oldest first", h.length === 8 && h[0]!.content === "turn 4" && h[7]!.content === "turn 11", h.map(x => x.content));
  const h2 = E.voiceHistory([T("user", "a", 1), T("note", "secret note", 2), T("assistant", "b", 3)]);
  check("history: notes dropped", h2.length === 2 && !h2.some(x => /note/.test(x.content)), h2);
  const long = E.voiceHistory([T("user", "x".repeat(2000), 1)]);
  check("history: a long turn is cut to about 600 chars", long[0]!.content.length <= 601 && long[0]!.content.endsWith("…"), long[0]!.content.length);
  const big = E.voiceHistory(Array.from({ length: 8 }, (_, i) => T(i % 2 ? "assistant" : "user", "y".repeat(590), i)));
  const total = big.reduce((n, t) => n + t.content.length, 0);
  check("history: total capped at about 3000 chars by dropping the oldest", total <= 3000 && big.length < 8, { total, n: big.length });
  check("history: never starts with an assistant turn", big[0]?.role === "user" && E.voiceHistory([T("assistant", "hi", 1), T("user", "q", 2)])[0]!.role === "user");
  check("calendar follow-up: 'what about tomorrow' after a calendar question", E.calendarFollowUp("What about tomorrow?", "What's on my plate today?") === "what's on tomorrow");
  check("calendar follow-up: 'and how about friday'", E.calendarFollowUp("and how about Friday", "what's on my calendar today") === "what's on friday");
  check("calendar follow-up: not after a non-calendar question", E.calendarFollowUp("What about tomorrow?", "I'm building a smoker") === null);
  check("calendar follow-up: not for other sentences", E.calendarFollowUp("What about the smoker?", "What's on today?") === null);
}

let clock = Date.now();
const calls: Array<Array<{ role: string; content: string }>> = [];
const llm = async (m: Array<{ role: string; content: string }>) => { calls.push(m); const u = m.filter(x => x.role === "user").at(-1)?.content ?? ""; return /wood/i.test(u) ? "Hickory or oak work great." : "Sounds like a fun build."; };
const cal = { __test: true, events: async (from: string) => ({ stale: false, events: [{ title: "Jules work shift", start: new Date(clock), end: new Date(clock + 3600e3), allDay: false, startDay: from, endDay: from, location: null }] }) };
const { resetVoiceTurn } = await import("./voice-turn-routes.js");
resetVoiceTurn({ llm: llm as any, embed: async xs => xs.map(() => [1, 0, 0]), calendar: cal, now: () => clock,
  deviceIdForRequest: (req: any) => String(req.headers["x-test-device"] ?? "phone:test-hist"), createIdea: async t => ({ id: "x", title: t }) });
const { app } = await import("./server.js"); await app.ready();
const Database = (await import("better-sqlite3")).default; const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const { createConversationStore } = await import("./conversations.js"); const store = createConversationStore(db, () => clock);
const say = async (text: string, sessionId?: string, device?: string) => {
  const r = await app.inject({ method: "POST", url: "/voice/turn", headers: { "content-type": "application/json", ...(device ? { "x-test-device": device } : {}) }, payload: sessionId ? { text, sessionId } : { text } });
  return { code: r.statusCode, ...(r.json() as any) };
};
const nTurns = (sid: string) => store.turns(sid).length;
const openFor = (dev: string) => (db.prepare(`SELECT count(*) FROM conversation_sessions WHERE device_id = ? AND channel='voice' AND ended_at IS NULL`).pluck().get(dev) as number);

let r = await say("I'm thinking about building a smoker for the backyard.");
const sid1 = r.sessionId;
check("first general turn: model sees system + this question only", r.code === 200 && calls.at(-1)!.map(x => x.role).join(",") === "system,user", calls.at(-1)!.map(x => x.role));
r = await say("What wood should I use?", sid1);
const m2 = calls.at(-1)!;
check("follow-up: the model gets the earlier turns as chat history before the question",
  r.sessionId === sid1 && m2.map(x => x.role).join(",") === "system,user,assistant,user" && /smoker/.test(m2[1]!.content) && m2[3]!.content === "What wood should I use?", m2.map(x => `${x.role}:${x.content.slice(0, 30)}`));
r = await say("What can you do?");
check("persona fast reply without a sessionId (app restarted) joins the device's open session", r.sessionId === sid1 && openFor("phone:test-hist") === 1, r.sessionId);
r = await say("What came in from my bots?");
check("bot command without a sessionId joins the same session (no fork)", r.sessionId === sid1 && openFor("phone:test-hist") === 1, r.sessionId);
r = await say("How long would that take to build?");
const m3 = calls.at(-1)!;
check("model history includes the fast-reply and bot turns, newest 8 only", r.sessionId === sid1 && m3.length === 10 && m3.some(x => /came in from my bots/.test(x.content)), m3.length);

r = await say("What's on my plate today?", sid1);
check("calendar: today", /Jules work shift/.test(r.reply), r.reply);
const before = calls.length;
r = await say("What about tomorrow?", sid1);
check("calendar follow-up 'what about tomorrow' is answered from the calendar, no model call", /^Tomorrow/.test(r.reply) && calls.length === before, r.reply);

// ended session: the phone still holds its id
store.endSession(sid1, "user");
const t1 = nTurns(sid1);
r = await say("Hello again.", sid1);
check("phone sends an ended session: answered in a new session, nothing appended to the ended one", r.code === 200 && r.sessionId !== sid1 && nTurns(sid1) === t1, { new: r.sessionId !== sid1, t1, now: nTurns(sid1) });
const sid2 = r.sessionId;
r = await say("What can you do?", sid1);
check("fast reply with an ended session id goes to the open session, not the ended one", r.sessionId === sid2 && nTurns(sid1) === t1, r.sessionId);
// idle session
clock += 11 * 60 * 1000;
const t2 = nTurns(sid2);
r = await say("What came in from my bots?", sid2);
check("after 10+ idle minutes: a fresh session, the idle one untouched", r.sessionId !== sid2 && nTurns(sid2) === t2, r.sessionId);
const sid3 = r.sessionId;
r = await say("Anything else?");
check("model turn after the idle reset continues the fresh session", r.sessionId === sid3, r.sessionId);
// another device's session is still refused
r = await say("hi", sid3, "phone:someone-else");
check("another device's session id: 404 as before", r.code === 404, r.code);

// idea path: this session's turns go in as messages, not duplicated in the context
const idea = db.prepare(`SELECT id FROM ideas WHERE depth = 0 ORDER BY created_at DESC LIMIT 1`).pluck().get() as string;
store.setIdea(sid3, idea);
calls.length = 0;
r = await say("Why would that matter for it?", sid3);
const g = calls.find(m => m[0]?.role === "system" && /exploring one of Richard's ideas/.test(m[0].content));
check("idea question: session turns passed as chat history before the question", !!g && g.length >= 4 && g.at(-1)!.content === "Why would that matter for it?" && g.slice(1, -1).some(x => /Anything else\?/.test(x.content)), g?.map(x => x.role));
check("idea question: the same turns are not repeated in the context block", !!g && !/RECENT CONVERSATION:[\s\S]*Anything else\?/.test(g[0]!.content));

await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
