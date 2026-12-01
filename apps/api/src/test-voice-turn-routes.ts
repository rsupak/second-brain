// POST /voice/turn: device auth, validation, session reuse, stubbed LLM. Never writes the live DB.
// Usage: sqlite3 data/brain.sqlite ".backup /tmp/brain-ptt.sqlite" && BRAIN_DB=/tmp/brain-ptt.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-voice-turn-routes.ts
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
  let extra = "";
  if (d !== undefined) extra = typeof d === "string" ? d : JSON.stringify(d);
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, extra);
};

const llmCalls: Array<{ roles: string[]; firstSystem?: string; user?: string }> = [];
const generalCalls: string[] = [];

const stubLlm = async (messages: Array<{ role: string; content: string }>) => {
  llmCalls.push({
    roles: messages.map(m => m.role),
    firstSystem: messages.find(m => m.role === "system")?.content,
    user: messages.filter(m => m.role === "user").at(-1)?.content,
  });
  return "I can help with that, sir. What would you like me to do?";
};
const stubGeneral = async (q: string) => {
  generalCalls.push(q);
  return "You have a clear afternoon, sir. Shall I go over the details?";
};
const stubEmbed = async (xs: string[]) => xs.map(() => [1, 0, 0]);

const { resetVoiceTurn, JARVIS_SPOKEN_SYSTEM, VOICE_TURN_MAX_CHARS } = await import("./voice-turn-routes.js");
resetVoiceTurn({
  llm: stubLlm,
  generalAnswer: stubGeneral,
  embed: stubEmbed,
  calendar: null,
  createIdea: async (title) => ({ id: "test-idea", title }),
});

const { app } = await import("./server.js");
await app.ready();

const Database = (await import("better-sqlite3")).default;
const { createDeviceTokenStore } = await import("./device-auth.js");
const { createConversationStore } = await import("./conversations.js");
const db = new Database(dbPath);
db.pragma("busy_timeout = 5000");
const tokens = createDeviceTokenStore(db);
const issued = tokens.issue("ptt-test");
const other = tokens.issue("ptt-other");
const auth = { authorization: `Bearer ${issued.token}` };
const otherAuth = { authorization: `Bearer ${other.token}` };
const remote = "100.64.1.2";
const store = createConversationStore(db);

const post = (payload: Record<string, unknown>, headers: Record<string, string> = {}, ip = remote) =>
  app.inject({ method: "POST", url: "/voice/turn", remoteAddress: ip, headers: { "content-type": "application/json", ...headers }, payload });

check("JARVIS prompt asks before acting, uses Richard (never sir), and never claims an action",
  /Address him as Richard, never as "sir"/.test(JARVIS_SPOKEN_SYSTEM)
  && /Ask before acting/.test(JARVIS_SPOKEN_SYSTEM)
  && /Never claim you have performed an action/.test(JARVIS_SPOKEN_SYSTEM)
  && /one to three short spoken sentences/.test(JARVIS_SPOKEN_SYSTEM));

const noAuth = await post({ text: "Hello Bailey" });
check("POST /voice/turn from a tailnet IP without a token is 401", noAuth.statusCode === 401, noAuth.statusCode);
check("401 body does not contain the raw token", !noAuth.body.includes(issued.token) && !noAuth.body.includes(other.token));

const badBody = await post({ text: "" }, auth);
check("empty text is 400", badBody.statusCode === 400, badBody.statusCode);

const missing = await post({ nope: true }, auth);
check("missing text is 400", missing.statusCode === 400, missing.statusCode);

const tooLong = await post({ text: "x".repeat(VOICE_TURN_MAX_CHARS + 1) }, auth);
check("text over the spoken limit is 400", tooLong.statusCode === 400, tooLong.statusCode);

const xss = await app.inject({
  method: "POST", url: "/voice/turn", remoteAddress: remote,
  headers: { ...auth, origin: "http://evil.example", "content-type": "application/json" },
  payload: { text: "Hello" },
});
check("cross-site Origin is 403", xss.statusCode === 403, xss.statusCode);

const first = await post({ text: "Hello Bailey, how are you?" }, auth);
const firstBody = first.json();
check("first turn is 200 with sessionId and reply", first.statusCode === 200 && typeof firstBody.sessionId === "string" && firstBody.sessionId.length > 8 && typeof firstBody.reply === "string" && firstBody.reply.length > 0, { status: first.statusCode, reply: firstBody.reply });
check("general question used the stubbed generalAnswer", generalCalls[0] === "Hello Bailey, how are you?", generalCalls[0]);
const sess = store.getSession(firstBody.sessionId);
check("session is channel voice and belongs to this device", !!sess && sess.channel === "voice" && !!sess.device_id && sess.device_id.startsWith("phone:"), sess ? { channel: sess.channel, hasDevice: !!sess.device_id } : "missing");
const turns1 = store.turns(firstBody.sessionId);
check("first turn stored user and assistant voice turns", turns1.length === 2 && turns1[0]?.role === "user" && turns1[0]?.channel === "voice" && turns1[1]?.role === "assistant" && turns1[1]?.channel === "voice" && turns1[0]?.text === "Hello Bailey, how are you?" && turns1[1]?.text === firstBody.reply);
check("phone reply uses Richard, never sir (persona polish)", /\bRichard\b/.test(firstBody.reply) && !/\bsir\b/i.test(firstBody.reply), firstBody.reply);

const second = await post({ sessionId: firstBody.sessionId, text: "Thanks, that's all." }, auth);
const secondBody = second.json();
check("second turn reuses the same session", second.statusCode === 200 && secondBody.sessionId === firstBody.sessionId, secondBody.sessionId);
check("second turn appended more voice turns", store.turns(firstBody.sessionId).length === 4, store.turns(firstBody.sessionId).length);
const weather = await post({ sessionId: firstBody.sessionId, text: "How's the weather?" }, auth);
check("weather is declined plainly, not guessed", weather.statusCode === 200 && weather.json().reply === "I can't check the weather from here yet, Richard. A weather source isn't connected." && weather.json().sessionId === firstBody.sessionId, weather.json());
check("fast reply is stored in the same session", store.turns(firstBody.sessionId).length === 6 && store.turns(firstBody.sessionId)[5]?.text === weather.json().reply, store.turns(firstBody.sessionId).length);

const unknown = await post({ sessionId: "no-such-session", text: "Hello" }, auth);
check("unknown sessionId is 404", unknown.statusCode === 404 && unknown.json().error === "Voice session not found", unknown.statusCode);

const web = store.startSession({ channel: "web", deviceId: sess?.device_id ?? null });
const webPost = await post({ sessionId: web.id, text: "Hello" }, auth);
check("a web session id is 404", webPost.statusCode === 404, webPost.statusCode);

const stolen = await post({ sessionId: firstBody.sessionId, text: "Hello from another device" }, otherAuth);
check("another device cannot use this session", stolen.statusCode === 404, stolen.statusCode);

store.endSession(firstBody.sessionId, "user");
const afterEnd = await post({ sessionId: firstBody.sessionId, text: "Hello again" }, auth);
const afterBody = afterEnd.json();
check("ended session starts a new voice session", afterEnd.statusCode === 200 && typeof afterBody.sessionId === "string" && afterBody.sessionId !== firstBody.sessionId, afterBody.sessionId);
const newSess = store.getSession(afterBody.sessionId);
check("new session is open and voice", !!newSess && newSess.channel === "voice" && !newSess.ended_at);

resetVoiceTurn({
  llm: async () => { throw new Error("stub LLM down"); },
  generalAnswer: async () => { throw new Error("stub general down"); },
  embed: stubEmbed,
  calendar: null,
  createIdea: async (title) => ({ id: "test-idea", title }),
  deviceIdForRequest: () => "phone:fail-case",
});
const down = await post({ text: "Hello Bailey" }, auth);
check("LLM failure is 503", down.statusCode === 503 && down.json().error === "AI response unavailable", down.statusCode);

const loopback = await app.inject({
  method: "POST", url: "/voice/turn", remoteAddress: "127.0.0.1",
  headers: { "content-type": "application/json" },
  payload: { text: "Hello from loopback" },
});
// runtime still throws, but loopback is allowed past device auth (503 from stub is fine; 401 would be wrong)
check("loopback without a token is not 401", loopback.statusCode !== 401, loopback.statusCode);

resetVoiceTurn({
  llm: stubLlm,
  generalAnswer: stubGeneral,
  embed: stubEmbed,
  calendar: null,
  createIdea: async (title) => ({ id: "test-idea", title }),
});
const bodies = [noAuth.body, badBody.body, first.body, second.body, unknown.body, stolen.body, down.body].join("\n");
check("no response body contains a raw device token", !bodies.includes(issued.token) && !bodies.includes(other.token));
check("chat sessions route is still registered", app.hasRoute({ method: "POST", url: "/chat/sessions" }) && app.hasRoute({ method: "POST", url: "/chat/sessions/:id/messages" }));

await app.close();
db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
