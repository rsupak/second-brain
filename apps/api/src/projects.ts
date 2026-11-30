// Projects: additive columns on the existing `projects` table (created iff missing; never dropped).
// Soft delete = status 'deleted' (row kept). Seed is insert-if-absent by name and never overwrites edits.
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";

export const PROJECT_STATUSES = ["active", "planned", "blocked", "testing", "paused", "done", "unknown", "deleted"] as const;
export type ProjectStatus = typeof PROJECT_STATUSES[number];
export type Project = {
  id: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  next_step: string | null;
  repo: string | null;
  local_path: string | null;
  last_updated: number | null;
  created_at: string;
};

const COLS: Record<string, string> = {
  next_step: "TEXT",
  repo: "TEXT",
  local_path: "TEXT",
  last_updated: "INTEGER",
};

/** Idempotent: create the table if a fresh DB somehow lacks it; add only missing columns otherwise. */
export function ensureProjectTables(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  const have = new Set((db.prepare(`PRAGMA table_info(projects)`).all() as { name: string }[]).map(c => c.name));
  for (const [col, typ] of Object.entries(COLS)) {
    if (!have.has(col)) db.exec(`ALTER TABLE projects ADD COLUMN ${col} ${typ}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS projects_status ON projects(status)`);
}

export type SeedSpec = {
  name: string;
  description: string;
  status: Exclude<ProjectStatus, "deleted">;
  next_step: string | null;
  repo: string | null;
  local_path: string | null;
};

/** Facts only. Unknown statuses stay 'unknown' for Richard to fill in. Paths are included only when the directory exists on this Mac. */
export function defaultSeed(home = process.env.HOME ?? ""): SeedSpec[] {
  const under = (p: string) => {
    const abs = resolve(p);
    try { return existsSync(abs) && statSync(abs).isDirectory() ? abs : null; } catch { return null; }
  };
  return [
    { name: "SportsOverlay", description: "Android/Fire TV Kotlin app.", status: "unknown", next_step: null, repo: "https://github.com/rsupak/sports-overlay", local_path: under(`${home}/Projects/sports-overlay`) },
    { name: "SportsOverlay Flutter", description: "iOS/Android Flutter client.", status: "unknown", next_step: null, repo: "https://github.com/rsupak/sports-overlay-flutter", local_path: under(`${home}/Projects/sports-overlay-flutter`) },
    { name: "SportsOverlay Roku", description: "SportsOverlay on Roku.", status: "unknown", next_step: null, repo: null, local_path: null },
    { name: "SportsOverlay Tizen", description: "SportsOverlay on Tizen.", status: "unknown", next_step: null, repo: null, local_path: null },
    { name: "SportsOverlay Chromecast", description: "SportsOverlay on Chromecast.", status: "unknown", next_step: null, repo: null, local_path: null },
    { name: "Chicken Tndr", description: "Android/Firebase app; Google Play internal testing.", status: "testing", next_step: "Play internal testing.", repo: null, local_path: null },
    { name: "Second Brain", description: "Local personal AI assistant on the Mac mini (this system).", status: "active", next_step: null, repo: null, local_path: under(`${home}/Projects/second-brain`) },
    { name: "AIPI voice cube", description: "Voice cube hardware; currently restored to stock firmware.", status: "paused", next_step: "Cube is on stock firmware; custom firmware is not deployed.", repo: null, local_path: null },
    { name: "Raspberry Pi display", description: "Raspberry Pi display project.", status: "unknown", next_step: null, repo: null, local_path: null },
    { name: "LinkedIn brand refresh", description: "LinkedIn brand refresh.", status: "unknown", next_step: null, repo: null, local_path: null },
    { name: "Command Center Android app", description: "Android app showing the Command Center dashboard plus live voice chat with any bot.", status: "planned", next_step: "Start Tue Dec 1: Android app showing this dashboard + live voice chat with any bot", repo: null, local_path: null },
  ];
}

/** Insert missing names only; never updates a row Richard has already edited (or a previous seed). */
export function seedProjects(db: Database.Database, specs: SeedSpec[] = defaultSeed(), now = () => Date.now()) {
  ensureProjectTables(db);
  const find = db.prepare(`SELECT id FROM projects WHERE name = ? COLLATE NOCASE`);
  const ins = db.prepare(`INSERT INTO projects (id, name, description, status, next_step, repo, local_path, last_updated, created_at)
    VALUES (@id, @name, @description, @status, @next_step, @repo, @local_path, @last_updated, @created_at)`);
  let inserted = 0;
  const createdAt = new Date(now()).toISOString().slice(0, 19).replace("T", " ");
  for (const s of specs) {
    if (find.get(s.name)) continue;
    ins.run({ id: randomUUID(), name: s.name, description: s.description, status: s.status, next_step: s.next_step, repo: s.repo, local_path: s.local_path, last_updated: null, created_at: createdAt });
    inserted++;
  }
  return { inserted };
}

/** Read-only last commit unix-ms and 90-day commit count. Never prints the path in thrown messages that leave this module. */
export function gitActivity(localPath: string | null, now = Date.now()): { lastCommitAt: number | null; commits90d: number } | null {
  if (!localPath) return null;
  let dir: string;
  try { dir = resolve(localPath); if (!existsSync(dir) || !statSync(dir).isDirectory() || !existsSync(resolve(dir, ".git"))) return null; }
  catch { return null; }
  const run = (args: string[]) => {
    try { return execFileSync("git", ["-C", dir, ...args], { timeout: 2500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
    catch { return ""; }
  };
  const ts = run(["log", "-1", "--format=%ct"]);
  const lastCommitAt = /^\d+$/.test(ts) ? Number(ts) * 1000 : null;
  const since = Math.floor((now - 90 * 86_400_000) / 1000);
  const n = run(["rev-list", "--count", "--since", String(since), "HEAD"]);
  const commits90d = /^\d+$/.test(n) ? Number(n) : 0;
  return { lastCommitAt, commits90d };
}

export function createProjectStore(db: Database.Database, now = () => Date.now()) {
  ensureProjectTables(db);
  const row = (r: any): Project => ({
    id: r.id, name: r.name, description: r.description ?? null, status: r.status,
    next_step: r.next_step ?? null, repo: r.repo ?? null, local_path: r.local_path ?? null,
    last_updated: r.last_updated ?? null, created_at: String(r.created_at),
  });
  const getStmt = db.prepare(`SELECT * FROM projects WHERE id = ?`);
  const listStmt = db.prepare(`SELECT * FROM projects WHERE (? = 'all') OR (? = 'open' AND status != 'deleted') OR (status = ?) ORDER BY name COLLATE NOCASE`);
  return {
    get(id: string) { const r = getStmt.get(id); return r ? row(r) : null; },
    list(status: ProjectStatus | "all" | "open" = "open") {
      const key = status === "all" || status === "open" ? status : status;
      return (listStmt.all(status === "all" ? "all" : status === "open" ? "open" : "", status === "open" ? "open" : "", key) as any[]).map(row);
    },
    counts() {
      const rows = db.prepare(`SELECT status, count(*) AS n FROM projects GROUP BY status`).all() as { status: string; n: number }[];
      const out: Record<string, number> = { total: 0, open: 0 };
      for (const s of PROJECT_STATUSES) out[s] = 0;
      for (const r of rows) { out[r.status] = r.n; out.total += r.n; if (r.status !== "deleted") out.open += r.n; }
      return out as Record<ProjectStatus | "total" | "open", number>;
    },
    add(input: { name: string; description?: string | null; status?: ProjectStatus; next_step?: string | null; repo?: string | null; local_path?: string | null }) {
      const p: Project = {
        id: randomUUID(), name: input.name.trim(), description: input.description ?? null,
        status: input.status ?? "unknown", next_step: input.next_step ?? null, repo: input.repo ?? null,
        local_path: input.local_path ?? null, last_updated: now(), created_at: new Date(now()).toISOString().slice(0, 19).replace("T", " "),
      };
      db.prepare(`INSERT INTO projects (id, name, description, status, next_step, repo, local_path, last_updated, created_at)
        VALUES (@id, @name, @description, @status, @next_step, @repo, @local_path, @last_updated, @created_at)`).run(p);
      return p;
    },
    update(id: string, patch: Partial<Pick<Project, "name" | "description" | "status" | "next_step" | "repo" | "local_path">>) {
      const cur = this.get(id); if (!cur) return null;
      const next: Project = { ...cur, last_updated: now() };
      for (const [k, v] of Object.entries(patch) as [keyof typeof patch, (typeof patch)[keyof typeof patch]][]) {
        if (v !== undefined) (next as any)[k] = v;
      }
      db.prepare(`UPDATE projects SET name=@name, description=@description, status=@status, next_step=@next_step, repo=@repo, local_path=@local_path, last_updated=@last_updated WHERE id=@id`).run(next);
      return this.get(id);
    },
  };
}

export type ProjectStore = ReturnType<typeof createProjectStore>;

export type ProjectView = Project & {
  lastCommitAt: number | null;
  commits90d: number;
  ideaCount: number;
  activity: number;
  recency: { source: "git" | "edit" | "none"; at: number | null; days: number | null; tone: "cyan" | "amber" | "red" | "muted" };
};

export function recencyOf(at: number | null, now: number): ProjectView["recency"] & { days: number | null; tone: ProjectView["recency"]["tone"] } {
  if (at == null) return { source: "none", at: null, days: null, tone: "muted" };
  const days = Math.max(0, (now - at) / 86_400_000);
  const tone = days > 30 ? "red" : days > 7 ? "amber" : "cyan";
  return { source: "none", at, days: Math.floor(days), tone };
}

export function viewProject(p: Project, opts: { now?: number; ideaCount?: number; git?: { lastCommitAt: number | null; commits90d: number } | null } = {}): ProjectView {
  const now = opts.now ?? Date.now();
  const git = opts.git === undefined ? gitActivity(p.local_path, now) : opts.git;
  const lastCommitAt = git?.lastCommitAt ?? null;
  const commits90d = git?.commits90d ?? 0;
  const ideaCount = opts.ideaCount ?? 0;
  const activity = ideaCount + commits90d;
  let source: ProjectView["recency"]["source"] = "none";
  let at: number | null = null;
  if (lastCommitAt != null) { source = "git"; at = lastCommitAt; }
  else if (p.last_updated != null) { source = "edit"; at = p.last_updated; }
  const r = recencyOf(at, now);
  return { ...p, lastCommitAt, commits90d, ideaCount, activity, recency: { ...r, source } };
}

export function ideaCountsByProject(db: Database.Database): Map<string, number> {
  const m = new Map<string, number>();
  try {
    for (const r of db.prepare(`SELECT project_id AS id, count(*) AS n FROM ideas WHERE project_id IS NOT NULL GROUP BY project_id`).all() as { id: string; n: number }[]) m.set(r.id, r.n);
  } catch { /* ideas table always exists in this app; ignore if a bare test DB omitted it */ }
  return m;
}
