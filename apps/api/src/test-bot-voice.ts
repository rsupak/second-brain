// Server-side voice answers for bots / Company Man via POST /voice/turn: intent detection (positive + negative),
// promote by voice (idempotent, ambiguous names never act), Company Man's review, bot ideas, project context, briefing.
// No model is called for these (the stub LLM fails the test if used). Runs on a BRAIN_DB copy only.
// Usage: BRAIN_DB=/tmp/copy.sqlite SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-bot-voice.ts
import "dotenv/config";
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
delete process.env.GOOGLE_FAMILY_ICS_URL; delete process.env.AUTO_EVALUATE; delete process.env.AUTO_RESEARCH;
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };

const V = await import("./bot-voice.js");
const det = (t: string) => V.detectBotVoiceIntent(t);
const cases: [string, string | null, string?][] = [
  ["Bailey, promote the idea habit nudges to a project", "promote", "habit nudges"],
  ["promote idea called Stalled project nudges", "promote", "Stalled project nudges"],
  ["Hey Bailey, please promote stalled project nudges into a project for the development team.", "promote", "stalled project nudges"],
  ["What did Company Man think of the habit nudges idea?", "review", "habit nudges idea"],
  ["what does companyman say about stalled project nudges", "review", "stalled project nudges"],
  ["What came in from my bots today?", "recent"],
  ["Any new ideas from the bots", "recent"],
  ["Where was I on SportsOverlay?", "project", "SportsOverlay"],
  ["where am I with the Chicken Tndr project", "project", "Chicken Tndr"],
  ["promote the idea Zephyr planner as a new project", "promote", "Zephyr planner"],
  ["link the idea Zephyr planner to the Chicken Tndr project", "promote", "Zephyr planner"],
  ["promote Zephyr planner and link it to Chicken Tndr", "promote", "Zephyr planner"],
  ["Brief me", "brief"], ["Bailey, keep me on track.", "brief"], ["what needs my attention today?", "brief"],
  ["How do I promote my LinkedIn post?", null], ["promote my LinkedIn post", null], ["What is a company man?", null],
  ["Where is the nearest gas station?", null], ["Tell me a joke", null], ["new idea: a better promo flow", null],
];
for (const [t, kind, q] of cases) {
  const r = det(t) as any;
  check(`detect "${t}" -> ${kind ?? "none"}${q ? ` (${q})` : ""}`, kind === null ? r === null : r?.kind === kind && (q === undefined || r.query === q), r);
}

let llmCalls = 0;
const { resetVoiceTurn } = await import("./voice-turn-routes.js");
resetVoiceTurn({
  llm: async () => { llmCalls++; return "MODEL REPLY"; },
  generalAnswer: async () => { llmCalls++; return "MODEL REPLY"; },
  embed: async (xs: string[]) => xs.map(() => [1, 0, 0]),
  calendar: null,
  deviceIdForRequest: () => "phone:test",
});
const { app } = await import("./server.js"); await app.ready();
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const one = (sql: string, ...a: unknown[]) => db.prepare(sql).pluck().get(...a) as any;
const J = { "content-type": "application/json" };
const say = async (text: string) => { const r = await app.inject({ method: "POST", url: "/voice/turn", headers: J, payload: { text } }); return { code: r.statusCode, reply: r.json().reply as string, sid: r.json().sessionId as string }; };
const mk = async (key: string, title: string) => (await app.inject({ method: "POST", url: "/ideas/intake", headers: J, payload: { title, content: `${title}.`, sourceBot: "bailey", externalKey: key } })).json();

const A = await mk("bailey:t-bv:a", "Zephyr garden irrigation planner");
const B1 = await mk("bailey:t-bv:b1", "Quokka recipe sorter alpha");
const B2 = await mk("bailey:t-bv:b2", "Quokka recipe sorter beta");

let r = await say("What came in from my bots?");
check("voice: bot ideas from the last day listed", r.code === 200 && /came in from your bots/.test(r.reply) && /Zephyr garden irrigation planner/.test(r.reply), r.reply);

const pBefore = { projects: one(`SELECT count(*) FROM projects`), promos: one(`SELECT count(*) FROM idea_promotions`) };
r = await say("Bailey, promote the Quokka recipe sorter to a project");
check("voice promote with an ambiguous name asks which one and creates nothing", /Which one should I promote/.test(r.reply) && one(`SELECT count(*) FROM idea_promotions`) === pBefore.promos, r.reply);
r = await say("Promote the idea Zephyr garden irrigation planner");
check("voice promote (clear match): creates the project and brief task, says so", /^Done, Richard\./.test(r.reply) && /Company Man has a task to write the project brief/.test(r.reply) && one(`SELECT via FROM idea_promotions WHERE idea_id = ?`, A.idea.id) === "voice", r.reply);
check("voice promote: exactly one project and promotion added", one(`SELECT count(*) FROM projects`) === pBefore.projects + 1 && one(`SELECT count(*) FROM idea_promotions`) === pBefore.promos + 1);
r = await say("promote zephyr garden irrigation planner to a project");
check("voice promote again: already promoted, nothing new", /already promoted/.test(r.reply) && one(`SELECT count(*) FROM idea_promotions`) === pBefore.promos + 1 && one(`SELECT count(*) FROM projects`) === pBefore.projects + 1, r.reply);
r = await say("promote the idea xylophone moonbase to a project");
check("voice promote unknown idea: honest 'couldn't find', nothing created", /couldn't find an idea/.test(r.reply) && one(`SELECT count(*) FROM idea_promotions`) === pBefore.promos + 1, r.reply);

{ const d1 = det("promote the idea Zephyr planner as a new project") as any, d2 = det("link the idea Zephyr planner to the Chicken Tndr project") as any, d3 = det("promote Zephyr garden planner to a project") as any;
  check("detect: 'as a new project' sets createNew; 'link ... to' sets linkTo; plain promote sets neither", d1?.createNew === true && !d1?.linkTo && d2?.linkTo === "Chicken Tndr" && !d2?.createNew && !d3?.createNew && !d3?.linkTo, { d1, d2, d3 }); }
// an idea whose title matches an existing project: Bailey asks link-or-new, nothing is created
const P0 = db.prepare(`SELECT id, name FROM projects WHERE status != 'deleted' ORDER BY created_at LIMIT 1`).get() as any;
const Q1 = await mk("bailey:t-bv:q1", `${P0.name} Wombat`);
const Q2 = await mk("bailey:t-bv:q2", `Wombat telescope mount`);
db.prepare(`UPDATE ideas SET title = ? WHERE id = ?`).run(P0.name, Q1.idea.id);
const pc = () => ({ projects: one(`SELECT count(*) FROM projects`), promos: one(`SELECT count(*) FROM idea_promotions`) });
let before = pc();
r = await say(`promote the idea ${P0.name}`);
check("voice promote, idea name matches an existing project: asks link or new, creates nothing", r.reply.includes(`I found an existing project called ${P0.name}`) && /Should I link .* or make a new project\?/.test(r.reply) && /Nothing was created yet\./.test(r.reply) && JSON.stringify(pc()) === JSON.stringify(before), r.reply);
r = await say(`promote ${P0.name} as a new project`);
check("voice 'as a new project': creates a new numbered project", /^Done, Richard\./.test(r.reply) && r.reply.includes(`a new project ${P0.name} (2)`) && pc().projects === before.projects + 1 && pc().promos === before.promos + 1, r.reply);
before = pc();
r = await say(`link the idea Wombat telescope mount to the flibbertigibbet project`);
check("voice link to an unknown project: honest, nothing promoted", /couldn't find a project called flibbertigibbet/.test(r.reply) && JSON.stringify(pc()) === JSON.stringify(before), r.reply);
r = await say(`link the idea Wombat telescope mount to ${P0.name}`);
check("voice 'link the idea X to Y': links the existing project, no new project", /^Done, Richard\./.test(r.reply) && r.reply.includes(`part of the project ${P0.name}`) && one(`SELECT project_id FROM idea_promotions WHERE idea_id = ?`, Q2.idea.id) === P0.id && pc().projects === before.projects && pc().promos === before.promos + 1, r.reply);

r = await say("What did Company Man think of Zephyr garden irrigation planner?");
check("voice review before any review: says not reviewed yet", /hasn't reviewed Zephyr garden irrigation planner yet/.test(r.reply), r.reply);
await app.inject({ method: "POST", url: `/ideas/${A.idea.id}/reviews`, headers: J, payload: { reviewer: "company-man", verdict: "go", score: 8, priority: "P1", notes: "Worth a small pilot.", firstMilestone: "Sensor list", externalKey: "company-man:review:t-bv-a" } });
r = await say("What did Company Man think of the zephyr irrigation planner?");
check("voice review: verdict, priority, score, notes, first milestone", /Company Man said go, priority P 1, 8 out of 10\. Worth a small pilot\. First milestone: Sensor list\./.test(r.reply), r.reply);

const proj = db.prepare(`SELECT id, name FROM projects WHERE id = (SELECT project_id FROM idea_promotions WHERE idea_id = ?)`).get(A.idea.id) as any;
await app.inject({ method: "POST", url: "/projects/updates", headers: J, payload: { project: proj.id, summary: "Brief drafted; parts list next.", nextStep: "Order soil sensors", waitingOn: "Richard: budget OK", sourceBot: "company-man", externalKey: "company-man:t-bv:upd" } });
r = await say(`Where was I on ${proj.name}?`);
check("voice project context: status, last update, next step, waiting on you", /it's planned\./.test(r.reply) && /Last update: Brief drafted; parts list next\./.test(r.reply) && /Next step: Order soil sensors\./.test(r.reply) && /Waiting on you: Richard: budget OK\./.test(r.reply), r.reply);
r = await say("where was I on the flibbertigibbet project");
check("voice project unknown: honest reply", /couldn't find a project called flibbertigibbet/.test(r.reply), r.reply);

r = await say("Brief me");
check("voice brief: on-track text incl. Company Man review and brief waiting", /Company Man reviewed 1 idea: Zephyr garden irrigation planner \(go\)/.test(r.reply) && /\d+ promoted projects? waiting for Company Man's brief/.test(r.reply), r.reply);
const lastTwo = db.prepare(`SELECT role, text FROM conversation_turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 2`).all(r.sid) as any[];
check("voice turns are recorded in the device's voice session (user + assistant)", lastTwo[1]?.role === "user" && lastTwo[1]?.text === "Brief me" && lastTwo[0]?.role === "assistant", lastTwo.map(x => x.role));
check("none of these voice answers called the model", llmCalls === 0, llmCalls);
r = await say("Tell me a joke");
check("ordinary questions still go to the normal pipeline", llmCalls > 0 && r.code === 200, { llmCalls });
await app.close(); db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
