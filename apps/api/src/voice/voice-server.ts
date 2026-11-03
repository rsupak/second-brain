// Local xiaozhi-esp32 compatible voice service (WebSocket protocol v1 + OTA config endpoint).
// Protocol ref: github.com/78/xiaozhi-esp32 @ aab98abd (docs/websocket.md,
// main/protocols/websocket_protocol.cc, main/ota.cc, main/application.cc).
import { isFarewell, FAREWELL_REPLY } from "./farewell.js";
import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { Whisper, Piper, createOpusDecoder, encodeOpusFrames, rms, FRAME_MS, SAMPLE_RATE } from "./engines.js";
import { captureIdea, answer, splitSentences, createSkill, postIdea, createTopicSkill, VOICE_MODEL } from "./brain.js";
import { createExplorer } from "./explore.js";
import Database from "better-sqlite3";
import { filterTranscript, audioGate } from "./filters.js";
import { openSync, writeSync, closeSync, readFileSync, unlinkSync, mkdirSync, writeFileSync, renameSync } from "node:fs";
import { basename } from "node:path";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export function lanIPv4(): string | undefined {
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (!/^en\d/.test(name)) continue;
    for (const a of addrs ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return undefined;
}

const TOKEN = process.env.VOICE_TOKEN ?? "";
const ALLOWED = new Set((process.env.VOICE_ALLOWED_DEVICES ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
const PORT = Number(process.env.VOICE_PORT ?? 8000);
const HOST = process.env.VOICE_HOST ?? lanIPv4() ?? "127.0.0.1";
const PUBLIC_WS = process.env.VOICE_PUBLIC_WS_URL ?? `ws://${HOST}:${PORT}/xiaozhi/v1/`;
const MAX_UTTERANCE_MS = 30_000;
// After the farewell, wait for the device to drain its ~300 ms frame lead before closing the socket.
const FAREWELL_CLOSE_MS = Number(process.env.VOICE_FAREWELL_CLOSE_MS ?? 700);
// Echo guard: drop mic audio for this long after a spoken reply ends (speaker tail/room echo re-triggering auto mode). 0 disables.
// Not applied after an aborted reply (barge-in keeps the interrupting speech) or after the silent ignore path (no audio played).
const ECHO_GUARD_MS = Math.max(0, Number(process.env.VOICE_ECHO_GUARD_MS ?? 400) || 0);
const MAX_TTS_MS = Number(process.env.VOICE_MAX_TTS_MS ?? 20_000);
const MIN_RMS = Number(process.env.VOICE_MIN_RMS ?? 400);
const LOCK_FILE = resolve(process.env.VOICE_LOCK_FILE ?? "logs/voice.pid");
const STATUS_FILE = resolve(process.env.VOICE_STATUS_FILE ?? "logs/voice-status.json");

if (TOKEN.length < 16) { console.error("[voice] VOICE_TOKEN must be set (>=16 chars)"); process.exit(1); }
if (ALLOWED.size === 0) { console.error("[voice] VOICE_ALLOWED_DEVICES must list device MACs"); process.exit(1); }

// ---------- single instance (pid lockfile; stale locks from dead pids are taken over) ----------
function acquireLock(): void {
  mkdirSync(dirname(LOCK_FILE), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(LOCK_FILE, "wx"); writeSync(fd, String(process.pid)); closeSync(fd); return;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(readFileSync(LOCK_FILE, "utf8").trim());
      let alive = false; try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (k: any) { alive = k.code === "EPERM"; }
      if (alive) {
        console.error(`[voice] another voice service is already running (pid ${pid}, lock ${LOCK_FILE}). Not starting a second instance.`);
        process.exit(Number(process.env.VOICE_LOCKED_EXIT_CODE ?? 3)); // launchd sets 0 so KeepAlive{SuccessfulExit:false} won't loop
      }
      try { unlinkSync(LOCK_FILE); } catch {}
    }
  }
  console.error(`[voice] could not acquire ${LOCK_FILE}`); process.exit(3);
}
function releaseLock() { try { if (readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) unlinkSync(LOCK_FILE); } catch {} }
acquireLock();

const log = (...a: unknown[]) => console.log(new Date().toISOString(), "[voice]", ...a);

function tokenOk(header: string | undefined): boolean {
  if (!header) return false;
  const t = header.replace(/^Bearer\s+/i, "");
  const a = Buffer.from(t), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}
const deviceOk = (id: string | undefined) => !!id && ALLOWED.has(id.toLowerCase());

const whisper = new Whisper();

// ---------- status file for the dashboard (logs/voice-status.json) ----------
// Secret-free by construction: no token, no Wi-Fi/IP/MAC details beyond a masked device id; only allowlisted firmware fields.
export const maskId = (id: string) => id.length > 5 ? `…${id.slice(-5)}` : id;
interface DeviceStatus {
  id: string; connected: boolean; sessions: number; connectedAt?: number; disconnectedAt?: number; lastHeardAt?: number; lastUtteranceAt?: number;
  wakeWord?: { text: string; at: number }; firmware?: Record<string, unknown>; hello?: Record<string, unknown>; mcp?: { requested: boolean; serverInfo?: unknown; tools?: { name: string; description: string }[]; error?: string };
  lastAbort?: { reason: string; at: number }; listenModes: Record<string, number>;
}
const status = {
  pid: process.pid, startedAt: Date.now(), enginesWarmMs: null as number | null,
  voiceModel: VOICE_MODEL,
  whisperModel: basename(process.env.WHISPER_MODEL ?? "ggml-small.en-q5_1.bin"),
  piperVoice: basename(process.env.PIPER_VOICE || "en_GB-vctk-medium.onnx") + (process.env.PIPER_VOICE && !process.env.PIPER_VOICE.includes("vctk") ? "" : `#${process.env.PIPER_SPEAKER ?? "p288"}`),
  devices: {} as Record<string, DeviceStatus>,
  timings: [] as Record<string, unknown>[],
  updatedAt: Date.now()
};
let statusTimer: NodeJS.Timeout | null = null;
function writeStatus(now = false) {
  const flush = () => { statusTimer = null; status.updatedAt = Date.now();
    try { const tmp = `${STATUS_FILE}.tmp`; writeFileSync(tmp, JSON.stringify(status, null, 1)); renameSync(tmp, STATUS_FILE); } catch (e) { log("status write failed", e); } };
  if (now) { if (statusTimer) clearTimeout(statusTimer); flush(); return; }
  if (!statusTimer) statusTimer = setTimeout(flush, 2000);
}
function dev(deviceId: string): DeviceStatus {
  const k = maskId(deviceId.toLowerCase());
  return status.devices[k] ??= { id: k, connected: false, sessions: 0, listenModes: {} };
}
const pick = (o: any, keys: string[]) => { const r: Record<string, unknown> = {}; for (const k of keys) if (o && o[k] != null && typeof o[k] !== "object") r[k] = o[k]; return r; };

// Local admin trigger: active sessions + one pending announcement delivered on the next session.
interface ActiveSession { deviceId: string; announce(text: string): Promise<boolean> }
const sessions = new Map<string, ActiveSession>();
let pendingSay: { text: string; expires: number } | null = null;
const ADMIN_PORT = Number(process.env.VOICE_ADMIN_PORT ?? 8001);
function takePending(): string | null {
  if (pendingSay && pendingSay.expires > Date.now()) { const t = pendingSay.text; pendingSay = null; return t; }
  pendingSay = null; return null;
}
const piper = new Piper();

// ---------- OTA / config endpoint (firmware calls this on boot) ----------
async function handleOta(req: IncomingMessage, res: ServerResponse) {
  const deviceId = req.headers["device-id"] as string | undefined;
  let body = "";
  for await (const c of req) { body += c; if (body.length > 65536) break; }
  if (!deviceOk(deviceId)) {
    log("OTA rejected device", deviceId);
    res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "device not allowed" }));
    return;
  }
  let current = "0.0.0";
  try {
    const b = JSON.parse(body); current = b?.application?.version ?? current;
    dev(deviceId!).firmware = { ...pick(b?.application, ["name", "version", "idf_version", "compile_time"]), ...pick(b?.board, ["type", "name"]),
      ...pick(b, ["chip_model_name", "flash_size", "language"]), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 120), at: Date.now() };
    writeStatus();
  } catch {}
  const now = Date.now();
  const payload = {
    server_time: { timestamp: now, timezone_offset: -new Date().getTimezoneOffset() },
    // Echo the running version back with no url so the device never self-updates from here.
    firmware: { version: current, url: "" },
    websocket: { url: PUBLIC_WS, token: TOKEN, version: 1 }
  };
  log("OTA ok", deviceId, "fw", current);
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
}

const http = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path.startsWith("/xiaozhi/ota")) { handleOta(req, res).catch(e => { log("OTA error", e); res.writeHead(500).end(); }); return; }
  if (path === "/health") { res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'); return; }
  res.writeHead(404).end();
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
http.on("upgrade", (req, socket, head) => {
  const path = (req.url ?? "").split("?")[0];
  const deviceId = req.headers["device-id"] as string | undefined;
  const version = String(req.headers["protocol-version"] ?? "1");
  let reason = "";
  if (!path.startsWith("/xiaozhi/v1")) reason = "404 Not Found";
  else if (!tokenOk(req.headers["authorization"] as string | undefined)) reason = "401 Unauthorized";
  else if (!deviceOk(deviceId)) reason = "403 Forbidden";
  else if (version !== "1") reason = "400 Bad Request"; // only binary protocol v1 (raw Opus) is implemented
  if (reason) {
    log("WS rejected", deviceId, reason);
    socket.write(`HTTP/1.1 ${reason}\r\nConnection: close\r\n\r\n`); socket.destroy(); return;
  }
  wss.handleUpgrade(req, socket, head, ws => session(ws, deviceId!, String(req.headers["client-id"] ?? "")));
});

const brainDb = new Database(process.env.BRAIN_DB ?? "./data/brain.sqlite");
brainDb.pragma("journal_mode = WAL"); brainDb.pragma("busy_timeout = 5000"); brainDb.pragma("foreign_keys = ON");
const explorer = createExplorer({
  db: brainDb, model: VOICE_MODEL, log,
  embed: async xs => (await import("../ai.js")).embedTexts(xs),
  llm: async (m, o) => (await import("../ai.js")).generateResponse(m, { model: VOICE_MODEL, think: false, temperature: o?.temperature ?? 0.3, numPredict: o?.numPredict ?? 150, numCtx: 4096, ...(o?.format ? { format: o.format } : {}), timeoutMs: 60_000 }),
  captureIdea, createSkill, createIdea: postIdea, createTopicSkill, generalAnswer: answer
});
// Idle sessions (>10 min, CONVERSATION_IDLE_MS) are closed and summarized even if the device stays quiet.
const sweep = setInterval(() => { try { explorer.sweepIdle(); } catch (e) { log("idle sweep failed", e); } }, 60_000); sweep.unref();

function session(ws: WebSocket, deviceId: string, clientId: string) {
  const sessionId = randomUUID();
  const decoder = createOpusDecoder();
  let helloDone = false;
  let listening = false;
  let mode = "manual";
  let pcm: Buffer[] = [];
  let pcmMs = 0;
  let heardSpeech = false;
  let silentMs = 0;
  let busy = false;
  let abortFlag = false;
  log("connected", deviceId, clientId, sessionId);
  const ds = dev(deviceId); ds.connected = true; ds.sessions++; ds.connectedAt = Date.now(); writeStatus();
  let listenStartAt = 0, firstFrameAt = 0;
  let echoUntil = 0, echoDropped = 0, spokeAt = 0, closingForFarewell = false;
  const announce = async (text: string): Promise<boolean> => {
    if (busy || ws.readyState !== ws.OPEN) return false;
    busy = true; listening = false; abortFlag = false; pcm = []; pcmMs = 0;
    try { const ms = await speak(text); log(`announce spoken in ${ms}ms`, JSON.stringify(text)); return true; }
    finally { busy = false; }
  };
  sessions.set(sessionId, { deviceId, announce });

  const send = (o: Record<string, unknown>) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ session_id: sessionId, ...o })); };

  async function speak(text: string) {
    send({ type: "tts", state: "start" });
    const t0 = Date.now(); let framesSent = 0; const maxFrames = Math.floor(MAX_TTS_MS / FRAME_MS);
    for (const sentence of splitSentences(text)) {
      if (abortFlag || framesSent >= maxFrames) break;
      const audio = await piper.synthesize(sentence);
      const frames = encodeOpusFrames(audio);
      send({ type: "tts", state: "sentence_start", text: sentence });
      if (!firstFrameAt && frames.length) firstFrameAt = Date.now();
      // Pace roughly in real time with a small lead so the device's decode queue doesn't overflow.
      const start = Date.now();
      for (let i = 0; i < frames.length; i++) {
        if (abortFlag || ws.readyState !== ws.OPEN) break;
        if (framesSent >= maxFrames) { log(`tts capped at ${MAX_TTS_MS}ms`); break; }
        ws.send(frames[i], { binary: true }); framesSent++;
        const ahead = (i - 5) * FRAME_MS - (Date.now() - start);
        if (ahead > 0) await sleep(ahead);
      }
    }
    send({ type: "tts", state: "stop" });
    spokeAt = abortFlag || !framesSent ? 0 : Date.now(); echoUntil = spokeAt ? spokeAt + ECHO_GUARD_MS : 0;
    log(`tts sent ${framesSent} opus frames${abortFlag ? " (aborted)" : ""}`);
    return Date.now() - t0;
  }

  // Ignore path: say nothing, but bracket with tts start+stop. xiaozhi firmware only acts on "tts stop" while it is
  // in the Speaking state; a bare stop arrives while it is still Listening and is dropped, leaving the device streaming
  // into a server that stopped listening (the "stuck after a few turns" bug). start -> Speaking, stop -> Listening (auto) / Idle (manual).
  function idle() { send({ type: "tts", state: "start" }); send({ type: "tts", state: "stop" }); }

  async function finishUtterance() {
    if (busy) return;
    listening = false; busy = true; abortFlag = false;
    const audio = Buffer.concat(pcm); pcm = []; pcmMs = 0; const hs = heardSpeech; heardSpeech = false; silentMs = 0;
    const t = { start: Date.now(), stt: 0, llm: 0, tts: 0 };
    const listenMs = listenStartAt ? t.start - listenStartAt : 0; firstFrameAt = 0; ds.lastUtteranceAt = t.start;
    const audioMs = Math.round(audio.length / 2 / SAMPLE_RATE * 1000);
    { // Debug (no secrets): always log level stats; dump WAV to /tmp only when VOICE_DEBUG_DUMP=1.
      const n = audio.length >> 1; let peak = 0, sq = 0;
      for (let i = 0; i < n; i++) { const v = audio.readInt16LE(i * 2); sq += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); }
      log(`utterance stats mode=${mode} echo_dropped=${echoDropped} audio=${audioMs}ms rms=${n ? Math.round(Math.sqrt(sq / n)) : 0} peak=${peak} heardSpeech=${hs}`);
      if (process.env.VOICE_DEBUG_DUMP === "1") {
        const h = Buffer.alloc(44); h.write("RIFF", 0); h.writeUInt32LE(36 + audio.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
        h.writeUInt32LE(SAMPLE_RATE, 24); h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(audio.length, 40);
        const f = `/tmp/voice-utt-${Date.now()}.wav`; writeFileSync(f, Buffer.concat([h, audio])); log("debug dump", f);
      }
    }
    try {
      const gate = audioGate(audio, { rmsThreshold: MIN_RMS, sampleRate: SAMPLE_RATE });
      if (!gate.ok) { log(`ignored before STT: ${gate.reason} (${Math.round(gate.durationMs)}ms, voiced ${gate.voicedMs}ms)`); idle(); return; }
      const rawText = await whisper.transcribe(audio);
      t.stt = Date.now() - t.start;
      const { text, reason } = filterTranscript(rawText);
      if (!text) { log(`ignored transcript (${reason}):`, JSON.stringify(rawText)); idle(); return; }
      send({ type: "stt", text });
      if (isFarewell(text)) {
        // "Bye Bailey": short farewell, then close the WebSocket. Firmware 2.5.3 OnDisconnected -> OnAudioChannelClosed ->
        // kDeviceStateIdle (wake word on, no auto-reconnect); the next "Hi Bailey" reopens the channel with a fresh hello.
        log("farewell", JSON.stringify(text));
        send({ type: "llm", emotion: "happy", text: "😊" });
        t.tts = await speak(FAREWELL_REPLY);
        listening = false; closingForFarewell = true;
        log(`farewell: closing session in ${FAREWELL_CLOSE_MS}ms`);
        setTimeout(() => { try { ws.close(1000, "bye"); } catch {} }, FAREWELL_CLOSE_MS);
        return;
      }
      const t1 = Date.now();
      // Exploration brain: idea capture, open/confirm/recap, grounded answers, notes, skill, evaluation, close; else a general answer.
      const out = await explorer.handle(deviceId, text);
      const reply = out.reply; const emotion = out.emotion;
      if (out.intent === "capture") log("capture", reply);
      log("brain", JSON.stringify({ intent: out.intent, session: out.sessionId ?? null, idea: out.ideaId ?? null, timings: out.timings }));
      t.llm = Date.now() - t1;
      send({ type: "llm", emotion, text: emotion === "happy" ? "😊" : emotion === "sad" ? "😔" : "🙂" });
      t.tts = await speak(reply);
      const total = Date.now() - t.start, firstAudio = firstFrameAt ? firstFrameAt - t.start : null;
      // Per-stage: listen = listen start -> end of utterance (includes the 800 ms VAD tail in auto mode); think = STT + brain; speak = TTS incl. real-time playback.
      log(`timing listen=${listenMs}ms audio=${audioMs}ms stt=${t.stt}ms brain=${t.llm}ms think=${t.stt + t.llm}ms first_audio=${firstAudio ?? "-"}ms tts=${t.tts}ms total=${total}ms intent=${out.intent}`, JSON.stringify({ text, reply }));
      status.timings.unshift({ at: t.start, intent: out.intent, mode, listenMs, audioMs, sttMs: t.stt, brainMs: t.llm, thinkMs: t.stt + t.llm, firstAudioMs: firstAudio, speakMs: t.tts, totalMs: total, aborted: abortFlag });
      status.timings.length = Math.min(status.timings.length, 30); writeStatus();
    } catch (e) {
      log("pipeline error", e);
      try { await speak("Sorry, something went wrong."); } catch {}
    } finally { busy = false; }
  }

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      if (!helloDone || !listening || busy || closingForFarewell) return;
      if (echoUntil && Date.now() < echoUntil) { echoDropped++; return; }
      let frame: Buffer;
      try { frame = decoder.decode(data as Buffer); } catch { return; }
      pcm.push(frame); pcmMs += FRAME_MS; ds.lastHeardAt = Date.now(); writeStatus();
      // Simple energy VAD for "auto"/"realtime" mode: end after 800 ms of silence following speech.
      if (mode !== "manual") {
        if (rms(frame) > 500) { heardSpeech = true; silentMs = 0; } else if (heardSpeech) silentMs += FRAME_MS;
        if (heardSpeech && silentMs >= 800) void finishUtterance();
      }
      if (pcmMs >= MAX_UTTERANCE_MS) void finishUtterance();
      return;
    }
    let msg: any;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    switch (msg.type) {
      case "hello":
        if (msg.transport && msg.transport !== "websocket") { ws.close(1002, "transport"); return; }
        helloDone = true;
        ds.hello = { version: msg.version ?? null, transport: msg.transport ?? null, features: msg.features ?? null, audio_params: msg.audio_params ?? null, at: Date.now() };
        log("hello", JSON.stringify(ds.hello)); writeStatus();
        send({ type: "hello", transport: "websocket", audio_params: { format: "opus", sample_rate: SAMPLE_RATE, channels: 1, frame_duration: FRAME_MS } });
        // Read-only capability discovery: MCP initialize + tools/list (never tools/call). Lets the dashboard show what the firmware exposes.
        if (msg.features?.mcp && process.env.VOICE_MCP_DISCOVERY !== "0") {
          ds.mcp = { requested: true };
          send({ type: "mcp", payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } } });
          send({ type: "mcp", payload: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} } });
        }
        break;
      case "listen":
        if (msg.state === "start") {
          if (closingForFarewell) { log("listen start ignored (closing after farewell)"); break; }
          log("listen start", msg.mode ?? "manual"); echoDropped = 0;
          // The device re-opens the mic ~300 ms after tts stop while its speaker still drains the frame lead, so the window runs from listen start too.
          if (spokeAt && Date.now() - spokeAt < 2000) echoUntil = Math.max(echoUntil, Date.now() + ECHO_GUARD_MS);
          mode = msg.mode ?? "manual"; listening = true; listenStartAt = Date.now(); ds.listenModes[mode] = (ds.listenModes[mode] ?? 0) + 1; ds.lastHeardAt = Date.now(); writeStatus(); if (!busy) abortFlag = false; pcm = []; pcmMs = 0; heardSpeech = false; silentMs = 0;
          const say = takePending();
          if (say) void announce(say);
        }
        else if (msg.state === "stop") { log("listen stop", `listening=${listening} pcmMs=${pcmMs}`); if (listening) void finishUtterance(); }
        else if (msg.state === "detect") {
          log("wake word", msg.text); ds.wakeWord = { text: String(msg.text ?? "").slice(0, 60), at: Date.now() }; writeStatus();
          const say = takePending();
          if (say) void announce(say);
        }
        break;
      case "abort": abortFlag = true; echoUntil = 0; spokeAt = 0; log("abort", msg.reason); ds.lastAbort = { reason: String(msg.reason ?? ""), at: Date.now() }; writeStatus(); break;
      case "mcp": { // replies to our read-only discovery requests; tools are listed, never called
        const p = msg.payload ?? {};
        ds.mcp ??= { requested: false };
        if (p.error) ds.mcp.error = String(p.error?.message ?? JSON.stringify(p.error)).slice(0, 200);
        if (p.id === 1 && p.result) ds.mcp.serverInfo = p.result.serverInfo ?? null;
        if (p.id === 2 && Array.isArray(p.result?.tools)) ds.mcp.tools = p.result.tools.slice(0, 50).map((x: any) => ({ name: String(x.name ?? "").slice(0, 80), description: String(x.description ?? "").slice(0, 200) }));
        log("mcp", JSON.stringify({ id: p.id ?? null, method: p.method ?? null, tools: ds.mcp.tools?.map(x => x.name) ?? null, error: ds.mcp.error ?? null }));
        writeStatus(); break;
      }
      default: log("unhandled message type", msg.type);
    }
  });
  ws.on("close", () => { ds.connected = [...sessions.values()].some(x => x !== sessions.get(sessionId) && x.deviceId === deviceId); ds.disconnectedAt = Date.now(); writeStatus(true); sessions.delete(sessionId); abortFlag = true; decoder.delete(); log("disconnected", deviceId); });
  ws.on("error", e => log("ws error", e.message));
}

// POST http://127.0.0.1:VOICE_ADMIN_PORT/admin/say  {"text": "..."}  Authorization: Bearer VOICE_TOKEN
// Speaks now on an open session; otherwise queues it (2 min) for the next session's wake-word detect.
const admin = createServer(async (req, res) => {
  const reply = (code: number, o: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
  if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== "/admin/say") return reply(404, { error: "not found" });
  if (!tokenOk(req.headers["authorization"] as string | undefined)) return reply(401, { error: "unauthorized" });
  let body = ""; for await (const c of req) { body += c; if (body.length > 4096) return reply(413, { error: "too large" }); }
  let text = ""; try { text = String(JSON.parse(body).text ?? "").trim().slice(0, 500); } catch {}
  if (!text) return reply(400, { error: "text required" });
  for (const s of sessions.values()) {
    if (await s.announce(text)) return reply(200, { status: "spoken", device: s.deviceId });
  }
  pendingSay = { text, expires: Date.now() + 120_000 };
  log("announce queued for next session", JSON.stringify(text));
  reply(202, { status: "queued", note: "no open session; will speak on next wake word/button session (2 min)" });
});

async function main() {
  log("starting speech engines (whisper-server + piper)...");
  const t0 = Date.now();
  await Promise.all([whisper.start(), piper.start()]);
  log(`engines warm in ${Date.now() - t0}ms`); status.enginesWarmMs = Date.now() - t0; writeStatus(true);
  admin.listen(ADMIN_PORT, "127.0.0.1", () => log(`admin trigger on http://127.0.0.1:${ADMIN_PORT}/admin/say`));
  http.listen(PORT, HOST, () => log(`listening on http://${HOST}:${PORT} (OTA /xiaozhi/ota/, WS ${PUBLIC_WS})`));
}
let shuttingDown = false;
const shutdown = (code = 0) => {
  if (shuttingDown) return; shuttingDown = true;
  http.close(); admin.close();
  // Wait (max 8 s) for the children to exit before exiting ourselves; the watchdogs cover anything left.
  void Promise.race([Promise.all([whisper.stop(), piper.stop()]), sleep(8000)])
    .finally(() => { releaseLock(); process.exit(code); });
};
process.on("SIGINT", () => shutdown(0)); process.on("SIGTERM", () => shutdown(0)); process.on("SIGHUP", () => shutdown(0));
process.on("exit", () => { void whisper.stop(); void piper.stop(); releaseLock(); });
process.on("uncaughtException", e => { console.error("[voice] uncaught", e); shutdown(1); });
http.on("error", (e: any) => { console.error(`[voice] HTTP ${HOST}:${PORT} failed: ${e.code === "EADDRINUSE" ? "port already in use (another voice service?)" : e.message}`); shutdown(3); });
admin.on("error", (e: any) => { console.error(`[voice] admin 127.0.0.1:${ADMIN_PORT} failed: ${e.code === "EADDRINUSE" ? "port already in use" : e.message}`); shutdown(3); });
main().catch(e => { console.error("[voice] startup failed:", e instanceof Error ? e.message : e); shutdown(1); });
