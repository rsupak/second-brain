// M0/M1: GET /system/status shape, read-only, secret-free; voice-status sanitizer; log rotation. app.inject on a BRAIN_DB copy.
import "dotenv/config";
import { realpathSync, existsSync, mkdtempSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };
const TOKEN = process.env.VOICE_TOKEN ?? "";

// fake voice status file containing things that must never reach the dashboard
const tmp = mkdtempSync(join(tmpdir(), "sb-status-"));
const vfile = join(tmp, "voice-status.json");
const now = Date.now();
writeFileSync(vfile, JSON.stringify({ pid: process.pid, startedAt: now - 1000, updatedAt: now, enginesWarmMs: 4500, voiceModel: "gemma4:e4b-it-qat", whisperModel: "ggml-small.en-q5_1.bin", piperVoice: "en_US-lessac-medium.onnx",
  token: TOKEN || "SECRET-TOKEN-XYZ-1234567890", websocket: { token: TOKEN || "SECRET-TOKEN-XYZ-1234567890" },
  devices: { "…543f8": { id: "…543f8", connected: true, sessions: 2, connectedAt: now - 500, lastHeardAt: now - 100, listenModes: { auto: 3 },
    firmware: { name: "xiaozhi", version: "2.5.3", type: "aipi-lite", ssid: "MyHomeWiFi", mac: "d0:cf:13:05:43:f8", ip: "192.168.50.99", at: now },
    hello: { version: 1, transport: "websocket", features: { mcp: true, aec: false }, audio_params: { format: "opus", sample_rate: 16000 }, secret: "SECRET-TOKEN-XYZ-1234567890" },
    wakeWord: { text: "你好小智", at: now - 200 }, mcp: { requested: true, tools: [{ name: "self.audio_speaker.set_volume", description: "Set volume", inputSchema: { x: 1 } }] } } },
  timings: [{ at: now, intent: "general", listenMs: 2100, audioMs: 1900, sttMs: 300, brainMs: 1200, thinkMs: 1500, firstAudioMs: 1700, speakMs: 4000, totalMs: 5600, password: "x" }] }));
process.env.VOICE_STATUS_FILE = vfile;

const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const counts = () => db.prepare(`SELECT (SELECT count(*) FROM ideas)||'/'||(SELECT count(*) FROM jobs)||'/'||(SELECT count(*) FROM conversation_turns)||'/'||(SELECT count(*) FROM conversation_sessions)`).pluck().get();
const before = counts();
const { app } = await import("./server.js"); await app.ready();

const t0 = Date.now(); const r = await app.inject({ method: "GET", url: "/system/status" }); const ms = Date.now() - t0;
const b = r.json(); const raw = r.body;
check("GET /system/status 200 + no-store", r.statusCode === 200 && r.headers["cache-control"] === "no-store", `${ms} ms`);
check("services: 5 launchd labels with running flag", b.services.ok && b.services.value.length === 5 && b.services.value.every((s: any) => typeof s.running === "boolean"), b.services.ok ? b.services.value.map((s: any) => `${s.name}:${s.running ? "up" : "down"}`).join(" ") : b.services);
check("memory: vm_stat + swap + per-component RSS", b.memory.vm.ok && b.memory.vm.value.free > 0 && b.memory.swap.ok && b.memory.components.ok && b.memory.components.value.some((c: any) => /api|voice|worker/.test(c.component)), b.memory.components.ok ? b.memory.components.value.map((c: any) => `${c.component}=${Math.round(c.rssBytes / 1048576)}MB`).join(", ") : "");
check("ollama: installed list includes gemma4", b.ollama.installed.ok && b.ollama.installed.value.some((m: any) => /gemma4/.test(m.name)), b.ollama.loaded);
check("db: counts, jobs, deep dives, lock, voice turns, tutor sessions present", b.db.ok && ["counts", "jobs", "active", "deepDives", "inferenceLock", "voiceTurns", "tutorSessions"].every(k => k in b.db.value), b.db.ok ? b.db.value.counts : b.db.error);
check("logs inventory", b.logs.ok && b.logs.value.some((l: any) => l.name === "voice.log"));
const d = b.voice.devices?.[0];
check("voice: device, firmware version, hello features, wake word, MCP tool names", d && d.connected && d.firmware.version === "2.5.3" && d.hello.features.mcp === true && d.wakeWord.text === "你好小智" && d.mcp.tools[0].name === "self.audio_speaker.set_volume");
check("voice: firmware ssid/mac/ip dropped by sanitizer", d && !("ssid" in d.firmware) && !("mac" in d.firmware) && !("ip" in d.firmware) && !raw.includes("MyHomeWiFi") && !raw.includes("192.168.50.99") && !raw.includes("d0:cf:13"));
check("voice: timings kept, unknown fields dropped; summary medians", b.voice.timings[0].firstAudioMs === 1700 && !("password" in b.voice.timings[0]) && b.voiceSummary.medianThinkMs === 1500);
check("no secrets: VOICE_TOKEN / fake token absent from response", (!TOKEN || !raw.includes(TOKEN)) && !raw.includes("SECRET-TOKEN-XYZ") && !/"token"/i.test(raw), TOKEN ? "VOICE_TOKEN checked (not printed)" : "VOICE_TOKEN not set in env; fake token checked");
check("no process args/paths leaked (no /Users/ paths, no 'ProgramArguments')", !raw.includes("/Users/") && !raw.includes("--require"));
for (const m of ["POST", "PUT", "DELETE"]) { const x = await app.inject({ method: m as any, url: "/system/status", payload: "{}", headers: { "content-type": "application/json" } }); check(`${m} /system/status not allowed (${x.statusCode})`, x.statusCode === 404 || x.statusCode === 405); }
check("DB unchanged by status reads", counts() === before, `${before}`);

// missing status file -> clear message, still 200
writeFileSync(vfile, "{not json");
const r2 = await app.inject({ method: "GET", url: "/system/status" });
check("corrupt voice status file -> 200 with error text", r2.statusCode === 200 && /unreadable/.test(r2.json().voice.error), r2.json().voice);

// dashboard wiring
const js = await app.inject({ method: "GET", url: "/dashboard/app.js" }); const html = await app.inject({ method: "GET", url: "/" });
check("dashboard: Status nav + view, no innerHTML", html.body.includes('href="#/status"') && js.body.includes("async function systemStatus()") && js.body.includes('"/system/status"') && !js.body.includes("innerHTML"));

// unit: parsers and rotation
const ss = await import("./system-status.js");
const lc = ss.parseLaunchctl("PID\tStatus\tLabel\n123\t0\torg.secondbrain.worker\n-\t78\torg.secondbrain.voice\n9\t0\tcom.other\n");
check("parseLaunchctl", lc.find(x => x.name === "worker")!.running && !lc.find(x => x.name === "voice")!.running && lc.find(x => x.name === "voice")!.lastExit === 78 && !lc.find(x => x.name === "research")!.loaded);
check("classify", ss.classify("/opt/node --import x apps/api/src/voice/voice-server.ts") === "node: voice" && ss.classify("whisper-server -m /x") === "whisper-server (STT)" && ss.classify("/usr/bin/ssh host") === null);
const { rotateLogs } = await import("./log-rotate.js");
const ld = mkdtempSync(join(tmpdir(), "sb-logs-")); writeFileSync(join(ld, "a.log"), "x".repeat(200)); writeFileSync(join(ld, "b.log"), "small");
const rot1 = rotateLogs(ld, 100, 2); writeFileSync(join(ld, "a.log"), "y".repeat(150)); rotateLogs(ld, 100, 2); writeFileSync(join(ld, "a.log"), "z".repeat(120)); rotateLogs(ld, 100, 2);
check("rotateLogs: only big files, keeps N generations, newest in .1", rot1.length === 1 && statSync(join(ld, "a.log")).size === 0 && readFileSync(join(ld, "a.log.1"), "utf8")[0] === "z" && readFileSync(join(ld, "a.log.2"), "utf8")[0] === "y" && !existsSync(join(ld, "a.log.3")) && !existsSync(join(ld, "b.log.1")));

await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
