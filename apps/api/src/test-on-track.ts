// "Keep me on track" briefing (M4 server side): read-only aggregation of tasks, bot ideas, waiting-on, stalled projects,
// stuck/parked ideas and approvals. Runs on a BRAIN_DB copy only; fixtures are written to the copy, the briefing writes nothing.
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-on-track.ts
import "dotenv/config";
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL; delete process.env.AUTO_EVALUATE; delete process.env.AUTO_RESEARCH;
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const one = (sql: string, ...a: unknown[]) => db.prepare(sql).pluck().get(...a) as any;

const { app } = await import("./server.js"); await app.ready();
const J = { "content-type": "application/json" };
// fixtures (copy only)
let res = await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: { title: "TEST on-track bot idea", content: "c", sourceBot: "bailey", externalKey: "bailey:t-ot:idea-1" } });
const botIdea = res.json().idea;
const active = db.prepare(`SELECT id, name FROM projects WHERE status IN ('active','testing','blocked') ORDER BY name`).all() as { id: string; name: string }[];
check("fixture: copy has at least two active/testing/blocked projects", active.length >= 2, active.length);
const [fresh, quiet] = [active[0]!, active[1]!];
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: fresh.id, summary: "TEST progress", waitingOn: "Richard: pick a launch date", sourceBot: "bailey", externalKey: "bailey:t-ot:upd-1" } });
check("fixture: project update stored", res.statusCode === 201, res.statusCode);
db.prepare(`INSERT INTO ideas (id, title, content, origin, depth, created_at) VALUES ('t-ot-stuck', 'TEST stuck idea', 'c', 'user', 0, '2026-10-01 00:00:00')`).run();
db.prepare(`INSERT INTO jobs (id, type, payload, status, run_after) VALUES ('t-ot-job', 'expand_idea', '{"ideaId":"t-ot-stuck"}', 'failed', 1)`).run();

const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).pluck().all() as string[]);
const fingerprint = () => tables.map(t => `${t}:${one(`SELECT count(*) FROM "${t}"`)}`).join(",") + "|" + JSON.stringify(db.prepare(`SELECT * FROM projects ORDER BY id`).all());
const fp0 = fingerprint();

const { onTrackBriefing } = await import("./on-track.js");
const b = onTrackBriefing(db, { git: () => null });
check("botIdeas: today's bot idea listed, not yet ready", b.botIdeas.some(i => i.id === botIdea.id && i.ready === false && i.sourceBot === "bailey"));
check("waitingOn: latest bot-reported waiting-on for the project", b.waitingOn.some(w => w.projectId === fresh.id && w.waitingOn === "Richard: pick a launch date" && w.by === "bailey"));
check("stalledProjects: a project with a fresh update is not stalled", !b.stalledProjects.some(p => p.id === fresh.id));
check("stalledProjects: an active project with no update/edit/commit in 14 days is stalled", b.stalledProjects.some(p => p.id === quiet.id) || (one(`SELECT last_updated FROM projects WHERE id = ?`, quiet.id) ?? 0) > Date.now() - 14 * 86_400_000);
check("stuckIdeas: root idea whose only expansion failed is listed", b.stuckIdeas.some(i => i.id === "t-ot-stuck" && i.status === "failed"));
check("stuckIdeas: completed expansions are not listed", !b.stuckIdeas.some(i => one(`SELECT count(*) FROM jobs WHERE type='expand_idea' AND status='completed' AND json_extract(payload,'$.ideaId') = ?`, i.id) > 0));
check("parkedIdeas: old root ideas with no project, at most 5", b.parkedIdeas.length <= 5 && b.parkedIdeas.every((i: any) => one(`SELECT project_id FROM ideas WHERE id = ?`, i.id) === null));
check("approvalsPending matches the table", b.approvalsPending === (one(`SELECT count(*) FROM sqlite_master WHERE name='approvals'`) ? one(`SELECT count(*) FROM approvals WHERE status='pending'`) : 0));
check("text mentions bot ideas, waiting-on and stuck ideas", /from your bots/.test(b.text) && /waiting on you/.test(b.text) && /stuck in expansion/.test(b.text), b.text);
const later = onTrackBriefing(db, { git: () => null, now: Date.now() + 30 * 86_400_000 });
check("30 days later: the fresh project is stalled too and today's bot idea is no longer 'new'", later.stalledProjects.some(p => p.id === fresh.id) && !later.botIdeas.some(i => i.id === botIdea.id));
check("git activity counts as activity (stub: commit just now -> quiet project not stalled)", !onTrackBriefing(db, { git: () => ({ lastCommitAt: Date.now() }) }).stalledProjects.some(p => p.id === quiet.id));

res = await app.inject({ method: "GET", url: "/briefing/on-track" });
check("GET /briefing/on-track: 200 with text and sections", res.statusCode === 200 && typeof res.json().text === "string" && Array.isArray(res.json().stalledProjects) && res.json().staleDays === 14 && res.headers["cache-control"] === "no-store", res.statusCode);
res = await app.inject({ method: "GET", url: "/briefing/on-track?staleDays=30" });
check("staleDays=30 honoured", res.statusCode === 200 && res.json().staleDays === 30);
for (const q of ["staleDays=2", "staleDays=91", "x=1"]) { res = await app.inject({ method: "GET", url: `/briefing/on-track?${q}` }); check(`400 on ${q}`, res.statusCode === 400, res.statusCode); }
res = await app.inject({ method: "GET", url: "/briefing/on-track", remoteAddress: "100.64.1.2" });
check("tailnet without a device token: 401", res.statusCode === 401, res.statusCode);
check("briefing is read-only: every table's row count and the projects rows unchanged", fingerprint() === fp0);
await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
