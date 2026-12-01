// Project updates from bots (M3 server side): additive idempotent project_updates schema, append-only idempotent
// POST /projects/updates, GET /projects/context, projects rows never modified. Runs on a BRAIN_DB copy only.
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-project-updates.ts
import "dotenv/config";
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL;
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const one = (sql: string, ...a: unknown[]) => db.prepare(sql).pluck().get(...a) as any;
const otherSchemas = () => (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT IN ('project_updates','idea_sources','project_status_suggestions','idea_reviews','idea_promotions') ORDER BY name`).all() as any[]).map(r => `${r.name}:${r.sql}`).join("\n");

const U = await import("./project-updates.js");
const pre = U.projectUpdateState(db);
U.ensureProjectUpdateTables(db); U.ensureProjectUpdateTables(db);
const sql1 = one(`SELECT sql FROM sqlite_master WHERE name='project_updates'`) as string;
check("project_updates created iff missing; repeat runs are no-ops", /CREATE TABLE project_updates/.test(sql1) && U.projectUpdateState(db).table, { before: pre });
check("index project_updates_project_created exists", !!one(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='project_updates_project_created'`));

const { app } = await import("./server.js"); await app.ready();
const schemasAfterStart = otherSchemas();
const projectsSnapshot = () => JSON.stringify(db.prepare(`SELECT * FROM projects ORDER BY id`).all());
const snap0 = projectsSnapshot();
const J = { "content-type": "application/json" };
const proj = db.prepare(`SELECT id, name FROM projects WHERE status != 'deleted' ORDER BY name LIMIT 1`).get() as { id: string; name: string };
const body = { project: proj.name.toUpperCase(), summary: "TEST: finished the overlay settings screen; Play listing pending.", status: "testing", nextStep: "Upload the Play listing screenshots", waitingOn: "Richard: approve the store copy", sourceBot: "bailey", conversationRef: "test-conv-p1", externalKey: "bailey:test-conv-p1:progress-1" };

let res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: body });
const u1 = res.json();
check("POST /projects/updates: 201, resolves the project by case-insensitive name", res.statusCode === 201 && u1.created === true && u1.project?.id === proj.id && u1.update.nextStep === body.nextStep, res.statusCode);
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { ...body, summary: "TEST changed on retry" } });
check("repeat externalKey: 200, created=false, original kept", res.statusCode === 200 && res.json().created === false && res.json().update.id === u1.update.id && res.json().update.summary === body.summary && one(`SELECT count(*) FROM project_updates WHERE external_key = ?`, body.externalKey) === 1, res.statusCode);
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { ...body, project: "No Such Project", externalKey: "bailey:t:nope" } });
check("unknown project: 404 with the list of project names, nothing stored", res.statusCode === 404 && Array.isArray(res.json().projects) && res.json().projects.includes(proj.name) && one(`SELECT count(*) FROM project_updates WHERE external_key='bailey:t:nope'`) === 0, res.statusCode);
for (const [name, p] of [["status 'deleted'", { ...body, status: "deleted", externalKey: "bailey:t:del" }], ["missing summary", { ...body, summary: undefined, externalKey: "bailey:t:ns" }], ["key with a space", { ...body, externalKey: "a b c" }], ["extra field", { ...body, externalKey: "bailey:t:x", apply: true }]] as const) {
  res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: p as any });
  check(`400 on ${name}`, res.statusCode === 400, res.statusCode);
}
res = await app.inject({ method: "POST", url: "/projects/updates", remoteAddress: "100.64.1.2", headers: J, payload: { ...body, externalKey: "bailey:t:tail" } });
check("tailnet without a device token: 401, nothing stored", res.statusCode === 401 && one(`SELECT count(*) FROM project_updates WHERE external_key='bailey:t:tail'`) === 0, res.statusCode);
// a later update with only a summary: reported next step / waiting-on stay from the earlier one
await new Promise(r => setTimeout(r, 5));
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: proj.id, summary: "TEST: talked through Roku port.", sourceBot: "bailey", externalKey: "bailey:test-conv-p2:progress-2" } });
check("second update by project id: 201", res.statusCode === 201, res.statusCode);
check("projects table rows never modified by updates", projectsSnapshot() === snap0);

res = await app.inject({ method: "GET", url: `/projects/context?project=${encodeURIComponent(proj.name.toLowerCase())}` });
const ctx = res.json();
check("GET /projects/context: 200 with project, newest update first", res.statusCode === 200 && ctx.project?.id === proj.id && ctx.updates?.length === 2 && ctx.updates[0].summary === "TEST: talked through Roku port.", res.statusCode);
check("context: reported next step / waiting-on / status come from the latest update that set them", ctx.reported?.nextStep?.value === body.nextStep && ctx.reported?.waitingOn?.value === body.waitingOn && ctx.reported?.status?.value === "testing" && ctx.reported.nextStep.by === "bailey");
check("context: project's own nextStep is shown unchanged alongside", ctx.project.nextStep === (one(`SELECT next_step FROM projects WHERE id = ?`, proj.id) ?? null) && typeof ctx.lastActivityAt === "number");
check("context: ideas array present", Array.isArray(ctx.ideas));
res = await app.inject({ method: "GET", url: "/projects/context?project=nope-nope" });
check("context: unknown project 404", res.statusCode === 404, res.statusCode);
res = await app.inject({ method: "GET", url: "/projects/context" });
check("context: missing project param 400", res.statusCode === 400, res.statusCode);
res = await app.inject({ method: "GET", url: `/projects/context?project=${encodeURIComponent(proj.name)}`, remoteAddress: "100.64.1.2" });
check("context: tailnet without a device token 401", res.statusCode === 401, res.statusCode);
// ---------- status suggestions: bots suggest, Richard approves ----------
const statusOf = (id: string) => one(`SELECT status FROM projects WHERE id = ?`, id) as string;
const pick = (cur: string) => (cur === "blocked" ? "active" : "blocked");
const ps = db.prepare(`SELECT id, name FROM projects WHERE status != 'deleted' ORDER BY name`).all() as { id: string; name: string }[];
const [pa, pb, pc] = [ps[0]!, ps[1]!, ps[2]!];
const curA = statusOf(pa.id);
const snapS = projectsSnapshot();
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: pa.id, summary: "TEST: looks blocked on review", status: pick(curA), sourceBot: "company-man", externalKey: "cm:t:sg-a" } });
const sgA = res.json().statusSuggestion;
check("update with a different status -> pending suggestion; project row unchanged", res.statusCode === 201 && sgA?.status === "pending" && sgA.fromStatus === curA && sgA.proposedStatus === pick(curA) && projectsSnapshot() === snapS, sgA);
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: pa.id, summary: "x", status: pick(curA), sourceBot: "company-man", externalKey: "cm:t:sg-a" } });
check("repeat update key -> same suggestion, no second row", res.statusCode === 200 && res.json().statusSuggestion?.id === sgA.id && one(`SELECT count(*) FROM project_status_suggestions WHERE external_key = 'cm:t:sg-a#status'`) === 1);
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: pb.id, summary: "TEST: same status", status: statusOf(pb.id) === "deleted" ? "active" : statusOf(pb.id), sourceBot: "bailey", externalKey: "cm:t:sg-same" } });
check("update reporting the current status -> no suggestion", res.statusCode === 201 && res.json().statusSuggestion === null);
res = await app.inject({ method: "GET", url: "/projects/status-suggestions" });
check("GET /projects/status-suggestions lists the pending one with project name", res.statusCode === 200 && res.json().suggestions.some((x: any) => x.id === sgA.id && x.project === pa.name));
res = await app.inject({ method: "POST", url: `/projects/status-suggestions/${sgA.id}/approve`, remoteAddress: "100.64.1.2", headers: J, payload: {} });
check("approve from tailnet without a token: 401, nothing applied", res.statusCode === 401 && statusOf(pa.id) === curA, res.statusCode);
res = await app.inject({ method: "POST", url: `/projects/status-suggestions/${sgA.id}/approve`, headers: J, payload: { note: "yes" } });
check("approve -> 200, applied, project status changed to the proposal", res.statusCode === 200 && res.json().applied === true && statusOf(pa.id) === pick(curA) && res.json().suggestion.status === "approved", res.statusCode);
res = await app.inject({ method: "POST", url: `/projects/status-suggestions/${sgA.id}/reject`, headers: J, payload: {} });
check("reject after approve -> 409, stays approved", res.statusCode === 409 && statusOf(pa.id) === pick(curA), res.statusCode);
// stale: Richard changes the project himself after the suggestion
const curC = statusOf(pc.id);
res = await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: pc.id, summary: "TEST stale", status: pick(curC), sourceBot: "company-man", externalKey: "cm:t:sg-c" } });
const sgC = res.json().statusSuggestion;
res = await app.inject({ method: "PATCH", url: `/projects/${pc.id}`, headers: J, payload: { status: "paused" } });
const afterPatch = statusOf(pc.id);
res = await app.inject({ method: "POST", url: `/projects/status-suggestions/${sgC.id}/approve`, headers: J, payload: {} });
check("approve after Richard changed the project -> 409 stale, his newer status kept, suggestion still pending", res.statusCode === 409 && statusOf(pc.id) === afterPatch && one(`SELECT status FROM project_status_suggestions WHERE id = ?`, sgC.id) === "pending", res.statusCode);
res = await app.inject({ method: "POST", url: `/projects/status-suggestions/${sgC.id}/reject`, headers: J, payload: { note: "already handled" } });
check("reject -> 200, project unchanged", res.statusCode === 200 && res.json().applied === false && statusOf(pc.id) === afterPatch, res.statusCode);
res = await app.inject({ method: "POST", url: `/projects/status-suggestions/nope/approve`, headers: J, payload: {} });
check("approve unknown suggestion -> 404", res.statusCode === 404, res.statusCode);
res = await app.inject({ method: "GET", url: "/projects/status-suggestions?status=bogus" });
check("list with bad status -> 400", res.statusCode === 400, res.statusCode);

res = await app.inject({ method: "GET", url: "/projects" });
check("GET /projects still works", res.statusCode === 200 && Array.isArray(res.json().projects));
check("no other table schema changed", otherSchemas() === schemasAfterStart && one(`SELECT sql FROM sqlite_master WHERE name='project_updates'`) === sql1);
await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
