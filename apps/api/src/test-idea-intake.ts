// Bot idea intake (POST /ideas/intake): additive idempotent idea_sources schema, reuse of the POST /ideas pipeline
// (expand + score + research queued, origin grok-bot), idempotent repeat by externalKey, validation, guards.
// Runs on a BRAIN_DB copy; never writes the live DB; no network, no models (jobs are only queued, never run here).
// Usage: sqlite3 data/brain.sqlite ".backup /tmp/brain-intake.sqlite" && BRAIN_DB=/tmp/brain-intake.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-idea-intake.ts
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
const tableSql = (name: string) => (one(`SELECT sql FROM sqlite_master WHERE name = ?`, name) as string | undefined) ?? "";
const otherTables = () => (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT IN ('idea_sources','project_updates','project_status_suggestions','idea_reviews','idea_promotions') ORDER BY name`).all() as { name: string; sql: string }[]).map(r => `${r.name}:${r.sql}`).join("\n");
const ideasSql = tableSql("ideas");
const memoriesBefore = one(`SELECT count(*) FROM memories`);

const I = await import("./idea-intake.js");
const pre = I.ideaSourceState(db);
I.ensureIdeaSourceTables(db); I.ensureIdeaSourceTables(db); I.ensureIdeaSourceTables(db);
const srcSql = tableSql("idea_sources");
check("idea_sources created iff missing; repeat runs are no-ops", /CREATE TABLE idea_sources/.test(srcSql) && I.ideaSourceState(db).table, { before: pre });
check("indexes idea_sources_idea and idea_sources_bot_captured exist", !!one(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idea_sources_idea'`) && !!one(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idea_sources_bot_captured'`));
const othersAfterMigrate = otherTables();
check("ideas table schema untouched by the migration", tableSql("ideas") === ideasSql);
{
  const mem = new Database(":memory:");
  mem.exec(`CREATE TABLE idea_sources (external_key TEXT PRIMARY KEY, idea_id TEXT NOT NULL, source_bot TEXT NOT NULL, conversation_ref TEXT, expansion_job_id TEXT, evaluation_job_id TEXT, research_job_id TEXT, captured_at INTEGER NOT NULL)`);
  mem.prepare(`INSERT INTO idea_sources (external_key, idea_id, source_bot, captured_at) VALUES ('k-old','i-old','bailey',1)`).run();
  I.ensureIdeaSourceTables(mem); I.ensureIdeaSourceTables(mem);
  check("re-running on an existing table keeps its rows", I.ideaSourceState(mem).rows === 1 && (mem.prepare(`SELECT idea_id FROM idea_sources WHERE external_key='k-old'`).pluck().get() === "i-old"));
  const st = I.createIdeaSourceStore(mem, () => 5);
  const r1 = st.record({ external_key: "k-old", idea_id: "i-new", source_bot: "x", conversation_ref: null, expansion_job_id: null, evaluation_job_id: null, research_job_id: null });
  check("store.record on an existing key returns false and never overwrites", r1 === false && st.get("k-old")!.idea_id === "i-old" && st.get("k-old")!.source_bot === "bailey");
  mem.close();
}

const { app } = await import("./server.js"); await app.ready();
const J = { "content-type": "application/json" };
const counts = () => ({ ideas: one(`SELECT count(*) FROM ideas`), jobs: one(`SELECT count(*) FROM jobs`), evals: one(`SELECT count(*) FROM evaluation_jobs`), sources: one(`SELECT count(*) FROM idea_sources`) });
const KEY = "bailey:test-conv-1:habit-nudges";
const body = { title: "TEST Habit nudges from bot chat", content: "Bailey suggested nudging stalled habits each evening.", sourceBot: "bailey", conversationRef: "test-conv-1", externalKey: KEY };

const c0 = counts();
let res = await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: body });
const made = res.json();
check("POST /ideas/intake new key: 201, created=true, origin grok-bot", res.statusCode === 201 && made.created === true && made.idea?.origin === "grok-bot" && made.idea?.depth === 0, res.statusCode);
const exp = db.prepare(`SELECT type, status, json_extract(payload,'$.ideaId') AS idea FROM jobs WHERE id = ?`).get(made.jobId) as any;
check("expansion job queued (expand_idea, pending, for this idea)", exp?.type === "expand_idea" && exp?.status === "pending" && exp?.idea === made.idea.id, exp);
const ev = db.prepare(`SELECT idea_id, status FROM evaluation_jobs WHERE id = ?`).get(made.evaluationJobId) as any;
check("score (evaluation) job queued for this idea", ev?.idea_id === made.idea.id && ev?.status === "pending", ev);
const rj = db.prepare(`SELECT type, status, json_extract(payload,'$.ideaId') AS idea FROM jobs WHERE id = ?`).get(made.researchJobId) as any;
check("research job queued for this idea", !!rj && rj.idea === made.idea.id && rj.status === "pending", rj);
const c1 = counts();
check("exactly one idea, one source row, two jobs-table rows, one evaluation job added", c1.ideas === c0.ideas + 1 && c1.sources === c0.sources + 1 && c1.jobs === c0.jobs + 2 && c1.evals === c0.evals + 1, { c0, c1 });
const src = db.prepare(`SELECT * FROM idea_sources WHERE external_key = ?`).get(KEY) as any;
check("idea_sources records bot, conversation and job ids", src?.idea_id === made.idea.id && src.source_bot === "bailey" && src.conversation_ref === "test-conv-1" && src.expansion_job_id === made.jobId && src.evaluation_job_id === made.evaluationJobId && src.research_job_id === made.researchJobId);
check("response carries source.jobs", made.source?.externalKey === KEY && made.source?.jobs?.expansion === made.jobId);

res = await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: { ...body, title: "TEST changed title on retry", content: "different" } });
const again = res.json(); const c2 = counts();
check("repeat key: 200, created=false, same idea, unchanged content", res.statusCode === 200 && again.created === false && again.idea?.id === made.idea.id && again.idea?.title === body.title, res.statusCode);
check("repeat key: nothing created or re-queued", JSON.stringify(c2) === JSON.stringify(c1), { c1, c2 });

for (const [name, p] of [
  ["missing externalKey", { ...body, externalKey: undefined }],
  ["externalKey with a space", { ...body, externalKey: "bailey:conv 1:x" }],
  ["empty title", { ...body, title: "  " }],
  ["content over 10000 chars", { ...body, content: "x".repeat(10001), externalKey: "bailey:t:big" }],
  ["bad sourceBot characters", { ...body, sourceBot: "<script>", externalKey: "bailey:t:bad" }],
  ["unknown extra field (strict)", { ...body, origin: "user", externalKey: "bailey:t:extra" }],
] as const) {
  res = await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: p as any });
  check(`400 on ${name}`, res.statusCode === 400, res.statusCode);
}
check("rejected requests created nothing", JSON.stringify(counts()) === JSON.stringify(c1));
res = await app.inject({ method: "POST", url: "/ideas/intake", remoteAddress: "100.64.1.2", headers: J, payload: { ...body, externalKey: "bailey:t:tailnet" } });
check("tailnet caller without a device token: 401, nothing created", res.statusCode === 401 && JSON.stringify(counts()) === JSON.stringify(c1), res.statusCode);
res = await app.inject({ method: "POST", url: "/ideas/intake", headers: { ...J, origin: "http://evil.example", "sec-fetch-site": "cross-site" }, payload: { ...body, externalKey: "bailey:t:xsite" } });
check("cross-site POST: 403, nothing created", res.statusCode === 403 && JSON.stringify(counts()) === JSON.stringify(c1), res.statusCode);

// POST /ideas unchanged
res = await app.inject({ method: "POST", url: "/ideas", headers: J, payload: { title: "TEST plain idea", content: "web form idea" } });
const plain = res.json();
check("POST /ideas still 201 with origin 'user' and the same response shape", res.statusCode === 201 && plain.idea?.origin === "user" && typeof plain.jobId === "string" && "evaluationJobId" in plain && "researchJobId" in plain && !("created" in plain), res.statusCode);
check("POST /ideas does not write idea_sources", counts().sources === c1.sources);
res = await app.inject({ method: "GET", url: "/ideas" });
check("GET /ideas lists the bot idea with origin grok-bot", res.statusCode === 200 && res.json().some((i: any) => i.id === made.idea.id && i.origin === "grok-bot"));

// ---------- M2: GET /ideas/intake/recent (read-only phone card feed) ----------
const before2 = counts();
res = await app.inject({ method: "GET", url: "/ideas/intake/recent" });
let feed = res.json(); let mine = feed.ideas?.find((x: any) => x.id === made.idea.id);
check("recent: 200, includes the bot idea with source and pending stages", res.statusCode === 200 && !!mine && mine.sourceBot === "bailey" && mine.conversationRef === "test-conv-1" && mine.expansion.status === "pending" && mine.expansion.childCount === 0 && mine.evaluation.status === "pending" && mine.evaluation.score === null && mine.research.status === "pending" && mine.ready === false, mine);
check("recent: plain POST /ideas ideas are not in the bot feed", !feed.ideas.some((x: any) => x.id === plain.idea.id) && feed.count === feed.ideas.length);
check("recent: no-store cache header", res.headers["cache-control"] === "no-store");
for (const q of ["limit=0", "limit=51", "sinceHours=0", "bogus=1"]) {
  res = await app.inject({ method: "GET", url: `/ideas/intake/recent?${q}` });
  check(`recent: 400 on ${q}`, res.statusCode === 400, res.statusCode);
}
res = await app.inject({ method: "GET", url: "/ideas/intake/recent", remoteAddress: "100.64.1.2" });
check("recent: tailnet without a device token is 401", res.statusCode === 401, res.statusCode);
res = await app.inject({ method: "GET", url: "/ideas/intake/recent?limit=1&sinceHours=1" });
check("recent: limit and sinceHours honoured (newest first)", res.statusCode === 200 && res.json().ideas.length === 1 && res.json().ideas[0].id === made.idea.id);
// simulate the local workers finishing (on this copy only): expansion completed with a child, evaluation stored, one finding
db.prepare(`UPDATE jobs SET status='completed' WHERE id = ?`).run(made.jobId);
db.prepare(`INSERT INTO ideas (id, parent_id, title, content, origin, depth) VALUES ('test-child-1', ?, 'TEST child', 'c', 'ai', 1)`).run(made.idea.id);
db.prepare(`INSERT INTO idea_evaluations (idea_id, feasibility, cost, relevance, novelty, summary, requirements, limitations, claims) VALUES (?, 4, 2, 5, 3, 'TEST summary', '[]', '[]', '[]')`).run(made.idea.id);
db.prepare(`UPDATE evaluation_jobs SET status='completed' WHERE id = ?`).run(made.evaluationJobId);
res = await app.inject({ method: "GET", url: "/ideas/intake/recent" });
mine = res.json().ideas.find((x: any) => x.id === made.idea.id);
check("recent: after workers finish -> ready, childCount 1, score = f+r+n-c = 10, summary shown", mine?.ready === true && mine.expansion.status === "completed" && mine.expansion.childCount === 1 && mine.evaluation.score === 10 && mine.evaluation.summary === "TEST summary", mine);
check("recent: reading the feed changed nothing", counts().sources === before2.sources && counts().evals === before2.evals);

check("memories count unchanged", one(`SELECT count(*) FROM memories`) === memoriesBefore);
check("no other table's schema changed by the server", otherTables() === othersAfterMigrate && tableSql("idea_sources") === srcSql);

await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
