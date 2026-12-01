// Company Man: additive idempotent schema, review queue/packets, idempotent reviews, one-per-idea promotion
// (project + idea link + brief task), /promotions. Runs on a BRAIN_DB copy only; no models, no network.
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-company-man.ts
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
const NEW = ["idea_reviews", "idea_promotions", "project_status_suggestions", "idea_sources", "project_updates"];
const otherSchemas = () => (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name`).all() as any[]).filter(r => !NEW.includes(r.name)).map(r => `${r.name}:${r.sql}`).join("\n");
const schemas0 = otherSchemas();

const C = await import("./company-man.js");
const pre = C.companyManState(db);
C.ensureCompanyManTables(db); C.ensureCompanyManTables(db); C.ensureCompanyManTables(db);
const st = C.companyManState(db);
check("idea_reviews + idea_promotions created iff missing; repeat runs no-ops", st.idea_reviews.table && st.idea_promotions.table, { before: pre });
check("indexes exist", !!one(`SELECT 1 FROM sqlite_master WHERE name='idea_reviews_idea_created'`) && !!one(`SELECT 1 FROM sqlite_master WHERE name='idea_promotions_project'`));
check("existing tables' schemas untouched by the migration", otherSchemas() === schemas0);
{
  const mem = new Database(":memory:");
  C.ensureCompanyManTables(mem);
  mem.prepare(`INSERT INTO idea_reviews (id, idea_id, reviewer, verdict, notes, external_key, created_at) VALUES ('r-old','i','cm','go','n','k-old',1)`).run();
  C.ensureCompanyManTables(mem); C.ensureCompanyManTables(mem);
  check("re-running keeps existing review rows", mem.prepare(`SELECT count(*) FROM idea_reviews`).pluck().get() === 1);
  let bad = 0; for (const sql of [`INSERT INTO idea_reviews (id, idea_id, reviewer, verdict, notes, external_key, created_at) VALUES ('x1','i','cm','maybe','n','k1',1)`, `INSERT INTO idea_reviews (id, idea_id, reviewer, verdict, score, notes, external_key, created_at) VALUES ('x2','i','cm','go',11,'n','k2',1)`]) { try { mem.prepare(sql).run(); } catch { bad++; } }
  check("CHECK constraints refuse a bad verdict and score 11", bad === 2);
  mem.close();
}

const { app } = await import("./server.js"); await app.ready();
const schemasAfterStart = otherSchemas();
const J = { "content-type": "application/json" };
const mk = async (key: string, title: string) => (await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: { title, content: `${title}: details.`, sourceBot: "bailey", externalKey: key } })).json();
const finish = (m: any) => { // simulate the local workers finishing, on this copy only
  db.prepare(`UPDATE jobs SET status='completed' WHERE id = ?`).run(m.jobId);
  db.prepare(`INSERT INTO ideas (id, parent_id, title, content, origin, depth) VALUES (?, ?, 'TEST child', 'child idea', 'ai', 1)`).run(`child-${m.idea.id}`, m.idea.id);
  db.prepare(`INSERT INTO idea_evaluations (idea_id, feasibility, cost, relevance, novelty, summary, requirements, limitations, claims) VALUES (?, 4, 2, 5, 3, 'TEST eval', '["a"]', '["b"]', '[]')`).run(m.idea.id);
};
const A = await mk("bailey:t-cm:a", "TEST CM idea A"); finish(A);
const Bi = await mk("bailey:t-cm:b", "TEST CM idea B"); finish(Bi);
const Cc = await mk("bailey:t-cm:c", "TEST CM idea C");

let res = await app.inject({ method: "GET", url: "/reviews/queue?limit=20" });
let q = res.json();
const qa = q.ideas.find((x: any) => x.idea.id === A.idea.id);
check("queue: expanded+scored idea listed with children, evaluation score, findings array", res.statusCode === 200 && !!qa && qa.children.length === 1 && qa.evaluation?.score === 10 && Array.isArray(qa.findings) && qa.reviews.length === 0 && qa.promotion === null);
check("queue: an idea not yet expanded/scored is not listed", !q.ideas.some((x: any) => x.idea.id === Cc.idea.id));
res = await app.inject({ method: "GET", url: `/ideas/${Cc.idea.id}/review-packet` });
check("review-packet works for any idea (evaluation null when not scored)", res.statusCode === 200 && res.json().evaluation === null);
res = await app.inject({ method: "GET", url: `/ideas/nope/review-packet` });
check("review-packet unknown idea 404", res.statusCode === 404);

const rv = { reviewer: "company-man", verdict: "go", score: 8, priority: "P1", notes: "Strong fit; start small.", risks: "Scope creep", firstMilestone: "Prototype in a week", externalKey: "company-man:review:a1" };
res = await app.inject({ method: "POST", url: `/ideas/${A.idea.id}/reviews`, headers: J, payload: rv });
const r1 = res.json();
check("POST review: 201 with verdict/score/priority", res.statusCode === 201 && r1.created && r1.review.verdict === "go" && r1.review.score === 8 && r1.review.priority === "P1", res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/${A.idea.id}/reviews`, headers: J, payload: { ...rv, notes: "changed" } });
check("repeat review key: 200, original kept, one row", res.statusCode === 200 && res.json().created === false && res.json().review.notes === rv.notes && one(`SELECT count(*) FROM idea_reviews WHERE external_key = ?`, rv.externalKey) === 1);
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/reviews`, headers: J, payload: rv });
check("same review key on a different idea: 409", res.statusCode === 409, res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/nope/reviews`, headers: J, payload: { ...rv, externalKey: "company-man:review:x" } });
check("review for unknown idea: 404", res.statusCode === 404, res.statusCode);
for (const [n, p] of [["bad verdict", { ...rv, verdict: "maybe", externalKey: "k:v1" }], ["score 11", { ...rv, score: 11, externalKey: "k:v2" }], ["priority P4", { ...rv, priority: "P4", externalKey: "k:v3" }], ["extra field", { ...rv, externalKey: "k:v4", approved: true }], ["missing notes", { ...rv, notes: undefined, externalKey: "k:v5" }]] as const) {
  res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/reviews`, headers: J, payload: p as any });
  check(`review 400 on ${n}`, res.statusCode === 400, res.statusCode);
}
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/reviews`, remoteAddress: "100.64.1.2", headers: J, payload: { ...rv, externalKey: "k:tail" } });
check("review from tailnet without a token: 401", res.statusCode === 401, res.statusCode);
res = await app.inject({ method: "GET", url: "/reviews/queue?limit=20" });
check("reviewed idea leaves the queue; unreviewed one stays", !res.json().ideas.some((x: any) => x.idea.id === A.idea.id) && res.json().ideas.some((x: any) => x.idea.id === Bi.idea.id));
res = await app.inject({ method: "GET", url: `/ideas/${A.idea.id}/reviews` });
check("GET /ideas/:id/reviews lists it", res.statusCode === 200 && res.json().reviews.length === 1);

// promote
const cnt = () => ({ projects: one(`SELECT count(*) FROM projects`), tasks: one(`SELECT count(*) FROM tasks`), promos: one(`SELECT count(*) FROM idea_promotions`), ideas: one(`SELECT count(*) FROM ideas`) });
const c0 = cnt();
res = await app.inject({ method: "POST", url: `/ideas/${A.idea.id}/promote`, headers: J, payload: { via: "phone", externalKey: "phone:promote:a" } });
const pr = res.json();
const projA = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(pr.promotion?.projectId) as any;
const taskA = db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(pr.promotion?.briefTask?.id) as any;
check("promote (phone): 201, new planned project named after the idea, with review note in description", res.statusCode === 201 && pr.created && pr.promotion.createdProject && projA?.status === "planned" && projA.name === "TEST CM idea A" && /Company Man \(go, P1\)/.test(projA.description), res.statusCode);
check("promote: idea linked (ideas.project_id) and an open 'promote' brief task created", one(`SELECT project_id FROM ideas WHERE id = ?`, A.idea.id) === projA.id && taskA?.status === "open" && taskA.source === "promote" && /Project brief for TEST CM idea A/.test(taskA.title));
const c1 = cnt();
check("promote added exactly 1 project, 1 task, 1 promotion, 0 ideas", c1.projects === c0.projects + 1 && c1.tasks === c0.tasks + 1 && c1.promos === c0.promos + 1 && c1.ideas === c0.ideas, { c0, c1 });
res = await app.inject({ method: "POST", url: `/ideas/${A.idea.id}/promote`, headers: J, payload: { via: "voice", externalKey: "voice:promote:a-again" } });
check("promote the same idea again (other key, other channel): 200, same promotion, nothing new", res.statusCode === 200 && res.json().created === false && res.json().promotion.projectId === projA.id && JSON.stringify(cnt()) === JSON.stringify(c1), res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, headers: J, payload: { via: "phone", externalKey: "phone:promote:a" } });
check("promotion key reused for another idea: 409, nothing created", res.statusCode === 409 && JSON.stringify(cnt()) === JSON.stringify(c1), res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/child-${A.idea.id}/promote`, headers: J, payload: { via: "phone" } });
check("promoting a child idea: 409", res.statusCode === 409, res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/nope/promote`, headers: J, payload: { via: "phone" } });
check("promoting an unknown idea: 404", res.statusCode === 404, res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, headers: J, payload: { via: "fax" } });
check("bad via: 400", res.statusCode === 400, res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, remoteAddress: "100.64.1.2", headers: J, payload: { via: "phone" } });
check("promote from tailnet without a token: 401, nothing created", res.statusCode === 401 && JSON.stringify(cnt()) === JSON.stringify(c1), res.statusCode);
// a same-named project is never auto-linked: 409 needsConfirmation + candidate, nothing created
const existing = db.prepare(`SELECT id, name FROM projects WHERE status != 'deleted' AND id != ? ORDER BY name LIMIT 1`).get(projA.id) as any;
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, headers: J, payload: { via: "voice", projectName: existing.name.toLowerCase() } });
check("projectName matching an existing project: 409 needsConfirmation with the candidate and both options; nothing created",
  res.statusCode === 409 && res.json().needsConfirmation === true && res.json().candidateProject?.id === existing.id && res.json().options?.link?.linkProjectId === existing.id && res.json().options?.createNew?.createNew === true && JSON.stringify(cnt()) === JSON.stringify(c1) && one(`SELECT project_id FROM ideas WHERE id = ?`, Bi.idea.id) === null, res.json());
const Dt = (await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: { title: existing.name, content: "Same name as a project.", sourceBot: "bailey", externalKey: "bailey:t-cm:d" } })).json();
res = await app.inject({ method: "POST", url: `/ideas/${Dt.idea.id}/promote`, headers: J, payload: { via: "phone" } });
check("idea title matching an existing project (no projectName): 409 needsConfirmation, nothing created", res.statusCode === 409 && res.json().needsConfirmation && res.json().candidateProject.id === existing.id && one(`SELECT count(*) FROM idea_promotions WHERE idea_id = ?`, Dt.idea.id) === 0, res.statusCode);
res = await app.inject({ method: "POST", url: `/ideas/${Dt.idea.id}/promote`, headers: J, payload: { via: "phone", createNew: true, linkProjectId: existing.id } });
check("createNew together with linkProjectId: 400", res.statusCode === 400, res.statusCode);
const cD = cnt();
res = await app.inject({ method: "POST", url: `/ideas/${Dt.idea.id}/promote`, headers: J, payload: { via: "phone", createNew: true } });
const newProj = res.statusCode === 201 ? db.prepare(`SELECT * FROM projects WHERE id = ?`).get(res.json().promotion.projectId) as any : null;
check("createNew: 201, a new project with a numbered name (names stay unique), the existing project untouched",
  res.statusCode === 201 && res.json().promotion.createdProject && newProj?.id !== existing.id && newProj?.name === `${existing.name} (2)` && cnt().projects === cD.projects + 1, { code: res.statusCode, name: newProj?.name });
const [pa, pb] = await Promise.all([
  app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, headers: J, payload: { via: "voice", linkProjectId: existing.id } }),
  app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, headers: J, payload: { via: "phone", linkProjectId: existing.id } }),
]);
const codes = [pa.statusCode, pb.statusCode].sort().join(",");
const c2 = cnt();
check("two concurrent promotes of one idea (explicit linkProjectId): one 201 + one 200, single promotion and task", codes === "200,201" && c2.promos === cD.promos + 2 && c2.tasks === cD.tasks + 2, codes);
check("linkProjectId links the chosen project (no new project)", c2.projects === cD.projects + 1 && one(`SELECT project_id FROM idea_promotions WHERE idea_id = ?`, Bi.idea.id) === existing.id && one(`SELECT created_project FROM idea_promotions WHERE idea_id = ?`, Bi.idea.id) === 0);
res = await app.inject({ method: "POST", url: `/ideas/${Bi.idea.id}/promote`, headers: J, payload: { via: "phone", createNew: true } });
check("after promotion, createNew on the same idea: 200 existing promotion, nothing new", res.statusCode === 200 && res.json().created === false && JSON.stringify(cnt()) === JSON.stringify(c2), res.statusCode);
// an idea already linked to a project keeps its link
db.prepare(`UPDATE ideas SET project_id = ? WHERE id = ?`).run(existing.id, Cc.idea.id);
res = await app.inject({ method: "POST", url: `/ideas/${Cc.idea.id}/promote`, headers: J, payload: { via: "chat" } });
check("idea already linked to a project: promotion uses that project; link unchanged", res.statusCode === 201 && res.json().promotion.projectId === existing.id && one(`SELECT project_id FROM ideas WHERE id = ?`, Cc.idea.id) === existing.id);

res = await app.inject({ method: "GET", url: "/promotions?needsBrief=1" });
check("GET /promotions?needsBrief=1 lists open brief tasks", res.statusCode === 200 && res.json().promotions.some((x: any) => x.ideaId === A.idea.id && x.briefTask.status === "open"));
res = await app.inject({ method: "PATCH", url: `/tasks/${taskA.id}`, headers: J, payload: { status: "done" } });
res = await app.inject({ method: "GET", url: "/promotions?needsBrief=1" });
check("after the brief task is done it leaves needsBrief", !res.json().promotions.some((x: any) => x.ideaId === A.idea.id));
res = await app.inject({ method: "GET", url: "/promotions" });
check("GET /promotions lists all with project name/status", res.json().promotions.some((x: any) => x.ideaId === A.idea.id && x.project?.status === "planned"));
res = await app.inject({ method: "GET", url: "/promotions?needsBrief=2" });
check("GET /promotions bad param 400", res.statusCode === 400);
check("no existing table's schema changed by the server", otherSchemas() === schemasAfterStart && schemasAfterStart === schemas0);
await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
