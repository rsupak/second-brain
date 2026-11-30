// M3 approvals queue: additive idempotent schema, conditional decisions (pending only), routes, auth, dashboard wiring.
// Runs on a BRAIN_DB copy; never writes the live DB; no network, no models, nothing is executed.
// Usage: sqlite3 data/brain.sqlite ".backup /tmp/brain-approvals.sqlite" && BRAIN_DB=/tmp/brain-approvals.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-approvals.ts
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
const tableSql = (name: string) => (db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`).pluck().get(name) as string | undefined) ?? "";
const otherTables = () => (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name != 'approvals' ORDER BY name`).all() as { name: string; sql: string }[]).map(r => `${r.name}:${r.sql}`).join("\n");
const ideasBefore = db.prepare(`SELECT count(*) FROM ideas`).pluck().get();
const memoriesBefore = db.prepare(`SELECT count(*) FROM memories`).pluck().get();
const tasksBefore = (() => { try { return db.prepare(`SELECT count(*) FROM tasks`).pluck().get(); } catch { return null; } })();
const othersBefore = otherTables();

const A = await import("./approvals.js");
const preState = A.approvalState(db);
A.ensureApprovalTables(db); A.ensureApprovalTables(db); A.ensureApprovalTables(db);
const sql1 = tableSql("approvals");
check("approvals table created iff missing (CREATE TABLE IF NOT EXISTS), repeat runs are no-ops", /CREATE TABLE approvals/.test(sql1) && A.approvalState(db).table === true, { before: preState });
const rowsBefore = A.approvalState(db).rows;
check("index approvals_status_created exists", !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='approvals_status_created'`).get());
check("no other table's schema changed", otherTables() === othersBefore);

// existing rows survive a re-run of the migration
let fixedNow = 1_800_000_000_000;
const store = A.createApprovalStore(db, () => fixedNow);
const a1 = store.add({ kind: "message", title: "TEST draft for QA Engineer", detail: "Two tests failed. Send this summary?", source: "test-approvals", proposedBy: "bailey" });
A.ensureApprovalTables(db);
check("re-running the migration keeps existing rows", store.get(a1.id)?.title === "TEST draft for QA Engineer" && A.approvalState(db).rows === rowsBefore + 1);
check("new item starts pending with no decision", a1.status === "pending" && a1.decided_at === null && store.get(a1.id)?.status === "pending");
let bad = false; try { db.prepare(`INSERT INTO approvals (id, kind, title, proposed_by, status, created_at) VALUES ('x-bad', 'message', 't', 'b', 'executed', 1)`).run(); } catch { bad = true; }
check("CHECK constraint refuses statuses other than pending/approved/rejected", bad);

fixedNow += 1000;
const d1 = store.decide(a1.id, "approved", "richard", "ok");
check("approve a pending item records the decision", d1.ok && d1.approval.status === "approved" && d1.approval.decided_at === fixedNow && d1.approval.decided_by === "richard");
fixedNow += 1000;
const d2 = store.decide(a1.id, "rejected", "richard");
const after = store.get(a1.id)!;
check("a later reject cannot overwrite an approved item (conditional on status='pending')", !d2.ok && d2.reason === "not_pending" && after.status === "approved" && after.decided_at === fixedNow - 1000 && after.decision_note === "ok");
const d3 = store.decide(a1.id, "approved", "richard", "again");
check("re-approving does not rewrite decided_at or the note", !d3.ok && store.get(a1.id)!.decided_at === fixedNow - 1000 && store.get(a1.id)!.decision_note === "ok");
check("unknown id is not_found", (() => { const r = store.decide("nope-404", "approved", "richard"); return !r.ok && r.reason === "not_found"; })());

// routes through the real server (same guards as every other route)
const { app } = await import("./server.js"); await app.ready();
const SAME = { origin: "http://127.0.0.1:3333", "sec-fetch-site": "same-origin", "content-type": "application/json" };
let res = await app.inject({ method: "POST", url: "/approvals", headers: SAME, payload: { kind: "local_action", title: "TEST run Gradle unit tests", detail: "Not executed.", source: "test", proposedBy: "bailey" } });
const created = res.json().approval;
check("POST /approvals 201 creates a pending item", res.statusCode === 201 && created?.status === "pending" && created?.kind === "local_action", res.statusCode);
res = await app.inject({ method: "POST", url: "/approvals", headers: SAME, payload: { kind: "launch_missiles", title: "x", proposedBy: "bailey" } });
check("POST /approvals 400 on unknown kind", res.statusCode === 400, res.statusCode);
res = await app.inject({ method: "POST", url: "/approvals", headers: SAME, payload: { kind: "message", title: "x", proposedBy: "bailey", status: "approved" } });
check("POST /approvals 400 if the caller tries to set status (strict body)", res.statusCode === 400, res.statusCode);
res = await app.inject({ method: "POST", url: "/approvals", headers: { ...SAME, origin: "http://evil.example", "sec-fetch-site": "cross-site" }, payload: { kind: "message", title: "x", proposedBy: "evil" } });
check("POST /approvals cross-site is refused (403)", res.statusCode === 403, res.statusCode);
res = await app.inject({ method: "GET", url: "/approvals", remoteAddress: "100.64.1.2" });
check("GET /approvals from a tailnet IP without a device token is 401", res.statusCode === 401, res.statusCode);
res = await app.inject({ method: "POST", url: `/approvals/${created.id}/approve`, remoteAddress: "100.64.1.2", headers: SAME, payload: {} });
check("approve from a tailnet IP without a device token is 401 and changes nothing", res.statusCode === 401 && store.get(created.id)?.status === "pending", res.statusCode);

res = await app.inject({ method: "GET", url: "/approvals" });
const list = res.json();
check("GET /approvals defaults to pending and includes counts", res.statusCode === 200 && list.approvals.every((x: any) => x.status === "pending") && list.approvals.some((x: any) => x.id === created.id) && typeof list.counts.pending === "number", list.counts);
res = await app.inject({ method: "GET", url: "/approvals?status=all" });
check("GET /approvals?status=all includes decided items", res.statusCode === 200 && res.json().approvals.some((x: any) => x.id === a1.id && x.status === "approved"));
res = await app.inject({ method: "GET", url: "/approvals?status=bogus" });
check("GET /approvals 400 on bad status", res.statusCode === 400);

res = await app.inject({ method: "POST", url: `/approvals/${created.id}/reject`, headers: SAME, payload: { note: "not now" } });
check("POST /approvals/:id/reject 200, executed=false", res.statusCode === 200 && res.json().approval.status === "rejected" && res.json().executed === false, res.statusCode);
res = await app.inject({ method: "POST", url: `/approvals/${created.id}/approve`, headers: SAME, payload: {} });
check("approve after reject is 409 and the row stays rejected", res.statusCode === 409 && res.json().approval.status === "rejected" && store.get(created.id)?.status === "rejected", res.statusCode);
res = await app.inject({ method: "POST", url: `/approvals/does-not-exist/approve`, headers: SAME, payload: {} });
check("approve unknown id is 404", res.statusCode === 404, res.statusCode);

// race: two decisions for the same pending row, only one wins
res = await app.inject({ method: "POST", url: "/approvals", headers: SAME, payload: { kind: "memory", title: "TEST race", proposedBy: "bailey" } });
const race = res.json().approval;
const [ra, rb] = await Promise.all([
  app.inject({ method: "POST", url: `/approvals/${race.id}/approve`, headers: SAME, payload: {} }),
  app.inject({ method: "POST", url: `/approvals/${race.id}/reject`, headers: SAME, payload: {} }),
]);
const codes = [ra.statusCode, rb.statusCode].sort().join(",");
check("concurrent approve/reject: exactly one 200 and one 409", codes === "200,409", codes);

// dashboard wiring (static checks, no browser)
const html = await app.inject({ method: "GET", url: "/" });
const js = await app.inject({ method: "GET", url: "/dashboard/app.js" });
const css = await app.inject({ method: "GET", url: "/dashboard/styles.css" });
check("dashboard: Dashboard + Operations nav links", html.body.includes('href="#/dashboard"') && html.body.includes('href="#/operations"'));
check("dashboard: new views call /approvals and keep the no-innerHTML rule", js.body.includes("async function baileyDashboardPage()") && js.body.includes("async function operationsPage()") && js.body.includes('"/approvals') && !js.body.includes("innerHTML"));
check("dashboard: existing Command Center (towers) still present", html.body.includes('href="#/command"') && js.body.includes("async function commandCenterPage()") && css.body.includes("cc-tower"));
check("dashboard CSS scopes the Bailey theme to body.bailey", css.body.includes("body.bailey") && css.body.includes("bl-ring"));

// data safety
check("ideas and memories counts unchanged", db.prepare(`SELECT count(*) FROM ideas`).pluck().get() === ideasBefore && db.prepare(`SELECT count(*) FROM memories`).pluck().get() === memoriesBefore);
check("tasks count unchanged by approvals", tasksBefore === null || db.prepare(`SELECT count(*) FROM tasks`).pluck().get() as number >= (tasksBefore as number));
check("approvals schema unchanged by server start", tableSql("approvals") === sql1);

await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
