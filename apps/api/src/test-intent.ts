// Intent detection + honesty guard. Pure checks, real gemma4 classifier, and a web replay of Richard's session on a DB COPY.
import { realpathSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { prefilter, normalizeClassified, honestyGuard, classifyAction } from "./voice/intent.js";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d)); };
const CLAIM = /\b(i(?:'m| am| will|'ll|'ve| have)|we(?:'re| are))\s+(?:now\s+|also\s+|going to\s+)?(add|sav|stor|queu|creat|record|not(?:e|ed|ing)\b|ensur)/i;

// ---------- pure ----------
for (const [t, want] of [["add flutter and react native as skills", true], ["can you deep dive on Flutter", true], ["save that as an idea", true], ["turn what we said into an idea", true],
  ["are you adding the flutter and react native framework as skills?", true], ["what is a skill?", false], ["Which framework is faster on Android?", false], ["if we use flutter, we'll also need knowledge for Dart", false]] as const)
  check(`prefilter "${t}" -> ${want}`, prefilter(t) === want);
const nc = normalizeClassified({ intent: "Add Skill", topics: ["Flutter", { name: "the React Native", note: "API docs" }, "flutter", "this"], confidence: 1.4 });
check("normalize: intent alias, dedupe, strip article/pronoun, clamp confidence", nc?.intent === "add_skill" && nc.topics.map(t => t.name).join() === "Flutter,React Native" && nc.topics[1]!.note === "API docs" && nc.confidence === 1);
check("normalize: garbage -> null", normalizeClassified({ intent: "dance" }) === null && normalizeClassified(null) === null);
const hg = honestyGuard("From your research: I have noted that Flutter and React Native should be added as skills. Both are viable.\n\nI will also ensure that API knowledge is stored.", false, "HINT");
check("honesty guard removes claims, keeps the rest, appends hint", hg.removed.length === 2 && hg.text.includes("Both are viable.") && hg.text.endsWith("HINT") && !CLAIM.test(hg.text), hg.text);
check("honesty guard: 'Yes, I am adding X' removed", honestyGuard("Yes, I am adding Flutter as a skill. It is good.", false, "H").text === "It is good.\n\nH");
check("honesty guard: untouched when an action was performed", honestyGuard("I've queued Flutter.", true, "H").text === "I've queued Flutter.");
check("honesty guard: no false positive on advice", honestyGuard("You will need to add the location permission in the manifest.", false, "H").removed.length === 0);

// ---------- real classifier ----------
const { generateResponse } = await import("./ai.js");
const MODEL = process.env.VOICE_MODEL ?? "gemma4:e4b-it-qat";
const llm = (m: any, o?: any) => generateResponse(m, { model: MODEL, think: false, temperature: o?.temperature ?? 0, numPredict: o?.numPredict ?? 200, numCtx: 4096, ...(o?.format ? { format: o.format } : {}), timeoutMs: 90_000 });
const ctx = { ideaTitle: "Contextual Reminder App Development", recent: [
  { role: "user", text: "deep dive into a multi-platform application for the purpose of the functionality here. Needs to be iOS and Android compatible. Can use either Flutter or React Native." },
  { role: "assistant", text: "Both Flutter and React Native are viable choices for building a multi-platform app." }] };
const cases: Array<[string, string, string[] | null]> = [
  ["add flutter and react native as skills. store API knowledge for both frameworks for recall at a later date during development.", "add_skill", ["flutter", "react native"]],
  ["can you deep dive on Flutter", "add_skill", ["flutter"]],
  ["please add Dart and its documentation as a skill too", "add_skill", ["dart"]],
  ["save that as an idea", "make_idea", null],
  ["turn what we said into an idea", "make_idea", null],
  ["are you adding the flutter and react native framework as skills?", "status", ["flutter", "react native"]],
  ["how do deep dives work?", "none", null],
  ["What does it mean to add a skill in this app?", "none", null],
  ["Which skills would a Flutter developer need to learn first?", "none", null]
];
for (const [text, want, topics] of cases) {
  const t0 = Date.now(); const c = await classifyAction(text, ctx, llm); const ms = Date.now() - t0;
  const names = c.topics.map(t => t.name.toLowerCase());
  const ok = c.intent === want && (!topics || topics.every(t => names.some(n => n.includes(t))));
  check(`classify "${text.slice(0, 60)}" -> ${want}${topics ? " " + topics.join("+") : ""}`, ok, `${c.intent} [${c.topics.map(t => t.name + (t.note ? ` (${t.note})` : "")).join(", ")}] conf=${c.confidence} via=${c.via} ${ms}ms`);
}

// ---------- web replay of Richard's session (copy) ----------
const Database = (await import("better-sqlite3")).default;
const db = new Database(dbPath); db.pragma("busy_timeout = 5000");
const n = (sql: string, ...a: unknown[]) => db.prepare(sql).pluck().get(...a) as number;
const ideaId = db.prepare(`SELECT id FROM ideas WHERE title = 'Contextual Reminder App Development'`).pluck().get() as string;
check("copy has Richard's idea", !!ideaId);
// Copy only: free the topic keys of topic skills that already exist (e.g. live Flutter/Dart) so the confirm path creates fresh ones.
db.prepare(`UPDATE topic_skills SET topic_key = topic_key || ' pre-existing ' || skill_id WHERE topic_key NOT LIKE '% pre-existing %'`).run();
const { app } = await import("./server.js"); await app.ready();
const post = (url: string, p: unknown) => app.inject({ method: "POST", url, payload: JSON.stringify(p), headers: { "content-type": "application/json" } });
const sid = (await post("/chat/sessions", { ideaId })).json().session.id;
const jobs0 = n(`SELECT count(*) FROM jobs WHERE type='deep_dive'`), skills0 = n(`SELECT count(*) FROM skills`);
const transcript: string[] = [];
const say = async (text: string) => { const r = (await post(`/chat/sessions/${sid}/messages`, { text })).json(); transcript.push(`You: ${text}`, `Bailey: ${r.messages?.find((m: any) => m.role === "assistant")?.text}`); return r; };
await say("deep dive into a multi-platform application for the purpose of the functionality here. Needs to be iOS and Android compatible. Can use either Flutter or React Native.").then(r => transcript.push(`  [intent ${JSON.stringify(r.intent)} actions=${r.actions.length}]`));
const r1 = await say("add flutter and react native as skills. store API knowledge for both frameworks for recall at a later date during development.");
const props = r1.actions.map((a: any) => a.proposal);
check("Richard's phrasing -> two topic-skill drafts, nothing queued", props.length === 2 && props.every((p: any) => p.mode === "topic" && p.relatedIdeaId === ideaId) && n(`SELECT count(*) FROM jobs WHERE type='deep_dive'`) === jobs0, props.map((p: any) => `${p.topic} fit=${p.fit} seed="${p.seed}"`));
check("purpose note carried into the seed (deep-dive focus)", props.every((p: any) => /Focus: .*API/i.test(p.seed)));
const r1text = r1.messages.find((m: any) => m.role === "assistant").text;
check("draft reply is honest (says nothing is queued until confirm)", /Nothing is queued until you confirm/.test(r1text) && !/I(?:'m| am) adding/i.test(r1text), r1text);
const r2 = await say("are you adding the flutter and react native framework as skills?");
const r2text = r2.messages.find((m: any) => m.role === "assistant").text;
check("status question answered from real state (drafts waiting, not added)", /not yet/i.test(r2text) && !/^yes/i.test(r2text) && n(`SELECT count(*) FROM skills`) === skills0, r2text);
const r3 = await say("if we use flutter, we'll also need knowledge for Dart and it's relevant documentation");
const r3text = r3.messages.find((m: any) => m.role === "assistant").text;
check("ordinary reply never claims an unperformed action", !CLAIM.test(r3text), `${r3text.slice(0, 200)} | guarded=${JSON.stringify(r3.guarded ?? [])}`);
const conf = await post("/skills/topic", { topic: props[0].topic, seed: props[0].seed, sessionId: sid, relatedIdeaId: props[0].relatedIdeaId });
check("confirming one draft queues exactly one deep dive", conf.statusCode === 202 && n(`SELECT count(*) FROM jobs WHERE type='deep_dive'`) === jobs0 + 1);
const r4 = await say(`are you adding ${props[0].topic} and ${props[1].topic} as skills?`);
const r4text = r4.messages.find((m: any) => m.role === "assistant").text;
check("status after confirm: first exists, second still a draft", new RegExp(`${props[0].topic}: yes`, "i").test(r4text) && new RegExp(`${props[1].topic}: not yet`, "i").test(r4text), r4text);
const r5 = await say("make this an idea");
check("exact phrase still works", r5.action?.type === "idea_draft");

// ---------- Richard's 2nd bug: "for this idea/project" with named frameworks ----------
const { isIdeaItself, SOURCE_HINT } = await import("./voice/explore.js");
const T = "Contextual Reminder App Development";
check("isIdeaItself: frameworks are not the idea", !isIdeaItself("Flutter", T, 0.64) && !isIdeaItself("Dart", T, 0.625));
check("isIdeaItself: 'this idea' / the title / very high fit are the idea", isIdeaItself("this idea", T, null) && isIdeaItself("contextual reminder app development", T, 0.5) && isIdeaItself("reminders", T, 0.9));
const sid2 = (await post("/chat/sessions", { ideaId })).json().session.id;
const b1 = (await post(`/chat/sessions/${sid2}/messages`, { text: "let's add flutter and dart as skills for this idea/project. Do a deep dive on each skill. I want to be able to ask you questions about implementation during development. Do not include react native for now." })).json();
const p2 = (b1.actions ?? []).map((a: any) => a.proposal);
const b1text = b1.messages.find((m: any) => m.role === "assistant").text;
transcript.push(`You (session 2): let's add flutter and dart as skills for this idea/project...`, `Bailey: ${b1text}`);
check("flutter+dart 'for this idea' -> 2 topic drafts titled by topic, linked to the idea, no React Native",
  p2.length === 2 && p2.every((p: any) => p.mode === "topic" && p.relatedIdeaId === ideaId) && /flutter/i.test(p2.map((p: any) => p.topic).join()) && /dart/i.test(p2.map((p: any) => p.topic).join()) && !/react/i.test(JSON.stringify(p2)),
  p2.map((p: any) => `${p.mode}:${p.topic} fit=${p.fit} rel=${p.relatedIdeaTitle} seed="${p.seed}"`));
check("draft labels show the real topic, not 'deep dive on this idea'", !/deep dive on this idea/i.test(b1text) && /Flutter/i.test(b1text) && /Dart/i.test(b1text), b1text);
check("seed carries intent + source hint", p2.every((p: any) => p.seed.includes(SOURCE_HINT) && /implement|develop/i.test(p.seed)));
const cf = await post("/skills/topic", { topic: p2[1].topic, seed: p2[1].seed, sessionId: sid2, relatedIdeaId: p2[1].relatedIdeaId });
const newId = cf.json().skillId;
check("confirm -> topic skill with its own title, linked to the idea", cf.statusCode === 202 && db.prepare(`SELECT title FROM skills WHERE id = ?`).pluck().get(newId) === p2[1].topic && n(`SELECT count(*) FROM skill_idea_links WHERE skill_id = '${newId}' AND idea_id = '${ideaId}'`) === 1);
check("anchor content (deep-dive focus) = seed", db.prepare(`SELECT i.content FROM topic_skills t JOIN ideas i ON i.id = t.anchor_idea_id WHERE t.skill_id = ?`).pluck().get(newId) === p2[1].seed);
const rel = (await app.inject({ method: "GET", url: `/ideas/${ideaId}/related-skills` })).json();
check("idea page lists the related skill", rel.skills.some((s: any) => s.id === newId), rel);
check("relatedIdeaId must be a real, non-anchor idea", (await post("/skills/topic", { topic: "Zig", seed: "Zig.", relatedIdeaId: "nope" })).statusCode === 404);
const b2 = (await post(`/chat/sessions/${sid2}/messages`, { text: "can you do a deep dive on this idea itself?" })).json();
const ip = [...(b2.actions ?? []).map((a: any) => a.proposal), b2.action?.proposal].filter(Boolean);
check("'deep dive on this idea itself' -> idea mode", ip.length >= 1 && ip.every((p: any) => p.mode === "idea" && p.ideaId === ideaId), JSON.stringify(ip).slice(0, 300));
await app.close();

// ---------- voice: multi-topic confirm ----------
const { createExplorer } = await import("./voice/explore.js");
const { embedTexts } = await import("./ai.js");
const topicCalls: string[] = [];
const ex = createExplorer({ db, model: MODEL, embed: xs => embedTexts(xs), llm: (m, o) => llm(m, o), captureIdea: async c => ({ id: "x", title: c }), createSkill: async () => ({ status: 202, body: { skillId: "s" } }),
  createIdea: async (t) => ({ id: ideaId, title: t }), createTopicSkill: async t => { topicCalls.push(t); return { status: 202, body: { skillId: "topic-" + topicCalls.length } }; }, generalAnswer: async () => "Yes, I am adding that as a skill. Flutter is a UI toolkit." });
const v1 = await ex.handle("test:intent", "What is Flutter used for?");
check("voice general answer passes the honesty guard", !CLAIM.test(v1.reply) && /UI toolkit/.test(v1.reply), v1.reply);
const v2 = await ex.handle("test:intent", "Add flutter and react native as skills.");
check("voice multi-topic: one combined confirmation", /^Start deep dives on .*flutter.* and .*react native.*\?$/i.test(v2.reply) && topicCalls.length === 0, v2.reply);
const v3 = await ex.handle("test:intent", "Yes.");
check("voice yes queues both topic skills", topicCalls.length === 2 && /queued deep dives on/i.test(v3.reply), `${v3.reply} ${JSON.stringify(topicCalls)}`);
const v4 = await ex.handle("test:intent", "Can you deep dive on Kotlin Multiplatform?");
check("voice 'can you deep dive on X' -> confirmation", /^Start a deep dive on Kotlin Multiplatform\?$/i.test(v4.reply), v4.reply);
await ex.handle("test:intent", "No.");
check("voice no -> nothing queued", topicCalls.length === 2);
console.log("WEB TRANSCRIPT\n  " + transcript.map(t => t.replace(/\n/g, "\n    ")).join("\n  "));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
