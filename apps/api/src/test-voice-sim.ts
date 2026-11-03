// Simulated xiaozhi device: OTA call, hello handshake, streams Piper speech as 60 ms Opus frames,
// checks stt / llm / tts messages and that returned Opus decodes to audible PCM.
// Self-hosted: boots its OWN API (127.0.0.1:3433) + voice-server on 127.0.0.1:8100 (admin 8101, whisper 8278) against a temp COPY of the
// brain DB, so it never writes to ./data/brain.sqlite and never talks to the live service or the AIPI.
// Env: BRAIN_DB (optional, an existing copy; default = fresh backup of the live DB in a temp dir), VOICE_TOKEN (.env),
// VOICE_SIM_DEVICE (an allowlisted MAC). VOICE_SIM_URL is refused (pointing at a live instance would write real data).
import "dotenv/config";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, mkdtempSync, existsSync, realpathSync, rmSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { encodeOpusFrames, createOpusDecoder, rms, FRAME_MS } from "./voice/engines.js";
import { isFarewell } from "./voice/farewell.js";

if (process.env.VOICE_SIM_URL) { console.error("Refusing: VOICE_SIM_URL is not supported; the sim boots its own test instance on a DB copy."); process.exit(2); }
const LIVE_DB = resolvePath("./data/brain.sqlite");
if (process.env.BRAIN_DB && (!existsSync(process.env.BRAIN_DB) || realpathSync(process.env.BRAIN_DB) === realpathSync(LIVE_DB))) { console.error("Refusing: BRAIN_DB must be a copy, not ./data/brain.sqlite"); process.exit(2); }
const SIM_DIR = mkdtempSync(join(tmpdir(), "voice-sim-db-"));
const SIM_DB = process.env.BRAIN_DB ?? join(SIM_DIR, "brain.sqlite");
if (!process.env.BRAIN_DB) execFileSync("sqlite3", [LIVE_DB, `.backup '${SIM_DB}'`]);
if (!existsSync(SIM_DB) || realpathSync(SIM_DB) === realpathSync(LIVE_DB)) { console.error("Refusing: BRAIN_DB must be a copy, not ./data/brain.sqlite"); process.exit(2); }
const SIM_PORT = 8100, SIM_ADMIN = 8101, SIM_API = 3433;
const SIM_ENV = { ...process.env, BRAIN_DB: SIM_DB, VOICE_PORT: String(SIM_PORT), VOICE_ADMIN_PORT: String(SIM_ADMIN), VOICE_HOST: "127.0.0.1",
  WHISPER_PORT: "8278", VOICE_API_URL: `http://127.0.0.1:${SIM_API}`, PORT: String(SIM_API), VOICE_LOCK_FILE: join(SIM_DIR, "voice.pid"), VOICE_STATUS_FILE: join(SIM_DIR, "voice-status.json") };
process.env.VOICE_SIM_ADMIN_PORT = String(SIM_ADMIN);
const BASE = `http://127.0.0.1:${SIM_PORT}`;
let serverOut = "";
let server: ReturnType<typeof spawn> | undefined, api: ReturnType<typeof spawn> | undefined;
async function bootServer() {
  for (const port of [SIM_PORT, SIM_API]) if (await fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false)) throw new Error(`port ${port} already in use`);
  // Test API on the DB copy: the voice brain POSTs /ideas here, never to the live API on 3333.
  api = spawn("node_modules/.bin/tsx", ["apps/api/src/server.ts"], { env: SIM_ENV, stdio: ["ignore", "ignore", "ignore"] });
  for (let i = 0; i < 60 && !(await fetch(`http://127.0.0.1:${SIM_API}/health`).then(r => r.ok, () => false)); i++) await new Promise(r => setTimeout(r, 1000));
  if (!(await fetch(`http://127.0.0.1:${SIM_API}/health`).then(r => r.ok, () => false))) throw new Error("test API did not start");
  server = spawn("node_modules/.bin/tsx", ["apps/api/src/voice/voice-server.ts"], { env: SIM_ENV, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; server.stdout!.on("data", d => { out += d; serverOut += d; }); server.stderr!.on("data", d => { out += d; serverOut += d; });
  for (let i = 0; i < 120; i++) {
    if (/listening on/.test(out)) { console.log(`test instance up on ${BASE} (DB copy ${SIM_DB})`); return; }
    if (server.exitCode !== null) break; await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error("test voice-server did not start: " + out.split("\n").filter(l => !/token/i.test(l)).slice(-5).join(" | "));
}
async function stopServer() {
  for (const c of [server, api]) if (c && c.exitCode === null) { c.kill("SIGTERM"); await new Promise(r => { c.once("exit", r); setTimeout(r, 10_000); }); }
  if (!process.env.BRAIN_DB) rmSync(SIM_DIR, { recursive: true, force: true });
}
const TOKEN = process.env.VOICE_TOKEN ?? "";
const DEVICE = process.env.VOICE_SIM_DEVICE ?? "d0:cf:13:05:43:f8";
const TOOLS = join(homedir(), "Projects/voice-tools");
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, extra = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? "  " + extra : ""}`); };

function speechPcm(text: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "voice-sim-"));
  execFileSync(join(TOOLS, ".venv/bin/piper"), ["-m", join(TOOLS, "voices/en_US-lessac-medium.onnx"), "-f", join(dir, "a.wav"), "--", text], { stdio: "ignore" });
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(dir, "a.wav"), "-ar", "16000", "-ac", "1", "-f", "s16le", join(dir, "a.pcm")]);
  return readFileSync(join(dir, "a.pcm"));
}

function connect(headers: Record<string, string>): Promise<{ ws?: WebSocket; status?: number }> {
  return new Promise(resolve => {
    const ws = new WebSocket(BASE.replace(/^http/, "ws") + "/xiaozhi/v1/", { headers });
    ws.on("open", () => resolve({ ws }));
    ws.on("unexpected-response", (_r, res) => resolve({ status: res.statusCode }));
    ws.on("error", () => resolve({ status: -1 }));
  });
}

async function utterance(ws: WebSocket, text: string | Buffer, timeoutMs = 240_000) {
  const pcm = typeof text === "string" ? speechPcm(text) : text;
  // 0.5 s lead-in silence: a person reacting after a reply; keeps speech outside the 400 ms echo guard window.
  const frames = encodeOpusFrames(Buffer.concat([Buffer.alloc(16000 * 2 * 0.5), pcm, Buffer.alloc(16000 * 2 * 0.3)]));
  const msgs: any[] = []; const audio: Buffer[] = [];
  const dec = createOpusDecoder();
  let firstAudioAt = 0, sttAt = 0, llmAt = 0;
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    ws.on("message", function onMsg(data, bin) {
      if (bin) { if (!firstAudioAt) firstAudioAt = Date.now(); audio.push(dec.decode(data as Buffer)); return; }
      const m = JSON.parse(data.toString()); msgs.push(m);
      if (m.type === "stt") sttAt = Date.now();
      if (m.type === "llm") llmAt = Date.now();
      if (m.type === "tts" && m.state === "stop") { clearTimeout(timer); ws.off("message", onMsg); resolve(); }
    });
  });
  ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
  const t0 = Date.now();
  for (const f of frames) { ws.send(f); await new Promise(r => setTimeout(r, FRAME_MS)); } // real-time, as if spoken
  const stopAt = Date.now();
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));
  await done;
  const end = Date.now(); dec.delete();
  const out = Buffer.concat(audio);
  return { msgs, out, speechMs: stopAt - t0, sttMs: sttAt - stopAt, brainMs: llmAt - sttAt, firstAudioMs: firstAudioAt - stopAt, totalMs: end - stopAt };
}

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
function wordAcc(ref: string, hyp: string) { const h = new Set(words(hyp)); const r = words(ref); return r.filter(w => h.has(w)).length / r.length; }

async function main() {
  await bootServer();
  // Negative auth checks
  const badOta = await fetch(BASE + "/xiaozhi/ota/", { method: "POST", headers: { "Device-Id": "00:11:22:33:44:55", "content-type": "application/json" }, body: "{}" });
  check("OTA rejects unknown device", badOta.status === 403, `status=${badOta.status}`);
  const badTok = await connect({ Authorization: "Bearer wrong-token-xxxxxxxxxx", "Protocol-Version": "1", "Device-Id": DEVICE, "Client-Id": "sim" });
  check("WS rejects bad token", badTok.status === 401, `status=${badTok.status}`);
  const badDev = await connect({ Authorization: `Bearer ${TOKEN}`, "Protocol-Version": "1", "Device-Id": "00:11:22:33:44:55", "Client-Id": "sim" });
  check("WS rejects unknown device", badDev.status === 403, `status=${badDev.status}`);

  // OTA like firmware boot
  const ota = await fetch(BASE + "/xiaozhi/ota/", { method: "POST", headers: { "Device-Id": DEVICE, "Client-Id": "sim-uuid", "Activation-Version": "1", "content-type": "application/json" },
    body: JSON.stringify({ application: { version: "1.6.0" } }) });
  const otaJson: any = await ota.json();
  check("OTA 200 with websocket url+token+version", ota.status === 200 && otaJson.websocket?.url?.startsWith("ws://") && otaJson.websocket?.token === TOKEN && otaJson.websocket?.version === 1, otaJson.websocket?.url);
  check("OTA firmware echoes version (no update)", otaJson.firmware?.version === "1.6.0" && otaJson.firmware?.url === "");
  check("OTA server_time present", typeof otaJson.server_time?.timestamp === "number");

  // Hello handshake using the token handed out by OTA (firmware adds "Bearer ")
  const { ws } = await connect({ Authorization: `Bearer ${otaJson.websocket.token}`, "Protocol-Version": "1", "Device-Id": DEVICE, "Client-Id": "sim-uuid" });
  check("WS connects with valid token+device", !!ws);
  if (!ws) throw new Error("no ws");
  const hello: any = await new Promise(r => { ws.once("message", d => r(JSON.parse(d.toString()))); ws.send(JSON.stringify({ type: "hello", version: 1, features: { mcp: true }, transport: "websocket", audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 } })); });
  check("server hello transport=websocket + session_id", hello.type === "hello" && hello.transport === "websocket" && !!hello.session_id);
  check("server hello audio_params opus/16000/1/60", hello.audio_params?.format === "opus" && hello.audio_params?.sample_rate === 16000 && hello.audio_params?.channels === 1 && hello.audio_params?.frame_duration === 60);

  for (const [label, text, isIdea] of [
    ["idea", "Bailey, capture a new idea: a solar powered soil moisture sensor that sends weekly reports to my phone.", true],
    ["question", "What is the boiling point of water in Fahrenheit?", false]
  ] as const) {
    const r = await utterance(ws, text);
    const stt = r.msgs.find(m => m.type === "stt"); const llm = r.msgs.find(m => m.type === "llm");
    const states = r.msgs.filter(m => m.type === "tts").map(m => m.state);
    const sentences = r.msgs.filter(m => m.type === "tts" && m.state === "sentence_start").map(m => m.text);
    const acc = stt ? wordAcc(text, stt.text) : 0;
    check(`[${label}] stt received, word accuracy >= 0.9`, !!stt && acc >= 0.9, `acc=${acc.toFixed(2)} "${stt?.text}"`);
    check(`[${label}] llm emotion message`, !!llm?.emotion, llm?.emotion);
    check(`[${label}] tts start -> sentence_start -> stop order`, states[0] === "start" && states.includes("sentence_start") && states.at(-1) === "stop", states.join(","));
    check(`[${label}] all messages carry session_id`, r.msgs.every(m => m.session_id === hello.session_id));
    const level = rms(r.out);
    check(`[${label}] Opus reply decodes to audible PCM`, r.out.length > 16000 * 2 * 0.5 && level > 300, `${(r.out.length / 32000).toFixed(2)}s rms=${level.toFixed(0)}`);
    if (isIdea) check(`[idea] reply confirms saved idea`, sentences.join(" ").includes("saved your idea"), sentences.join(" | "));
    else {
      check(`[question] reply mentions 212`, sentences.join(" ").includes("212"), sentences.join(" | "));
      const said = sentences.join(" ");
      check(`[question] reply capped (<=3 sentences, <=300 chars, no reasoning)`, sentences.length <= 3 && said.length <= 300 && !/the user|i need to|<\/?think>/i.test(said), `${sentences.length} sentences, ${said.length} chars`);
    }
    console.log(`LATENCY [${label}] speech=${r.speechMs}ms stt=${r.sttMs}ms brain=${r.brainMs}ms first_audio=${r.firstAudioMs}ms total(after stop -> tts stop)=${r.totalMs}ms`);
  }

  // ---------- idea exploration (only against a test service on a DB copy: VOICE_SIM_EXPLORE_DB) ----------
  const exploreDb = process.env.VOICE_SIM_EXPLORE_DB;
  if (exploreDb) {
    const { resolve } = await import("node:path");
    if (resolve(exploreDb) === resolve("data/brain.sqlite")) throw new Error("VOICE_SIM_EXPLORE_DB must be a copy");
    const transcript: string[] = [];
    const turn = async (label: string, text: string) => {
      const r = await utterance(ws, text);
      const stt = r.msgs.find(m => m.type === "stt")?.text ?? "";
      const said = r.msgs.filter(m => m.type === "tts" && m.state === "sentence_start").map(m => m.text).join(" ");
      transcript.push(`Richard (stt): ${stt}`, `Bailey: ${said}`);
      console.log(`LATENCY [explore:${label}] stt=${r.sttMs}ms brain=${r.brainMs}ms first_audio=${r.firstAudioMs}ms total=${r.totalMs}ms`);
      return { ...r, stt, said };
    };
    // Web chat on the idea first (test API, same DB copy): the voice recap must include it.
    const API = process.env.VOICE_API_URL ?? "http://127.0.0.1:3433";
    const jpost = async (path: string, body: unknown) => { const r = await fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
    const { default: Db0 } = await import("better-sqlite3"); const db0 = new Db0(exploreDb, { readonly: true });
    const habitId = db0.prepare(`SELECT id FROM ideas WHERE title LIKE 'Habit tracker%'`).pluck().get() as string; db0.close();
    const ws1 = await jpost("/chat/sessions", { ideaId: habitId });
    const wm = await jpost(`/chat/sessions/${ws1.body.session.id}/messages`, { text: "Could the habit tracker send a weekly email digest of my streaks?" });
    transcript.push(`[web] Richard: Could the habit tracker send a weekly email digest of my streaks?`, `[web] Bailey: ${wm.body.messages?.find((m: any) => m.role === "assistant")?.text?.replace(/\s+/g, " ")}`);
    const wc = await jpost(`/chat/sessions/${ws1.body.session.id}/close`, {});
    check("[web] chat on the idea answered and closed", wm.status === 200 && wc.body.closed === true, `${wm.status} ${JSON.stringify(wc.body)}`);
    { const { default: Db1 } = await import("better-sqlite3"); const d1 = new Db1(exploreDb, { readonly: true }); const t0 = Date.now(); let sm: string | undefined;
      while (Date.now() - t0 < 90_000) { sm = d1.prepare(`SELECT summary FROM idea_conversation_summaries WHERE idea_id = ?`).pluck().get(habitId) as string | undefined; if (sm) break; await new Promise(r => setTimeout(r, 1000)); }
      d1.close(); check("[web] summary written after web close", !!sm, sm); transcript.push(`[web summary] ${sm}`); }
    const open = await turn("open", "Let's talk about the habit tracker.");
    check("[explore] open -> confirm title aloud", open.said === "Habit tracker with small next actions?", open.said);
    const yes = await turn("confirm", "Yes, that's it.");
    check("[explore] confirm -> recap", /^Okay, Habit tracker with small next actions\./.test(yes.said) && yes.said.length <= 300, yes.said);
    check("[explore] voice recap includes the web chat (email digest)", /e-?mail|digest/i.test(yes.said), yes.said);
    const q = await turn("question", "How should the app handle missed days?");
    check("[explore] grounded question answered within caps", q.said.length > 0 && q.said.length <= 300 && !/\[F\d/.test(q.said) && !/the user (is|wants|asked)|i need to|<\/?think>/i.test(q.said), q.said);
    const note = await turn("note", "Add a note: try a streak freeze after two missed days.");
    check("[explore] note acknowledged", note.said === "Noted.", note.said);
    const mk = await turn("make_idea", "Make this an idea.");
    check("[explore] 'make this an idea' reads the title back and asks", /^The idea is: .+\. Save it\?$/.test(mk.said), mk.said);
    const mky = await turn("make_idea_yes", "Yes.");
    check("[explore] yes -> saved via POST /ideas", /^Saved\./.test(mky.said), mky.said);
    const close = await turn("close", "Close.");
    check("[explore] close acknowledged", /closing Habit tracker/.test(close.said), close.said);
    const Database = (await import("better-sqlite3")).default; const db = new Database(exploreDb, { readonly: true });
    let summary: string | undefined; const t0 = Date.now();
    while (Date.now() - t0 < 120_000) { summary = db.prepare(`SELECT s.summary FROM idea_conversation_summaries s JOIN ideas i ON i.id = s.idea_id WHERE i.title LIKE 'Habit tracker%'`).pluck().get() as string | undefined; if (summary) break; await new Promise(r => setTimeout(r, 2000)); }
    const sess = db.prepare(`SELECT * FROM conversation_sessions WHERE device_id = ? ORDER BY started_at DESC LIMIT 1`).get(DEVICE) as any;
    const turns = sess ? db.prepare(`SELECT role, text, channel FROM conversation_turns WHERE session_id = ? ORDER BY created_at, rowid`).all(sess.id) as any[] : [];
    check("[explore] session persisted: closed by user, user/assistant/note turns on voice channel", sess?.end_reason === "user" && turns.some(t => t.role === "note" && /streak freeze/i.test(t.text)) && turns.every(t => t.channel === "voice") && turns.filter(t => t.role === "user").length >= 1, `${sess?.end_reason} ${turns.map(t => t.role).join(",")}`);
    check("[explore] summary written after close", !!summary, `${Date.now() - t0}ms: ${summary}`);
    const links = sess ? db.prepare(`SELECT kind FROM conversation_links WHERE session_id = ?`).pluck().all(sess.id) as string[] : [];
    check("[explore] voice session linked to the created idea", links.includes("created_idea"), links.join(","));
    db.close();
    // Topic skill (queued only, no worker on the copy) can be opened by voice by its name.
    const tsk = await jpost("/skills/topic", { topic: "Zettelkasten note linking", seed: "The Zettelkasten method links small atomic notes into a network of ideas." });
    check("[topic] POST /skills/topic queued", tsk.status === 202, JSON.stringify(tsk.body));
    const to = await turn("open_topic", "Let's talk about Zettelkasten note linking.");
    check("[topic] voice opens the topic skill by name", to.said === "Zettelkasten note linking?", to.said);
    const toy = await turn("open_topic_yes", "Yes.");
    check("[topic] confirm -> recap for the topic", /^Okay, Zettelkasten note linking\./.test(toy.said), toy.said);
    await turn("close_topic", "Close.");
    console.log("TRANSCRIPT\n  " + transcript.join("\n  ") + `\n  [summary] ${summary}`);
  }

  // ---------- tasks by voice: the exact failing AIPI transcripts (voice.log Nov 2, 3:28 PM and 4:36 PM CST) ----------
  {
    const Database = (await import("better-sqlite3")).default;
    const tdb = new Database(SIM_DB, { readonly: true });
    const rows = () => tdb.prepare(`SELECT title, due_date, source, status FROM tasks WHERE source = 'voice' AND status = 'open' ORDER BY created_at, rowid`).all() as any[];
    const before = (() => { try { return rows().length; } catch { return 0; } })();
    const tturn = async (text: string) => { const r = await utterance(ws, text); return { stt: r.msgs.find(m => m.type === "stt")?.text ?? "", said: r.msgs.filter(m => m.type === "tts" && m.state === "sentence_start").map(m => m.text).join(" ") }; };
    const t1 = await tturn("I'd like to add a task.");
    check("[tasks] 'I'd like to add a task.' asks for the task", t1.said === "Sure. What's the task?", JSON.stringify(t1));
    const t2 = await tturn("KDA Chromium Upgrade");
    check("[tasks] follow-up title is added", /^Added: .*chromium upgrade\.$/i.test(t2.said), JSON.stringify(t2));
    const t3 = await tturn("I would like to add a task to create a user story for KDA support for Chromium 124.");
    check("[tasks] 'I would like to add a task to …' added", /^Added: create a user story for .*chromium 124\.$/i.test(t3.said), JSON.stringify(t3));
    const t4 = await tturn("Hey Bailey, can you add a task for calling Andrew?");
    check("[tasks] 'can you add a task for calling Andrew?' added", /^Added: calling Andrew\.$/i.test(t4.said), JSON.stringify(t4));
    const after = rows();
    check("[tasks] rows written to the tasks table (DB copy)", after.length - before === 3 && /chromium upgrade/i.test(after[after.length - 3]?.title) && /chromium 124/i.test(after[after.length - 2]?.title) && /andrew/i.test(after[after.length - 1]?.title), JSON.stringify(after.slice(before)));
    tdb.close();
  }

  // ---------- noise: must be ignored without speaking ----------
  const quiet = Buffer.alloc(16000 * 2 * 1.5); for (let i = 0; i < quiet.length / 2; i++) quiet.writeInt16LE(Math.round((Math.random() - 0.5) * 200), i * 2);
  for (const [label, input] of [["low-energy noise", quiet], ["whisper hallucination 'Thank you.'", "Thank you."]] as const) {
    const r = await utterance(ws, input, 30_000);
    const types = r.msgs.map(m => `${m.type}${m.state ? ":" + m.state : ""}`);
    check(`[noise] ${label} ignored: no stt/llm, no audio, tts stop -> idle`, !r.msgs.some(m => m.type === "stt" || m.type === "llm") && r.out.length === 0 && types.at(-1) === "tts:stop", `${types.join(",")} audio=${r.out.length}B stopAfter=${r.totalMs}ms`);
    // Firmware drops a bare "tts stop" unless it is Speaking, so the ignore path must send tts start first or the cube gets stuck.
    check(`[noise] ${label}: tts start precedes stop (firmware Speaking -> Listening/Idle)`, types.at(-2) === "tts:start", types.join(","));
  }
  {
    const r = await utterance(ws, "What time is it?", 60_000);
    check("[noise] next turn after ignored noise is answered", r.msgs.some(m => m.type === "stt") && r.out.length > 0, r.msgs.filter(m => m.type === "stt").map(m => m.text).join());
  }

  // ---------- echo guard: loud audio right after a spoken reply is dropped ----------
  {
    const r = await utterance(ws, "What time is it?", 60_000);
    check("[echo] spoken reply before the guard test", r.out.length > 0);
    const burst = Buffer.alloc(16000 * 2 * 0.3); for (let i = 0; i < burst.length / 2; i++) burst.writeInt16LE(i % 20 < 10 ? 30000 : -30000, i * 2);
    const mark = serverOut.length;
    const stopped = new Promise<void>(res => ws.on("message", function f(d, bin) { if (!bin && JSON.parse(d.toString()).type === "tts" && JSON.parse(d.toString()).state === "stop") { ws.off("message", f); res(); } }));
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" })); // within the window: echo-like burst, then silence
    for (const f of encodeOpusFrames(Buffer.concat([burst, Buffer.alloc(16000 * 2 * 0.6)]))) { ws.send(f); await new Promise(x => setTimeout(x, FRAME_MS)); }
    ws.send(JSON.stringify({ type: "listen", state: "stop" }));
    await Promise.race([stopped, new Promise(x => setTimeout(x, 20_000))]);
    await new Promise(x => setTimeout(x, 300));
    const m = /utterance stats mode=manual echo_dropped=(\d+) audio=(\d+)ms rms=(\d+) peak=(\d+)/.exec(serverOut.slice(mark));
    check("[echo] frames inside VOICE_ECHO_GUARD_MS dropped (burst never reaches STT)", !!m && Number(m[1]) >= 5 && Number(m[4]) < 20000, m ? m[0] : serverOut.slice(mark).split("\n").filter(l => !/token/i.test(l)).slice(-4).join(" | "));
    const r2 = await utterance(ws, "What day is it?", 60_000);
    check("[echo] next normal turn after the guard is heard", r2.msgs.some(x => x.type === "stt"), r2.msgs.filter(x => x.type === "stt").map(x => x.text).join());
  }

  // ---------- abort: frames stop immediately ----------
  {
    const pcm = speechPcm("Tell me a story about a dragon who learns to bake bread.");
    const frames = encodeOpusFrames(Buffer.concat([pcm, Buffer.alloc(16000 * 2 * 0.3)]));
    let abortAt = 0, framesBefore = 0, lateFrames = 0, stopAt = 0;
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("abort timeout")), 120_000);
      ws.on("message", function onMsg(data, bin) {
        if (bin) {
          if (!abortAt) { framesBefore++; if (framesBefore === 3) { abortAt = Date.now(); ws.send(JSON.stringify({ type: "abort", reason: "wake_word_detected" })); } }
          else if (Date.now() - abortAt > 150) lateFrames++;
          return;
        }
        const m = JSON.parse(data.toString());
        if (m.type === "tts" && m.state === "stop") { stopAt = Date.now(); clearTimeout(timer); ws.off("message", onMsg); resolve(); }
      });
    });
    ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
    for (const f of frames) { ws.send(f); await new Promise(r => setTimeout(r, FRAME_MS)); }
    ws.send(JSON.stringify({ type: "listen", state: "stop" }));
    await done;
    check("[abort] no audio frames >150 ms after abort, tts stop follows", abortAt > 0 && lateFrames === 0 && stopAt - abortAt < 2000, `late=${lateFrames} stop ${stopAt - abortAt}ms after abort`);
  }

  // ---------- TTS duration cap (admin announce of a very long text) ----------
  // Safety: the admin port must be named explicitly (VOICE_SIM_ADMIN_PORT). Defaulting to 8001 would hit the REAL
  // voice service when the sim targets a test instance, and queue speech for the real device.
  if (!process.env.VOICE_SIM_ADMIN_PORT) console.log("SKIP [tts cap] set VOICE_SIM_ADMIN_PORT to the admin port of the instance under test");
  else {
    const capMs = Number(process.env.VOICE_SIM_MAX_TTS_MS ?? 20000);
    const dec = createOpusDecoder(); const audio: Buffer[] = [];
    const done = new Promise<void>(resolve => ws.on("message", function onMsg(data, bin) {
      if (bin) { audio.push(dec.decode(data as Buffer)); return; }
      const m = JSON.parse(data.toString()); if (m.type === "tts" && m.state === "stop") { ws.off("message", onMsg); resolve(); }
    }));
    const longText = Array.from({ length: 12 }, (_, i) => `This is test sentence number ${i + 1}, which is here only to make the announcement much longer than the cap.`).join(" ").slice(0, 500);
    const res = await fetch(BASE.replace(/:\d+$/, ":" + process.env.VOICE_SIM_ADMIN_PORT).replace(/\/\/[^:/]+/, "//127.0.0.1") + "/admin/say",
      { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ text: longText }) });
    await done; dec.delete();
    const secs = Buffer.concat(audio).length / 32000;
    check(`[tts cap] long announce cut at <= ${capMs / 1000}s`, res.status === 200 && secs <= capMs / 1000 + 0.2 && secs > capMs / 1000 - 1.5, `status=${res.status} audio=${secs.toFixed(2)}s`);
  }
  ws.close();

  // ---------- farewell: "Bye Bailey" -> short goodbye, then the server closes the socket (firmware -> Idle / wake word) ----------
  {
    for (const t of ["Bye Bailey", "Bye, Bailey.", "Goodbye Bailey!", "bye baili", "That's all, Bailey.", "Good night, Bailey.", "Okay, bye Bailey, thanks.", "Bailey, goodbye.", "Thanks Bailey, bye."])
      check(`[farewell] detects ${JSON.stringify(t)}`, isFarewell(t));
    for (const t of ["Can you say bye to my friend Bailey later?", "Remind me to say goodbye to Bailey tomorrow", "Bye.", "What is the bye week in the NFL, Bailey?", "Bailey, what time is it?", "goodbye bailey and also add a task"])
      check(`[farewell] not a farewell: ${JSON.stringify(t)}`, !isFarewell(t));
    const hdr = { Authorization: `Bearer ${TOKEN}`, "Protocol-Version": "1", "Device-Id": DEVICE, "Client-Id": "sim-uuid" };
    const helloOf = (w: WebSocket) => new Promise<any>(r => { w.once("message", d => r(JSON.parse(d.toString()))); w.send(JSON.stringify({ type: "hello", version: 1, features: { mcp: true }, transport: "websocket", audio_params: { format: "opus", sample_rate: 16000, channels: 1, frame_duration: 60 } })); });
    const { ws: fw } = await connect(hdr);
    if (!fw) { check("[farewell] ws connects", false); } else {
      await helloOf(fw);
      const closed = new Promise<{ code: number; at: number }>(r => fw.once("close", code => r({ code, at: Date.now() })));
      const r = await utterance(fw, "Bye, Bailey.", 60_000);
      const stopAt = Date.now();
      const stt = r.msgs.find(m => m.type === "stt"); const sents = r.msgs.filter(m => m.type === "tts" && m.state === "sentence_start").map(m => m.text);
      check("[farewell] stt + short spoken farewell, no LLM answer", !!stt && sents.join(" ") === "Bye for now." && r.out.length > 16000 * 2 * 0.3, `${stt?.text} -> ${sents.join(" | ")} ${(r.out.length / 32000).toFixed(2)}s`);
      check("[farewell] tts start ... stop order", r.msgs.filter(m => m.type === "tts")[0]?.state === "start" && r.msgs.filter(m => m.type === "tts").at(-1)?.state === "stop");
      // Firmware (auto mode) answers tts stop with listen start; the server must not reopen listening before closing.
      if (fw.readyState === WebSocket.OPEN) fw.send(JSON.stringify({ type: "listen", state: "start", mode: "auto" }));
      const c = await Promise.race([closed, new Promise<{ code: number; at: number }>(x => setTimeout(() => x({ code: -1, at: 0 }), 5000))]);
      check("[farewell] server closes the socket (code 1000) shortly after tts stop", c.code === 1000 && c.at - stopAt < 2500, `code=${c.code} after=${c.at ? c.at - stopAt : "-"}ms`);
      check("[farewell] listen start after farewell ignored, nothing new sent", r.msgs.length > 0 && /listen start ignored \(closing after farewell\)/.test(serverOut));
      // Next wake ("Hi Bailey") = fresh connection + hello; a normal turn must work.
      const { ws: nw } = await connect(hdr);
      if (!nw) check("[farewell] reconnect after farewell", false); else {
        const h2 = await helloOf(nw);
        const r2 = await utterance(nw, "What time is it?", 60_000);
        check("[farewell] reconnect (next wake) gets hello + answered turn", h2.type === "hello" && r2.msgs.some(m => m.type === "stt") && r2.out.length > 0, r2.msgs.filter(m => m.type === "stt").map(m => m.text).join());
        nw.close();
      }
    }
  }

  // ---------- single instance: a second service must refuse to start ----------
  {
    const t0 = Date.now();
    const r = await new Promise<{ code: number | null; err: string }>(resolve => {
      const c = spawn("npx", ["tsx", "apps/api/src/voice/voice-server.ts"], { env: SIM_ENV, stdio: ["ignore", "pipe", "pipe"] });
      let err = ""; c.stderr.on("data", d => err += d); c.stdout.on("data", d => err += d);
      const kill = setTimeout(() => c.kill("SIGKILL"), 30_000);
      c.on("exit", code => { clearTimeout(kill); resolve({ code, err }); });
    });
    const health = await fetch(BASE + "/health").then(x => x.status, () => -1);
    check("[single instance] second instance exits with clear message, first still healthy", r.code === 3 && /already running/.test(r.err) && health === 200, `exit=${r.code} in ${Date.now() - t0}ms health=${health} msg="${r.err.trim().split("\n")[0]}"`);
  }
  await stopServer();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch(async e => { console.error(e); await stopServer().catch(() => {}); console.log(`\n${pass} passed, ${fail + 1} failed`); process.exit(1); });
