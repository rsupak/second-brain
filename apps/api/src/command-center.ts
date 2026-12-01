// Read-only Command Center aggregate: counts, calendar (today/tomorrow), activity feed, skills, host meters, project city.
// Never logs or returns GOOGLE_FAMILY_ICS_URL or VOICE_TOKEN. No writes except the idempotent projects seed/ensure.
import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { cpus, loadavg, totalmem, freemem } from "node:os";
import { execFileSync } from "node:child_process";
import { parseVmStat } from "./system-status.js";
import { createTaskStore, ensureTaskTables } from "./tasks.js";
import { calendarConfigured, createCalendar, redact, type CalEvent } from "./calendar.js";
import { createProjectStore, seedProjects, viewProject, ideaCountsByProject } from "./projects.js";
import { projectView } from "./projects-routes.js";
import { createUsageStore, seedUsageSnapshot, viewUsage } from "./usage.js";
import { z } from "zod";
import { localYMD, addDays } from "./tasks.js";

export function hostMetrics(now = Date.now()) {
  const cores = Math.max(1, cpus().length);
  const load = loadavg();
  const total = totalmem();
  let memory: { totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number; source: "vm_stat" | "os.freemem" } = {
    totalBytes: total, freeBytes: freemem(), usedBytes: Math.max(0, total - freemem()),
    usedPct: total ? Math.round(((total - freemem()) / total) * 1000) / 10 : 0, source: "os.freemem",
  };
  try {
    const vm = parseVmStat(execFileSync("vm_stat", { encoding: "utf8", timeout: 2000 }));
    // Same breakdown Activity Monitor uses for "Memory Used" vs readily available pages.
    const used = vm.active + vm.wired + vm.compressed;
    const available = vm.free + vm.speculative + vm.purgeable + vm.inactive;
    memory = { totalBytes: total, freeBytes: available, usedBytes: used, usedPct: total ? Math.round((used / total) * 1000) / 10 : 0, source: "vm_stat" };
  } catch { /* keep the os.freemem fallback */ }
  return {
    at: now,
    cpu: { cores, load1: load[0] ?? 0, load5: load[1] ?? 0, load15: load[2] ?? 0, loadPct: Math.min(100, Math.round(((load[0] ?? 0) / cores) * 1000) / 10) },
    memory,
  };
}

const ev = (e: CalEvent) => ({ title: e.title, start: e.start.toISOString(), end: e.end.toISOString(), allDay: e.allDay, startDay: e.startDay, endDay: e.endDay, location: e.location });

function parseStamp(v: unknown): number | null {
  if (v == null || v === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v);
  if (/^\d+$/.test(s)) return Number(s);
  const d = new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s.includes("T") ? s + "Z" : s.replace(" ", "T") + "Z");
  return isNaN(d.getTime()) ? null : d.getTime();
}

export type FeedItem = { kind: string; at: number; title: string; href: string | null; detail: string | null };

export function activityFeed(db: Database.Database, limit = 30): FeedItem[] {
  const items: FeedItem[] = [];
  try {
    for (const t of db.prepare(`SELECT id, title, status, source, created_at, completed_at FROM tasks WHERE status != 'deleted'`).all() as any[]) {
      const created = parseStamp(t.created_at);
      if (created) items.push({ kind: "task_created", at: created, title: t.title, href: "#/tasks", detail: t.source ? `via ${t.source}` : null });
      const done = t.status === "done" ? parseStamp(t.completed_at) : null;
      if (done) items.push({ kind: "task_completed", at: done, title: t.title, href: "#/tasks", detail: "completed" });
    }
  } catch { /* tasks table may be absent in a brand-new copy before ensureTaskTables */ }
  try {
    for (const m of db.prepare(`SELECT id, category, content, created_at FROM memories`).all() as any[]) {
      const at = parseStamp(m.created_at); if (!at) continue;
      const text = String(m.content ?? "").replace(/\s+/g, " ").trim();
      items.push({ kind: "memory", at, title: text.slice(0, 140) || "(memory)", href: null, detail: m.category ?? null });
    }
  } catch {}
  try {
    const first = new Map<string, string>();
    for (const t of db.prepare(`SELECT session_id, text, created_at FROM conversation_turns WHERE role = 'user' ORDER BY created_at, rowid`).all() as any[]) {
      if (!first.has(t.session_id)) first.set(t.session_id, String(t.text ?? "").replace(/\s+/g, " ").trim().slice(0, 140));
    }
    for (const s of db.prepare(`SELECT id, channel, last_activity_at, started_at, end_reason FROM conversation_sessions`).all() as any[]) {
      const at = parseStamp(s.last_activity_at) ?? parseStamp(s.started_at); if (!at) continue;
      const snippet = first.get(s.id);
      items.push({ kind: "conversation", at, title: snippet || `${s.channel} conversation`, href: s.channel === "web" ? `#/chat/${s.id}` : null, detail: [s.channel, s.end_reason].filter(Boolean).join(" · ") || null });
    }
  } catch {}
  items.sort((a, b) => b.at - a.at);
  return items.slice(0, limit);
}


/** Matching task for the Command Center Android app project. Inserted through the same store as POST /tasks; skipped if a non-deleted row with this title already exists. */
export const COMMAND_CENTER_APP_TASK = {
  title: "Start Command Center Android app",
  notes: "Android app showing this dashboard + live voice chat with any bot",
  due: "2026-12-01",
} as const;

export function seedCommandCenterTask(db: Database.Database, now = () => Date.now()) {
  ensureTaskTables(db);
  const store = createTaskStore(db, now);
  const exists = store.list("all").some(t => t.title.toLowerCase() === COMMAND_CENTER_APP_TASK.title.toLowerCase());
  if (exists) return { inserted: false };
  store.add(COMMAND_CENTER_APP_TASK.title, COMMAND_CENTER_APP_TASK.due, "web", COMMAND_CENTER_APP_TASK.notes);
  return { inserted: true };
}

export async function buildCommandCenter(db: Database.Database, opts: { calendar?: ReturnType<typeof createCalendar> | null; now?: Date } = {}) {
  const nowDate = opts.now ?? new Date();
  const now = nowDate.getTime();
  const today = localYMD(nowDate);
  const tomorrow = addDays(today, 1);
  seedProjects(db);
  seedCommandCenterTask(db, () => now);
  seedUsageSnapshot(db, () => now);
  const tasks = createTaskStore(db);
  const projects = createProjectStore(db);
  const ic = ideaCountsByProject(db);
  const projectRows = projects.list("open").map(p => viewProject(p, { now, ideaCount: ic.get(p.id) ?? 0 }));
  const city = projectRows.map(p => ({
    id: p.id, kind: "project" as const, name: p.name, status: p.status, nextStep: p.next_step, repo: p.repo,
    activity: p.activity, ideaCount: p.ideaCount, commits90d: p.commits90d, recency: p.recency,
    lastCommitAt: p.lastCommitAt, lastUpdated: p.last_updated, description: p.description,
  }));
  let calendar: { configured: boolean; stale: boolean; today: ReturnType<typeof ev>[]; tomorrow: ReturnType<typeof ev>[]; error?: string };
  if (!calendarConfigured() && !opts.calendar) {
    calendar = { configured: false, stale: false, today: [], tomorrow: [] };
  } else {
    try {
      const cal = opts.calendar ?? createCalendar({ log: (...a) => console.error("[calendar]", ...a.map(x => typeof x === "string" ? redact(x) : x)) });
      const t = await cal.events(today, today);
      const m = await cal.events(tomorrow, tomorrow);
      calendar = { configured: true, stale: !!(t.stale || m.stale), today: t.events.map(ev), tomorrow: m.events.map(ev) };
    } catch (e: any) {
      calendar = { configured: calendarConfigured() || !!opts.calendar, stale: true, today: [], tomorrow: [], error: redact(String(e?.message ?? e)).slice(0, 200) };
    }
  }
  const skillRows = (() => {
    try {
      return db.prepare(`SELECT id, title, status, version, summary, updated_at, created_at FROM skills ORDER BY title COLLATE NOCASE`).all() as any[];
    } catch { return []; }
  })();
  const ideaCount = (db.prepare(`SELECT count(*) FROM ideas`).pluck().get() as number) ?? 0;
  const memoryCount = (() => { try { return (db.prepare(`SELECT count(*) FROM memories`).pluck().get() as number) ?? 0; } catch { return 0; } })();
  const sessionCount = (() => { try { return (db.prepare(`SELECT count(*) FROM conversation_sessions`).pluck().get() as number) ?? 0; } catch { return 0; } })();
  return {
    generatedAt: now, today, tomorrow,
    counts: {
      ideas: ideaCount,
      memories: memoryCount,
      conversations: sessionCount,
      tasks: tasks.counts(today),
      projects: projects.counts(),
      skills: { total: skillRows.length, ready: skillRows.filter(s => s.status === "ready").length },
    },
    calendar,
    feed: activityFeed(db),
    skills: skillRows.map(s => ({
      id: s.id, title: s.title, status: s.status, version: s.version,
      summary: s.summary ? String(s.summary).replace(/\s+/g, " ").trim().slice(0, 200) : null,
      updatedAt: s.updated_at ?? null,
    })),
    host: hostMetrics(now),
    city,
    projects: projectRows.map(p => projectView({ ...p }, p.ideaCount, now)),
    usage: viewUsage(createUsageStore(db).latest(), now),
  };
}

let lastWarm = 0;
/** Fire-and-forget voice-model preload, at most once a minute; VOICE_WARM_ON_OPEN=0 turns it off. */
function warmOnOpen(warm?: () => Promise<unknown>) {
  if (process.env.VOICE_WARM_ON_OPEN === "0" || Date.now() - lastWarm < 60_000) return;
  lastWarm = Date.now();
  const run = warm ?? (async () => {
    const [{ warmModel, voiceKeepAlive }, { CHAT_MODEL }] = await Promise.all([import("./ai.js"), import("./chat-routes.js")]);
    const r = await warmModel(CHAT_MODEL, { keepAlive: voiceKeepAlive(), numCtx: 4096 });
    if (r === "loaded" || r === "failed") console.error(`[voice-warm] ${CHAT_MODEL}: ${r}`);
  });
  void run().catch(() => {});
}
export function resetWarmThrottle() { lastWarm = 0; }

export async function commandCenterRoutes(app: FastifyInstance, opts: { db: Database.Database; calendar?: ReturnType<typeof createCalendar> | null; warm?: () => Promise<unknown> }) {
  seedProjects(opts.db);
  seedCommandCenterTask(opts.db);
  seedUsageSnapshot(opts.db);
  const usage = createUsageStore(opts.db);
  const Snapshot = z.object({
    percent_used: z.number().min(0).max(200),
    resets_at: z.string().trim().min(10).max(40).refine(s => Number.isFinite(Date.parse(s)), "resets_at must be ISO-8601"),
    extra_credits_usd: z.number().min(0).max(1_000_000),
    source: z.string().trim().min(1).max(200),
    note: z.string().trim().max(500).nullable().optional(),
    as_of: z.number().int().positive().optional(),
  });
  app.post("/usage-snapshot", async (req, reply) => {
    const b = Snapshot.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "Invalid usage snapshot" });
    const row = usage.add(b.data);
    return reply.code(201).send({ snapshot: viewUsage(row) });
  });
  app.get("/command-center", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    warmOnOpen(opts.warm); // the phone opens the command center first: get the voice model loaded before the first turn
    return buildCommandCenter(opts.db, { calendar: opts.calendar });
  });
  app.get("/command-center/host", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    return hostMetrics();
  });
}
