// POST /voice/turn/stream (early first sentence) and interrupted turns (barge-in) on both turn routes.
// Stubbed model; never writes the live DB.
// Usage: sqlite3 data/brain.sqlite ".backup /tmp/brain-stream.sqlite" && BRAIN_DB=/tmp/brain-stream.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-voice-stream.ts
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const dbPath = process.env.BRAIN_DB;
const liveDb = resolve("./data/brain.sqlite");
if (!dbPath || !existsSync(dbPath) || (existsSync(liveDb) && realpathSync(dbPath) === realpathSync(liveDb))) {
  console.error("Refusing: set BRAIN_DB to a copy");
  process.exit(2);
}
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") {
  console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1");
  process.exit(2);
}

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d));
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ---- pure helpers
const { firstSentenceTap, isResumePhrase, resumeFrom, heardPart, interruptNote } = await import("./voice-stream.js");
{
  const got: string[] = [];
  const tap = firstSentenceTap(s => got.push(s));
  for (const p of ["Sure", ", the meeting", " is at 3 p.m. today", ". It runs", " an hour."]) tap(p);
  check("tap emits the first sentence once the next one starts", got.length === 1 && got[0] === "Sure, the meeting is at 3 p.m. today.", got);
  const one: string[] = []; const t1 = firstSentenceTap(s => one.push(s)); t1("Just one sentence here.");
  check("tap emits nothing for a single-sentence reply", one.length === 0, one);
  const sp: string[] = []; const t4 = firstSentenceTap(s => sp.push(s)); t4("Yes, it does. ");
  check("tap emits when the sentence end is followed by a space", sp[0] === "Yes, it does.", sp);
  const pm: string[] = []; const t5 = firstSentenceTap(s => pm.push(s)); t5("See you at 6 p.m. "); t5("tomorrow then.");
  check("tap waits after 'p.m. ' until it knows the sentence ended", pm.length === 0, pm);
  const dec: string[] = []; const t2 = firstSentenceTap(s => dec.push(s)); t2("It costs 6."); t2("57 dollars"); t2(" total. Want more?");
  check("tap does not split on a decimal", dec[0] === "It costs 6.57 dollars total.", dec);
  const th: string[] = []; const t3 = firstSentenceTap(s => th.push(s)); t3("<think>hm. ok.</think> Real. Answer.");
  check("tap waits on a think block", th.length === 0, th);
}
for (const q of ["go on", "Ok, go on.", "continue", "keep going", "Sorry, go on", "carry on please", "you were saying?", "okay continue", "Bailey, go on", "what were you saying"])
  check(`resume phrase: ${q}`, isResumePhrase(q));
for (const q of ["go on to the next task", "continue the deep dive on solar", "what's on my calendar", "stop", "that will be all", "keep going with the habit tracker idea", "go ahead"])
  check(`not a resume phrase: ${q}`, !isResumePhrase(q));
const CUT = "Your first meeting is at nine. After that you have lunch with Andrew at noon. The afternoon is clear.";
check("resume from the sentence he was hearing", resumeFrom(CUT, 45) === "After that you have lunch with Andrew at noon. The afternoon is clear.", resumeFrom(CUT, 45));
check("resume from the start when cut in sentence one", resumeFrom(CUT, 5) === CUT);
check("resume after the last sentence is empty", resumeFrom(CUT, CUT.length) === "");
check("heard part ends at a word with a cut mark", heardPart(CUT, 40) === "Your first meeting is at nine. After …", heardPart(CUT, 40));
check("interrupt note quotes the heard part and says take the new thread",
  /heard only this much/.test(interruptNote({ reply: CUT, heardChars: 40 })) && /new thread/.test(interruptNote({ reply: CUT, heardChars: 40 })) && !interruptNote({ reply: CUT, heardChars: 40 }).includes("Andrew"));

// ---- routes
const llmSystems: string[] = [];
const generalNotes: Array<string | undefined> = [];
let streamGap = 400;
let streamReply = "The short answer is yes. Most heat pumps work well down to about minus fifteen.";
const stubLlm = async (messages: Array<{ role: string; content: string }>) => { llmSystems.push(messages[0]?.content ?? ""); return "Okay."; };
const { resetVoiceTurn, safeEarlySentence } = await import("./voice-turn-routes.js");
resetVoiceTurn({
  llm: stubLlm,
  generalAnswer: async (_q, _h, note) => { generalNotes.push(note); return streamReply; },
  generalAnswerStream: async (_q, _h, note, onDelta) => {
    generalNotes.push(note);
    const [a, ...b] = streamReply.split(/(?<=[.!?]) /);
    onDelta(a! + " "); await sleep(streamGap); onDelta(b.join(" ")); return streamReply;
  },
  embed: async xs => xs.map(() => [1, 0, 0]),
  calendar: null,
  createIdea: async title => ({ id: "test-idea", title }),
});
const { polishSpoken } = await import("./persona.js");
check("safe early: plain sentence", safeEarlySentence("The short answer is yes.", s => polishSpoken(s)));
check("not safe early: a calendar claim", !safeEarlySentence("You have nothing on Thursday.", s => polishSpoken(s)));
check("not safe early: a promise of later work", !safeEarlySentence("Give me a sec, I'll double-check.", s => polishSpoken(s)));
check("not safe early: says sir", !safeEarlySentence("Of course, sir.", s => polishSpoken(s)));
check("not safe early: markdown", !safeEarlySentence("**Yes** it does.", s => polishSpoken(s)));

const { app } = await import("./server.js");
await app.ready();
const Database = (await import("better-sqlite3")).default;
const { createDeviceTokenStore } = await import("./device-auth.js");
const { createConversationStore } = await import("./conversations.js");
const db = new Database(dbPath);
db.pragma("busy_timeout = 5000");
const tokens = createDeviceTokenStore(db);
const issued = tokens.issue("stream-test");
const auth = { authorization: `Bearer ${issued.token}` };
const store = createConversationStore(db);
const remote = "100.64.1.3";

const noAuth = await app.inject({ method: "POST", url: "/voice/turn/stream", remoteAddress: remote, headers: { "content-type": "application/json" }, payload: { text: "Hi" } });
check("stream route without a token from the tailnet is 401", noAuth.statusCode === 401, noAuth.statusCode);
const bad = await app.inject({ method: "POST", url: "/voice/turn/stream", remoteAddress: remote, headers: { "content-type": "application/json", ...auth }, payload: { text: "" } });
check("stream route empty text is 400 (before streaming)", bad.statusCode === 400, bad.statusCode);
const unknown = await app.inject({ method: "POST", url: "/voice/turn/stream", remoteAddress: remote, headers: { "content-type": "application/json", ...auth }, payload: { text: "Hi", sessionId: "nope" } });
check("stream route unknown session is 404", unknown.statusCode === 404, unknown.statusCode);

// Real HTTP so arrival times can be measured (loopback).
await app.listen({ host: "127.0.0.1", port: 0 });
const port = (app.server.address() as { port: number }).port;
async function streamTurn(payload: Record<string, unknown>) {
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/voice/turn/stream`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(payload) });
  const events: Array<{ at: number; e: any }> = [];
  const dec = new TextDecoder(); let buf = "";
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(c, { stream: true });
    let i: number; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) events.push({ at: Date.now() - t0, e: JSON.parse(line) }); }
  }
  return { status: res.status, type: res.headers.get("content-type") ?? "", events };
}

const beforeS1 = Date.now();
const s1 = await streamTurn({ text: "Do heat pumps work in the cold?" });
const early = s1.events.find(x => x.e.type === "early");
const done = s1.events.find(x => x.e.type === "done");
check("stream is NDJSON 200", s1.status === 200 && s1.type.startsWith("application/x-ndjson"), s1.type);
check("early first sentence arrives before the model finishes", !!early && !!done && early.e.text === "The short answer is yes." && done.at - early.at >= 300, s1.events.map(x => [x.at, x.e.type]));
check("done: early + rest is the stored reply", !!done && `${early?.e.text} ${done.e.rest}` === done.e.reply && done.e.reply === streamReply, done?.e);
const sid = done?.e.sessionId as string;
const stored = store.turns(sid);
check("stream turn stored once (user + assistant)", stored.length === 2 && stored[1]?.text === streamReply, stored.map(t => t.role));
{
  const { lastInteractiveAt, isVoiceActive } = await import("./voice-pause.js");
  const last = lastInteractiveAt(db);
  check("stream turn counts as voice activity (background jobs pause)", last !== null && last >= beforeS1 && isVoiceActive(db), { last, beforeS1 });
}

// Deterministic path: no early event, rest is the whole reply.
const s2 = await streamTurn({ sessionId: sid, text: "what can you do" });
check("fixed reply: no early event, rest = reply", !s2.events.some(x => x.e.type === "early") && s2.events.at(-1)?.e.type === "done" && s2.events.at(-1)?.e.rest === s2.events.at(-1)?.e.reply, s2.events.map(x => x.e.type));

// An unsafe first sentence is held back.
streamReply = "You have nothing on Thursday. Want me to check Friday?";
const s3 = await streamTurn({ sessionId: sid, text: "anything later this week?" });
check("calendar-claim first sentence is not sent early", !s3.events.some(x => x.e.type === "early"), s3.events.map(x => x.e));

// Single-sentence reply: no early event.
streamReply = "Yes, it does.";
const s4 = await streamTurn({ sessionId: sid, text: "does it?" });
const s4e = s4.events.find(x => x.e.type === "early")?.e; const s4d = s4.events.at(-1)?.e;
check("single-sentence reply sent early leaves an empty rest (nothing said twice)", s4e?.text === "Yes, it does." && s4d?.reply === "Yes, it does." && s4d?.rest === "", s4.events.map(x => x.e));

// Old JSON route still works and never streams.
streamReply = "The short answer is yes. Most heat pumps work well down to about minus fifteen.";
const j = await app.inject({ method: "POST", url: "/voice/turn", remoteAddress: remote, headers: { "content-type": "application/json", ...auth }, payload: { sessionId: sid, text: "tell me again" } });
check("JSON /voice/turn unchanged shape", j.statusCode === 200 && j.json().reply === streamReply && j.json().sessionId === sid && !("rest" in j.json()), j.json());

// ---- interrupted turns
const lastReply = streamReply;
generalNotes.length = 0;
streamReply = "Andrew's number isn't something I have. Want me to add a task to find it?";
const i1 = await streamTurn({ sessionId: sid, text: "actually, what's Andrew's number", interrupted: { reply: lastReply, heardChars: 30 } });
const i1done = i1.events.at(-1)?.e;
check("interrupted turn: model gets the interruption note with only the heard part", generalNotes.length === 1 && /cut off/.test(generalNotes[0] ?? "") && (generalNotes[0] ?? "").includes("The short answer is yes.") && !(generalNotes[0] ?? "").includes("minus fifteen"), generalNotes);
check("interrupted turn answers the new thread (not resumed)", i1done?.type === "done" && i1done.reply === streamReply && !i1done.resumed, i1done);

const i2 = await streamTurn({ sessionId: sid, text: "sorry, go on", interrupted: { reply: streamReply, heardChars: 20 } });
const i2done = i2.events.at(-1)?.e;
check("resume phrase after an interruption picks the cut reply back up from that sentence", i2done?.resumed === true && i2done.reply === streamReply, i2done);
const i3 = await streamTurn({ sessionId: sid, text: "go on", interrupted: { reply: streamReply, heardChars: 45 } });
check("resume mid-way starts at the next unheard sentence", i3.events.at(-1)?.e.reply === "Want me to add a task to find it?", i3.events.at(-1)?.e);
const i4 = await streamTurn({ sessionId: sid, text: "go on", interrupted: { reply: "Want me to add a task to find it?", heardChars: 999 } });
check("resume when nothing is left says so", i4.events.at(-1)?.e.reply === "That was everything I had on that.", i4.events.at(-1)?.e);
const turnsNow = store.turns(sid);
check("resume turns are stored in the same session", turnsNow.at(-1)?.text === "That was everything I had on that." && turnsNow.at(-2)?.text === "go on", turnsNow.slice(-2).map(t => t.text));

generalNotes.length = 0;
const n1 = await streamTurn({ sessionId: sid, text: "go on" });
check("'go on' without an interruption is a normal turn (no note, not resumed)", !n1.events.at(-1)?.e.resumed && generalNotes.length === 1 && generalNotes[0] === undefined, { e: n1.events.at(-1)?.e, generalNotes });

llmSystems.length = 0;
const jr = await app.inject({ method: "POST", url: "/voice/turn", remoteAddress: remote, headers: { "content-type": "application/json", ...auth },
  payload: { sessionId: sid, text: "keep going", interrupted: { reply: "One. Two is next. Three after.", heardChars: 5 } } });
check("JSON route also resumes after an interruption", jr.statusCode === 200 && jr.json().resumed === true, jr.json());
const badInt = await app.inject({ method: "POST", url: "/voice/turn", remoteAddress: remote, headers: { "content-type": "application/json", ...auth },
  payload: { sessionId: sid, text: "hi", interrupted: { reply: "x", heardChars: -1 } } });
check("invalid interrupted body is 400", badInt.statusCode === 400, badInt.statusCode);

await app.close();
db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
