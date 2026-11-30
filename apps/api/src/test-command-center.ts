// Command Center + projects: additive schema, idempotent seed, read-only aggregate, routes, dashboard wiring.
// Runs on a BRAIN_DB copy; never writes the live DB; no device; calendar env cleared so tests do not fetch.
import "dotenv/config";
import { realpathSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL;
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };

const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const tableSql = (name: string) => (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).pluck().get(name) as string | undefined) ?? "";
const ideasBefore = db.prepare(`SELECT count(*) FROM ideas`).pluck().get();
const tasksBefore = db.prepare(`SELECT count(*) FROM tasks`).pluck().get() as number;
const memoriesBefore = db.prepare(`SELECT count(*) FROM memories`).pluck().get();
const projectsSqlBefore = tableSql("projects");
const ideaSqlBefore = tableSql("ideas");
const taskSqlBefore = tableSql("tasks");

const P = await import("./projects.js");
P.ensureProjectTables(db); P.ensureProjectTables(db);
check("ensureProjectTables is idempotent and only adds columns", tableSql("ideas") === ideaSqlBefore && tableSql("tasks") === taskSqlBefore && /next_step/.test(tableSql("projects")) && /last_updated/.test(tableSql("projects")));
const s1 = P.seedProjects(db); const s2 = P.seedProjects(db);
const store = P.createProjectStore(db);
const seededNames = P.defaultSeed().map(x => x.name);
const byName = store.list("all").filter(p => seededNames.includes(p.name));
check("seed inserts each named project once and is idempotent", s2.inserted === 0 && byName.length === seededNames.length && new Set(byName.map(p => p.name)).size === seededNames.length, { first: s1.inserted, second: s2.inserted, have: byName.length });

const android = store.list("open").find(p => p.name === "Command Center Android app");
check("Command Center Android app is planned with the Dec 1 next step", !!android && android.status === "planned" && android.next_step === "Start Tue Dec 1: Android app showing this dashboard + live voice chat with any bot", android ? { status: android.status, next: android.next_step } : "missing");
const second = store.list("open").find(p => p.name === "Second Brain");
check("Second Brain is active; Chicken Tndr is testing; AIPI is paused", second?.status === "active" && store.list("open").find(p => p.name === "Chicken Tndr")?.status === "testing" && store.list("open").find(p => p.name === "AIPI voice cube")?.status === "paused");
check("unknown used where we have no status fact", store.list("open").some(p => p.name === "LinkedIn brand refresh" && p.status === "unknown"));
// seed must not overwrite an edit
store.update(android!.id, { status: "active", next_step: "already started" });
P.seedProjects(db);
check("re-seed does not overwrite edits", store.get(android!.id)?.status === "active" && store.get(android!.id)?.next_step === "already started");
store.update(android!.id, { status: "planned", next_step: "Start Tue Dec 1: Android app showing this dashboard + live voice chat with any bot" });

// git activity against a throwaway repo (not the live second-brain checkout)
const gitDir = mkdtempSync(join(tmpdir(), "sb-proj-git-"));
execFileSync("git", ["-c", "init.defaultBranch=main", "init"], { cwd: gitDir, stdio: "ignore" });
execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--allow-empty", "-m", "seed"], { cwd: gitDir, stdio: "ignore" });
const git = P.gitActivity(gitDir);
check("gitActivity reads last commit and 90-day count from a local repo", !!git && git.lastCommitAt != null && git.lastCommitAt > 0 && git.commits90d >= 1, git);
check("gitActivity is null for a missing path", P.gitActivity(join(gitDir, "nope")) === null);
rmSync(gitDir, { recursive: true, force: true });

const { createTaskStore } = await import("./tasks.js");

const U = await import("./usage.js");
U.ensureUsageTables(db); U.ensureUsageTables(db);
check("usage_snapshots created iff missing (additive)", /usage_snapshots/.test(String(db.prepare(`SELECT name FROM sqlite_master WHERE name='usage_snapshots'`).pluck().get())));
const u1 = U.seedUsageSnapshot(db); const u2 = U.seedUsageSnapshot(db);
const latest = U.createUsageStore(db).latest();
check("usage seed is the 97.7% snapshot, once", (u1.inserted === true || u1.inserted === false) && u2.inserted === false && latest?.percent_used === 97.7 && latest.resets_at === "2026-11-30T14:05:00-06:00" && latest.extra_credits_usd === 0 && latest.source === "Grok Bot usage report" && latest.as_of === Date.parse("2026-11-29T19:26:00-06:00"), latest && { pct: latest.percent_used, as_of: latest.as_of, inserted: [u1.inserted, u2.inserted] });
const uv = U.viewUsage(latest, Date.parse("2026-11-29T19:26:00-06:00"));
check("usage tone is red above 95%", !!uv && uv.tone === "red" && uv.extraCreditsUsd === 0, uv && uv.tone);
const C = await import("./command-center.js");
const t1 = C.seedCommandCenterTask(db); const t2 = C.seedCommandCenterTask(db);
check("task seed uses the store and is idempotent", t2.inserted === false && createTaskStore(db).list("all").filter(t => t.title === C.COMMAND_CENTER_APP_TASK.title).length === 1, { first: t1.inserted, second: t2.inserted });

const tasks = createTaskStore(db);
const seededTask = tasks.list("open").find(t => t.title === C.COMMAND_CENTER_APP_TASK.title);
check("seeded task is due 2026-12-01", !!seededTask && seededTask.due_date === "2026-12-01" && seededTask.notes === C.COMMAND_CENTER_APP_TASK.notes, seededTask ? { due: seededTask.due_date, source: seededTask.source } : "missing");

const host = C.hostMetrics();
check("host metrics are real os numbers", host.cpu.cores >= 1 && host.memory.totalBytes > 0 && host.cpu.loadPct >= 0 && host.memory.usedPct >= 0 && host.memory.usedPct <= 100);

// fixture calendar (no network)
const ICS = ["BEGIN:VCALENDAR", "VERSION:2.0",
  "BEGIN:VEVENT", "UID:t1", "DTSTART;TZID=America/Chicago:20261129T150000", "DTEND;TZID=America/Chicago:20261129T160000", "SUMMARY:Dentist", "END:VEVENT",
  "BEGIN:VEVENT", "UID:t2", "DTSTART;VALUE=DATE:20261130", "DTEND;VALUE=DATE:20261201", "SUMMARY:Trip", "END:VEVENT",
  "END:VCALENDAR", ""].join("\r\n");
const calDir = mkdtempSync(join(tmpdir(), "sb-cc-cal-"));
const { createCalendar } = await import("./calendar.js");
const fakeCal = createCalendar({ source: async () => ICS, cacheFile: join(calDir, "c.ics"), now: () => Date.now() });
const built = await C.buildCommandCenter(db, { calendar: fakeCal, now: new Date("2026-11-29T18:00:00-06:00") });
check("fixture calendar: today and tomorrow from ICS, no URL fields", built.calendar.configured && built.calendar.today.some(e => e.title === "Dentist") && built.calendar.tomorrow.some(e => e.title === "Trip" && e.allDay) && !JSON.stringify(built.calendar).includes("BEGIN:VCALENDAR"));
check("city towers are projects, including Command Center Android app", built.city.every(t => t.kind === "project") && built.city.some(t => t.name === "Command Center Android app" && t.status === "planned"));
const androidTower = built.city.find(t => t.name === "Command Center Android app");
const linkedinTower = built.city.find(t => t.name === "LinkedIn brand refresh");
check("Android app tower has honest zero activity (no repo, no linked ideas)", !!androidTower && androidTower.activity === 0, androidTower);
check("untouched project with no git date is muted, not a fake recency color", !!linkedinTower && linkedinTower.recency.tone === "muted" && linkedinTower.recency.source === "none", linkedinTower && linkedinTower.recency);

check("feed includes the seeded task and memories/conversations when present", built.feed.some(f => f.kind === "task_created" && f.title === C.COMMAND_CENTER_APP_TASK.title) && built.counts.memories === memoriesBefore && built.counts.ideas === ideasBefore);
check("neural core lists skills from the DB (or honest empty)", Array.isArray(built.skills) && (built.skills.length === 0 || built.skills.every(s => s.id && s.title && s.status)));

const { app } = await import("./server.js"); await app.ready();
let res = await app.inject({ method: "GET", url: "/command-center" });
const body = res.body; const cc = res.json();
check("GET /command-center 200 + no-store", res.statusCode === 200 && res.headers["cache-control"] === "no-store", `${res.statusCode} ${String(res.body).slice(0, 200)}`);
check("GET /command-center has counts, feed, skills, host, city, calendar, usage", res.statusCode === 200 && ["counts", "feed", "skills", "host", "city", "calendar", "projects", "today", "usage"].every(k => k in cc));
check("unconfigured calendar is honest (no fake events)", res.statusCode === 200 && cc.calendar?.configured === false && cc.calendar.today.length === 0 && cc.calendar.tomorrow.length === 0, res.statusCode === 200 ? cc.calendar : String(res.body).slice(0, 200));
check("GET /command-center includes the seeded credits snapshot", res.statusCode === 200 && cc.usage && cc.usage.percentUsed === 97.7 && cc.usage.tone === "red" && cc.usage.extraCreditsUsd === 0 && cc.usage.resetsAt === "2026-11-30T14:05:00-06:00" && /shared with Richard's other apps/.test(cc.usage.note || ""), cc.usage);
res = await app.inject({ method: "POST", url: "/usage-snapshot", payload: { percent_used: 81.5, resets_at: "2026-11-30T14:05:00-06:00", extra_credits_usd: 5, source: "test" } });
check("POST /usage-snapshot 201 becomes the latest", res.statusCode === 201 && res.json().snapshot.percentUsed === 81.5 && res.json().snapshot.tone === "amber" && (await app.inject({ method: "GET", url: "/command-center" })).json().usage.percentUsed === 81.5);
res = await app.inject({ method: "POST", url: "/usage-snapshot", payload: { percent_used: -1, resets_at: "nope", extra_credits_usd: 0, source: "x" } });
check("POST /usage-snapshot invalid 400", res.statusCode === 400);
res = await app.inject({ method: "POST", url: "/usage-snapshot", payload: { percent_used: 10, resets_at: "2026-12-07T14:05:00-06:00", extra_credits_usd: 0, source: "x" }, headers: { origin: "https://evil.example" } });
check("cross-site POST /usage-snapshot blocked", res.statusCode === 403);


const url = process.env.GOOGLE_FAMILY_ICS_URL; // may be unset (we deleted it)
check("no calendar URL or VOICE_TOKEN in the body", !/calendar\.google\.com|private-[a-z0-9]+|https?:\/\//i.test(JSON.stringify(cc.calendar)) && !/VOICE_TOKEN/.test(body) && !(process.env.VOICE_TOKEN && body.includes(process.env.VOICE_TOKEN)));
check("GET /command-center/host 200", (await app.inject({ method: "GET", url: "/command-center/host" })).statusCode === 200);

res = await app.inject({ method: "GET", url: "/projects" });
check("GET /projects lists seeded rows", res.statusCode === 200 && res.json().projects.some((p: any) => p.name === "SportsOverlay Flutter"));
res = await app.inject({ method: "POST", url: "/projects", payload: { name: "Temp test project", status: "unknown" } });
const created = res.json().project;
check("POST /projects 201", res.statusCode === 201 && created?.name === "Temp test project");
res = await app.inject({ method: "PATCH", url: `/projects/${created.id}`, payload: { status: "paused", nextStep: "wait" } });
check("PATCH /projects status and next step", res.statusCode === 200 && res.json().project.status === "paused" && res.json().project.nextStep === "wait");
res = await app.inject({ method: "PATCH", url: `/projects/${created.id}`, payload: { status: "deleted" } });
check("PATCH soft delete hides the row from the default list", res.statusCode === 200 && !(await app.inject({ method: "GET", url: "/projects" })).json().projects.some((p: any) => p.id === created.id)
  && (await app.inject({ method: "GET", url: "/projects?status=deleted" })).json().projects.some((p: any) => p.id === created.id));
res = await app.inject({ method: "POST", url: "/projects", payload: { name: "" } });
check("POST empty name 400", res.statusCode === 400);
res = await app.inject({ method: "PATCH", url: "/projects/nope", payload: { status: "active" } });
check("PATCH unknown 404", res.statusCode === 404);
res = await app.inject({ method: "PATCH", url: `/projects/${created.id}`, payload: { status: "active" }, headers: { origin: "https://evil.example" } });
check("cross-site PATCH /projects blocked", res.statusCode === 403);

// Prove the matching task can also be created through POST /tasks (same store): soft-delete the seed, POST it back.
const open = await app.inject({ method: "GET", url: "/tasks?status=open" });
const existing = open.json().tasks.find((t: any) => t.title === C.COMMAND_CENTER_APP_TASK.title);
check("GET /tasks includes the seeded Dec 1 task", !!existing && existing.due === "2026-12-01");
await app.inject({ method: "PATCH", url: `/tasks/${existing.id}`, payload: { status: "deleted" } });
res = await app.inject({ method: "POST", url: "/tasks", payload: { title: C.COMMAND_CENTER_APP_TASK.title, due: "2026-12-01", notes: C.COMMAND_CENTER_APP_TASK.notes } });
check("POST /tasks recreates the Command Center Android app task due 2026-12-01", res.statusCode === 201 && res.json().task.due === "2026-12-01" && res.json().task.title === C.COMMAND_CENTER_APP_TASK.title);
C.seedCommandCenterTask(db);
check("task seed will not duplicate after POST /tasks", createTaskStore(db).list("all").filter(t => t.title === C.COMMAND_CENTER_APP_TASK.title).length === 1);

const html = await app.inject({ method: "GET", url: "/" });
const js = await app.inject({ method: "GET", url: "/dashboard/app.js" });
const css = await app.inject({ method: "GET", url: "/dashboard/styles.css" });
check("dashboard: Command nav, #/command route, GET /command-center, no innerHTML", html.body.includes('href="#/command"') && js.body.includes("async function commandCenterPage()") && js.body.includes('"/command-center"') && !js.body.includes("innerHTML"));
check("dashboard: Credits tile + gauge", js.body.includes("function ccCreditsTile") && css.body.includes("cc-gauge"));
check("dashboard CSS scopes the dark theme to body.command-center", css.body.includes("body.command-center") && css.body.includes("cc-tower"));

check("ideas and memories counts unchanged (task/project rows are additive only)", db.prepare(`SELECT count(*) FROM ideas`).pluck().get() === ideasBefore && db.prepare(`SELECT count(*) FROM memories`).pluck().get() === memoriesBefore);
check("projects and tasks schema were not replaced", tableSql("projects").includes("name") && tableSql("tasks") === taskSqlBefore && tableSql("ideas") === ideaSqlBefore);

await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
