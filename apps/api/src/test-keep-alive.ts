// keep_alive on Ollama requests for the voice/chat model (VOICE_KEEP_ALIVE, default 30m); other callers unchanged.
// fetch is stubbed: no real Ollama call. Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-keep-alive.ts
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB; const liveDb = resolve("./data/brain.sqlite");
if (!dbPath || !existsSync(dbPath) || (existsSync(liveDb) && realpathSync(dbPath) === realpathSync(liveDb))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL; delete process.env.VOICE_KEEP_ALIVE;
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : JSON.stringify(d)); };
const bodies: any[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1:11434/api/chat")) { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ message: { content: "Sure thing." }, done_reason: "stop" }), { status: 200 }); }
  if (u.startsWith("http://127.0.0.1:11434/api/embed")) { const b = JSON.parse(init.body); const n = Array.isArray(b.input) ? b.input.length : 1; return new Response(JSON.stringify({ embeddings: Array.from({ length: n }, () => [1, 0, 0]) }), { status: 200 }); }
  return realFetch(url, init);
}) as typeof fetch;
const ai = await import("./ai.js");
check("default keep-alive is 30m", ai.voiceKeepAlive() === "30m");
process.env.VOICE_KEEP_ALIVE = "-1"; check("VOICE_KEEP_ALIVE=-1 (forever) is honored", ai.voiceKeepAlive() === "-1");
process.env.VOICE_KEEP_ALIVE = "default"; check("VOICE_KEEP_ALIVE=default leaves Ollama's default", ai.voiceKeepAlive() === undefined);
delete process.env.VOICE_KEEP_ALIVE;
await ai.generateResponse([{ role: "user", content: "hi" }], { keepAlive: "30m", numPredict: 5 });
check("generateResponse sends keep_alive when asked", bodies.at(-1)?.keep_alive === "30m", bodies.at(-1)?.keep_alive);
await ai.generateResponse([{ role: "user", content: "hi" }], { keepAlive: "-1", numPredict: 5 });
check("numeric keep_alive is sent as a number", bodies.at(-1)?.keep_alive === -1, bodies.at(-1)?.keep_alive);
await ai.generateResponse([{ role: "user", content: "hi" }], { numPredict: 5 });
check("other callers (workers) send no keep_alive: unchanged", !("keep_alive" in bodies.at(-1)), Object.keys(bodies.at(-1)));

const { resetVoiceTurn } = await import("./voice-turn-routes.js");
resetVoiceTurn({ calendar: null, deviceIdForRequest: () => "phone:test-ka", createIdea: async t => ({ id: "x", title: t }) });
const { app } = await import("./server.js"); await app.ready();
bodies.length = 0;
const r = await app.inject({ method: "POST", url: "/voice/turn", headers: { "content-type": "application/json" }, payload: { text: "Tell me something interesting about owls." } });
check("/voice/turn model calls carry keep_alive 30m for the voice model", r.statusCode === 200 && bodies.length > 0 && bodies.every(b => b.keep_alive === "30m"), { code: r.statusCode, n: bodies.length, ka: bodies.map(b => b.keep_alive), models: bodies.map(b => b.model) });
await app.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
