// M1: read-only system status for the dashboard (GET /system/status). Localhost API only; no secrets:
// no env values, no process arguments, no tokens; the voice service's status file is re-filtered here too.
import { createTaskStore } from "./tasks.js";
import { calendarConfigured } from "./calendar.js";
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { resolve } from "node:path";
import { logInventory } from "./log-rotate.js";

const run = promisify(execFile);
const SERVICE_LABELS = ["worker", "evaluate", "research", "voice", "deepdive"].map(n => `org.secondbrain.${n}`);

export interface SystemStatusOptions {
  db: Database.Database;
  ollamaUrl?: string;
  logsDir?: string;
  voiceStatusFile?: string;
  /** test hooks */
  exec?: (cmd: string, args: string[]) => Promise<string>;
}

async function defaultExec(cmd: string, args: string[]) {
  const { stdout } = await run(cmd, args, { timeout: 4000, maxBuffer: 4 << 20 });
  return stdout;
}

/** Map a process command line to a component name; the args themselves are never returned. */
export function classify(args: string): string | null {
  if (/ollama (runner|serve)|\/ollama\b.*runner/.test(args)) return /runner/.test(args) ? "ollama runner (model)" : "ollama server";
  if (/\bollama\b/.test(args) && /serve/.test(args)) return "ollama server";
  if (/whisper-server/.test(args)) return "whisper-server (STT)";
  if (/piper_worker\.py/.test(args)) return "piper (TTS)";
  const m = args.match(/apps\/api\/src\/([\w/-]+)\.ts/);
  if (m && /node/.test(args)) {
    const map: Record<string, string> = { "worker": "worker", "evaluation-worker": "evaluate", "research-worker": "research", "voice/voice-server": "voice", "deep-dive-worker": "deepdive", "server": "api (3333)" };
    return map[m[1]] ? `node: ${map[m[1]]}` : null;
  }
  return null;
}

export function parseVmStat(out: string) {
  const page = Number(out.match(/page size of (\d+)/)?.[1] ?? 16384);
  const get = (k: string) => Number(out.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1] ?? 0) * page;
  return { free: get("Pages free"), active: get("Pages active"), inactive: get("Pages inactive"), speculative: get("Pages speculative"),
    wired: get("Pages wired down"), compressed: get("Pages occupied by compressor"), purgeable: get("Pages purgeable") };
}

export function parseLaunchctl(out: string) {
  const rows = new Map<string, { pid: number | null; lastExit: number | null }>();
  for (const line of out.split("\n")) {
    const [pid, code, label] = line.trim().split(/\s+/);
    if (label && SERVICE_LABELS.includes(label)) rows.set(label, { pid: pid === "-" ? null : Number(pid), lastExit: Number(code) });
  }
  return SERVICE_LABELS.map(label => ({ label, name: label.split(".").pop()!, loaded: rows.has(label), running: !!rows.get(label)?.pid, pid: rows.get(label)?.pid ?? null, lastExit: rows.get(label)?.lastExit ?? null }));
}

const alive = (pid: unknown) => { try { return typeof pid === "number" && pid > 0 && (process.kill(pid, 0), true); } catch (e: any) { return e?.code === "EPERM"; } };
const str = (v: unknown, n = 200) => v == null ? null : String(v).slice(0, n);

/** Allowlisted, secret-free view of logs/voice-status.json. */
export function sanitizeVoiceStatus(raw: any) {
  if (!raw || typeof raw !== "object") return null;
  const devices = Object.values(raw.devices ?? {}).slice(0, 10).map((d: any) => ({
    id: str(d.id, 12), connected: !!d.connected, sessions: Number(d.sessions) || 0, connectedAt: d.connectedAt ?? null, disconnectedAt: d.disconnectedAt ?? null,
    lastHeardAt: d.lastHeardAt ?? null, lastUtteranceAt: d.lastUtteranceAt ?? null,
    wakeWord: d.wakeWord ? { text: str(d.wakeWord.text, 60), at: d.wakeWord.at ?? null } : null,
    firmware: d.firmware ? Object.fromEntries(["name", "version", "idf_version", "compile_time", "type", "chip_model_name", "flash_size", "language", "userAgent", "at"]
      .filter(k => d.firmware[k] != null).map(k => [k, typeof d.firmware[k] === "number" ? d.firmware[k] : str(d.firmware[k], 120)])) : null,
    hello: d.hello ? { version: d.hello.version ?? null, transport: str(d.hello.transport, 20), features: d.hello.features && typeof d.hello.features === "object"
      ? Object.fromEntries(Object.entries(d.hello.features).slice(0, 20).map(([k, v]) => [str(k, 40), typeof v === "boolean" || typeof v === "number" ? v : str(v, 40)])) : null,
      audio_params: d.hello.audio_params ?? null, at: d.hello.at ?? null } : null,
    mcp: d.mcp ? { requested: !!d.mcp.requested, serverInfo: d.mcp.serverInfo ? { name: str(d.mcp.serverInfo.name, 60), version: str(d.mcp.serverInfo.version, 30) } : null,
      tools: Array.isArray(d.mcp.tools) ? d.mcp.tools.slice(0, 50).map((t: any) => ({ name: str(t.name, 80), description: str(t.description, 200) })) : null, error: str(d.mcp.error) } : null,
    lastAbort: d.lastAbort ? { reason: str(d.lastAbort.reason, 40), at: d.lastAbort.at ?? null } : null,
    listenModes: d.listenModes && typeof d.listenModes === "object" ? Object.fromEntries(Object.entries(d.listenModes).slice(0, 5).map(([k, v]) => [str(k, 20), Number(v) || 0])) : {}
  }));
  const num = (v: unknown) => typeof v === "number" ? v : null;
  const timings = (Array.isArray(raw.timings) ? raw.timings : []).slice(0, 30).map((t: any) => ({
    at: num(t.at), intent: str(t.intent, 30), mode: str(t.mode, 20), listenMs: num(t.listenMs), audioMs: num(t.audioMs), sttMs: num(t.sttMs), brainMs: num(t.brainMs),
    thinkMs: num(t.thinkMs), firstAudioMs: num(t.firstAudioMs), speakMs: num(t.speakMs), totalMs: num(t.totalMs), aborted: !!t.aborted }));
  return { pid: num(raw.pid), running: alive(raw.pid), startedAt: num(raw.startedAt), updatedAt: num(raw.updatedAt), enginesWarmMs: num(raw.enginesWarmMs),
    voiceModel: str(raw.voiceModel, 60), whisperModel: str(raw.whisperModel, 80), piperVoice: str(raw.piperVoice, 80), devices, timings };
}

export function median(xs: number[]) { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; }

export async function systemStatusRoutes(app: FastifyInstance, opts: SystemStatusOptions) {
  const { db } = opts;
  const exec = opts.exec ?? defaultExec;
  const ollamaUrl = opts.ollamaUrl ?? process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
  const logsDir = opts.logsDir ?? resolve("logs");
  const voiceFile = opts.voiceStatusFile ?? resolve(process.env.VOICE_STATUS_FILE ?? "logs/voice-status.json");

  const q = {
    jobCounts: db.prepare(`SELECT type, status, count(*) AS count FROM jobs GROUP BY type, status ORDER BY type, status`),
    evalCounts: db.prepare(`SELECT status, count(*) AS count FROM evaluation_jobs GROUP BY status`),
    active: db.prepare(`SELECT j.id, j.type, j.status, j.attempts, j.created_at, j.lease_until, j.lease_owner, i.title AS idea_title
      FROM jobs j LEFT JOIN ideas i ON i.id = json_extract(j.payload, '$.ideaId') WHERE j.status IN ('pending','running') ORDER BY j.status DESC, j.created_at LIMIT 30`),
    recentFailed: db.prepare(`SELECT j.id, j.type, j.completed_at, substr(j.error, 1, 200) AS error FROM jobs j WHERE j.status = 'failed' ORDER BY coalesce(j.completed_at, j.created_at) DESC LIMIT 5`),
    deepDives: db.prepare(`SELECT s.id, s.title, s.status, s.version, s.updated_at FROM skills s WHERE s.status IN ('pending','running') ORDER BY s.updated_at DESC LIMIT 10`),
    lastDeepDive: db.prepare(`SELECT j.id, j.status, j.completed_at, i.title AS idea_title FROM jobs j LEFT JOIN ideas i ON i.id = json_extract(j.payload, '$.ideaId') WHERE j.type = 'deep_dive' ORDER BY j.created_at DESC LIMIT 1`),
    lock: db.prepare(`SELECT name, owner, lease_until, acquired_at FROM inference_lock`),
    voiceTurns: db.prepare(`SELECT t.session_id, t.role, substr(t.text, 1, 240) AS text, t.created_at FROM conversation_turns t WHERE t.channel = 'voice' AND t.role IN ('user','assistant') ORDER BY t.created_at DESC LIMIT 12`),
    tutor: db.prepare(`SELECT s.id, s.channel, s.idea_id, i.title AS idea_title, s.started_at, s.last_activity_at, s.ended_at,
      json_extract(s.state, '$.tutor.on') AS tutor_on, json_extract(s.state, '$.tutor.stack') AS stack, json_extract(s.state, '$.tutor.since') AS since, json_extract(s.state, '$.tutor.turns') AS turns
      FROM conversation_sessions s LEFT JOIN ideas i ON i.id = s.idea_id WHERE json_extract(s.state, '$.tutor') IS NOT NULL ORDER BY s.last_activity_at DESC LIMIT 10`),
    counts: db.prepare(`SELECT (SELECT count(*) FROM ideas) AS ideas, (SELECT count(*) FROM skills) AS skills, (SELECT count(*) FROM conversation_sessions) AS sessions, (SELECT count(*) FROM conversation_turns) AS turns`)
  };

  const safe = async <T>(f: () => Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
    try { return { ok: true, value: await f() }; } catch (e) { return { ok: false, error: String(e instanceof Error ? e.message : e).slice(0, 200) }; }
  };

  app.get("/system/status", async (_req, reply) => {
    const t0 = Date.now();
    const [services, procs, vm, swap, ps, tags, voiceRaw] = await Promise.all([
      safe(async () => parseLaunchctl(await exec("launchctl", ["list"]))),
      safe(async () => {
        const out = await exec("ps", ["-axo", "pid=,rss=,args="]);
        const agg = new Map<string, { component: string; pids: number[]; rssBytes: number }>();
        for (const line of out.split("\n")) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/); if (!m) continue;
          const c = classify(m[3]); if (!c) continue;
          const a = agg.get(c) ?? { component: c, pids: [], rssBytes: 0 }; a.pids.push(Number(m[1])); a.rssBytes += Number(m[2]) * 1024; agg.set(c, a);
        }
        return [...agg.values()].sort((a, b) => b.rssBytes - a.rssBytes);
      }),
      safe(async () => parseVmStat(await exec("vm_stat", []))),
      safe(async () => { const o = await exec("sysctl", ["-n", "vm.swapusage"]); const g = (k: string) => { const m = o.match(new RegExp(`${k} = ([\\d.]+)M`)); return m ? Math.round(Number(m[1]) * 1048576) : null; }; return { total: g("total"), used: g("used"), free: g("free") }; }),
      safe(async () => { const r = await fetch(`${ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(2000) }); const b: any = await r.json();
        return (b.models ?? []).map((m: any) => ({ name: str(m.name, 80), sizeBytes: m.size ?? null, vramBytes: m.size_vram ?? null, contextLength: m.context_length ?? null, expiresAt: m.expires_at ?? null })); }),
      safe(async () => { const r = await fetch(`${ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(2000) }); const b: any = await r.json();
        return (b.models ?? []).map((m: any) => ({ name: str(m.name, 80), sizeBytes: m.size ?? null })); }),
      safe(async () => JSON.parse(await readFile(voiceFile, "utf8")))
    ]);
    const voice = voiceRaw.ok ? sanitizeVoiceStatus(voiceRaw.value) : null;
    const tm: { thinkMs: number | null; firstAudioMs: number | null; totalMs: number | null }[] = voice?.timings ?? [];
    const db_ = await safe(() => ({
      counts: q.counts.get(), jobs: q.jobCounts.all(), evaluationJobs: q.evalCounts.all(), active: q.active.all(), recentFailed: q.recentFailed.all(),
      deepDives: { inProgress: q.deepDives.all(), last: q.lastDeepDive.get() ?? null }, inferenceLock: q.lock.all(),
      voiceTurns: q.voiceTurns.all(), tutorSessions: q.tutor.all().map((r: any) => ({ ...r, tutor_on: !!r.tutor_on, stack: str(r.stack, 60) }))
    }));
    reply.header("cache-control", "no-store");
    return {
      generatedAt: Date.now(), ms: Date.now() - t0,
      api: { pid: process.pid, uptimeS: Math.round(process.uptime()), rssBytes: process.memoryUsage().rss },
      services, memory: { totalBytes: totalmem(), vm, swap, components: procs },
      ollama: { loaded: ps, installed: tags },
      voice: voice ?? { error: voiceRaw.ok ? "invalid status file" : /ENOENT/.test(voiceRaw.error) ? "no status file yet (voice service not restarted since M0)" : "voice status file unreadable (partial write?); retrying on next refresh" },
      voiceSummary: { samples: tm.length, medianThinkMs: median(tm.map(t => t.thinkMs ?? NaN)), medianFirstAudioMs: median(tm.map(t => t.firstAudioMs ?? NaN)), medianTotalMs: median(tm.map(t => t.totalMs ?? NaN)) },
      tasks: await safe(async () => createTaskStore(db).counts()),
      calendar: { configured: calendarConfigured() },
      db: db_, logs: await safe(() => logInventory(logsDir))
    };
  });
}
