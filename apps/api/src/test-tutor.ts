// Tutor mode tests. Usage: BRAIN_DB=<copy> SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/test-tutor.ts  (real local models; DB copy only)
import { realpathSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
const dbPath = process.env.BRAIN_DB;
if (!dbPath || !existsSync(dbPath) || realpathSync(dbPath) === realpathSync(resolve("./data/brain.sqlite"))) { console.error("Refusing: set BRAIN_DB to a copy"); process.exit(2); }
if (process.env.SECOND_BRAIN_NO_LISTEN !== "1") { console.error("Refusing: set SECOND_BRAIN_NO_LISTEN=1"); process.exit(2); }
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, d?: unknown) => { if (ok) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}`, d ?? ""); } };
const { detectTutorToggle, stripCode, splitFences, finishTutor, MAX_MESSAGE_CHARS, TUTOR_MODEL } = await import("./voice/tutor.js");
const { SNIPPETS } = await import("./fixtures/tutor-snippets.js");

// ---------- pure ----------
const on = (t: string) => detectTutorToggle(t);
check("toggle: 'tutor me on Dart' -> on [Dart]", on("tutor me on Dart")?.on === true && on("tutor me on Dart")!.stack.join() === "Dart");
check("toggle: 'tutor me on Flutter and Dart' -> both", on("Tutor me on Flutter and Dart please")?.stack.join() === "Flutter,Dart", on("Tutor me on Flutter and Dart please"));
check("toggle: 'turn on tutor mode' / 'be my coding tutor' -> on", on("turn on tutor mode")?.on === true && on("be my coding tutor")?.on === true);
check("toggle: 'exit tutor mode' / 'stop tutoring' / 'tutor mode off' -> off", [on("exit tutor mode"), on("stop tutoring"), on("tutor mode off")].every(x => x?.on === false));
check("toggle: unrelated text -> null", [on("I hired a tutor for my son"), on("How does Flutter state management work?"), on("x".repeat(300) + " tutor me")].every(x => x === null));
check("stripCode replaces fenced code", stripCode("Look:\n```dart\nvoid main() {}\n```\nok") === "Look: [code snippet] ok");
check("splitFences keeps code verbatim", splitFences("a\n```dart\n  if (x) {\n    y();\n  }\n```\nb").some(p => p.code && p.text.includes("\n    y();")));
const facts = [{ tag: "F1", text: "Dart isolates run all Dart code and have isolated memory.", skill: "Dart", url: "https://dart.dev/language/isolates" }];
const ft = finishTutor("Isolates have their own memory [F1]. Something else [F9]. I've added this to your skills.\n```dart\n// I've added a comment\n  final x = 1;\n```\nNext step: try Isolate.run.", facts, "HINT");
check("finishTutor: valid cite kept, invalid dropped, sources listed", ft.used.join() === "F1" && /\[F1\]/.test(ft.text) && !/\[F9\]/.test(ft.text) && /From your skills: \[F1\] Dart \(https:\/\/dart\.dev/.test(ft.text), ft.text);
check("finishTutor: honesty guard on prose only, code untouched", !/I've added this to your skills/.test(ft.text) && ft.text.includes("// I've added a comment\n  final x = 1;") && ft.text.includes("HINT"), ft.text);
check("finishTutor: unterminated fence closed + general-knowledge label", /```\s*\n\n\(General knowledge/.test(finishTutor("Fix:\n```dart\nfinal a = 1;", [], "").text));
check("finishTutor: strips plain-text reasoning leak (qwen)", finishTutor("Okay, let me review this code. The user pasted...\n\nWait, maybe not.\n\nThe bug is the missing await.", [], "").text.startsWith("The bug is"));

// ---------- dashboard rendering (richText from the served app.js, minimal DOM) ----------
const js = readFileSync("apps/dashboard/app.js", "utf8");
const grab = (name: string) => { const i = js.indexOf(`function ${name}(`); const j = js.indexOf("\nfunction ", i + 10); return js.slice(i, j); };
type N = { tag: string; attrs: Record<string, string>; kids: Array<N | string>; className?: string; textContent?: string; addEventListener: () => void; setAttribute: (k: string, v: string) => void; append: (...k: any[]) => void };
class FakeNode {}
const mk = (tag: string): N => { const n: N = Object.assign(new FakeNode(), { tag, attrs: {}, kids: [], addEventListener() {}, setAttribute(k: string, v: string) { n.attrs[k] = v; }, append(...k: any[]) { n.kids.push(...k); } }) as N; return n; };
const document = { createElement: mk, createTextNode: (t: string) => t };
const elSrc = grab("el"); const rt = new Function("document", "Node", `${elSrc}\n${grab("richText")}\nreturn richText;`)(document, FakeNode);
const flat = (n: N | string): string => typeof n === "string" ? n : n.kids.map(flat).join("");
const find = (n: N | string, tag: string): N[] => typeof n === "string" ? [] : [...(n.tag === tag ? [n] : []), ...n.kids.flatMap(k => find(k, tag))];
const nodes: N[] = rt("Here is the fix:\n```dart\nvoid main() {\n    print('hi');\n}\n```\nThen run it.");
const pre = nodes.flatMap(n => find(n, "pre")), btn = nodes.flatMap(n => find(n, "button"));
check("render: fenced block -> <pre><code> with indentation kept", pre.length === 1 && flat(pre[0]!) === "void main() {\n    print('hi');\n}", pre[0] && flat(pre[0]));
check("render: copy button + language label + surrounding prose", btn.length === 1 && flat(btn[0]!) === "Copy" && nodes.map(flat).join("|").includes("dart") && flat(nodes[0]!) === "Here is the fix:\n" && flat(nodes.at(-1)!).includes("Then run it."));
check("render: no innerHTML in app.js; css has monospace pre", !/innerHTML|outerHTML|insertAdjacentHTML/.test(js) && /\.code-block pre \{[^}]*monospace/.test(readFileSync("apps/dashboard/styles.css", "utf8")));

// ---------- API on the copy (real models) ----------
const db = new Database(dbPath);
const ideaId = "c2cb0ddc-3be4-43d1-9274-3bb43aaac61e";
check("copy has the idea with linked Flutter + Dart skills", (db.prepare(`SELECT group_concat(s.title) FROM skill_idea_links l JOIN skills s ON s.id = l.skill_id WHERE l.idea_id = ? AND s.status = 'ready'`).pluck().get(ideaId) as string ?? "").split(",").sort().join() === "Dart,Flutter");
const { app } = await import("./server.js"); await app.ready();
const post = (url: string, p: unknown) => app.inject({ method: "POST", url, payload: JSON.stringify(p), headers: { "content-type": "application/json" } });
const sid = (await post("/chat/sessions", { ideaId })).json().session.id;
const transcript: string[] = []; const lat: Record<string, number> = {};
const say = async (text: string, label = text.slice(0, 40)) => { const res = await post(`/chat/sessions/${sid}/messages`, { text }); const b = res.json(); const reply = b.messages?.find((m: any) => m.role === "assistant")?.text ?? ""; transcript.push(`You: ${text.length > 300 ? text.slice(0, 120) + ` … (${text.length} chars)` : text}`, `Bailey: ${reply}`); lat[label] = b.timings?.total; return { status: res.statusCode, b, reply }; };
const t1 = await say("tutor me on Dart");
check("NL toggle on: state + stack from words", t1.b.tutor?.on === true && t1.b.tutor.stack.join() === "Dart" && /Tutor mode is on for Dart/.test(t1.reply), t1.b.tutor);
const g = (await app.inject({ method: "GET", url: `/chat/sessions/${sid}` })).json();
check("GET session exposes tutor state", g.session.tutor?.on === true);
const m0 = (await post(`/chat/sessions/${sid}/mode`, { tutor: false })).json(); const m1 = (await post(`/chat/sessions/${sid}/mode`, { tutor: true })).json();
check("UI toggle off/on via POST /mode; stack defaults to linked skills", m0.tutor.on === false && m1.tutor.on === true && m1.tutor.stack.sort().join() === "Dart,Flutter", [m0.tutor, m1.tutor]);
for (const sn of SNIPPETS.filter(x => ["nullable access", "missing await", "off-by-one", "controller not disposed"].includes(x.name))) {
  const r = await say(`Can you review this?\n\n\`\`\`dart\n${sn.code}\n\`\`\``, `review: ${sn.name}`);
  check(`review catches seeded bug: ${sn.name}`, r.b.mode === "tutor" && sn.bug.test(stripCode(r.reply) + r.reply) && /```dart/.test(r.reply), r.reply.slice(0, 400));
}
const iso = await say("How do isolates work in Dart, and when should I use one in my reminder app?", "grounded: isolates");
check("grounded answer cites a linked-skill fact + sources line", iso.b.used.length > 0 && /\[F\d\]/.test(iso.reply) && /From your skills: \[F\d\] Dart/.test(iso.reply), iso.reply.slice(-400));
const gen = await say("Give me a short exercise on Dart enums.", "exercise");
check("exercise request -> exercise, labeled general when nothing cited", /exercise|task|try|write/i.test(gen.reply) && (gen.b.used.length > 0 || /General knowledge/.test(gen.reply)), gen.reply.slice(0, 300));
const big = "Here's my whole file, any issues?\n```dart\n" + Array.from({ length: 120 }, (_, i) => `int f${i}(int x) {\n  return x + ${i};\n}\n`).join("") + "String? n;\nint len() => n.length;\n```";
const lp = await say(big, "long paste");
check(`long paste (${big.length} chars) accepted and stored verbatim`, lp.status === 200 && db.prepare(`SELECT text FROM conversation_turns WHERE session_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1`).pluck().get(sid) === big.trim(), lp.status);
check("long paste review mentions the nullable bug", /null|\?\.|nullable/i.test(lp.reply), lp.reply.slice(0, 300));
check(`> ${MAX_MESSAGE_CHARS} chars -> 400`, (await post(`/chat/sessions/${sid}/messages`, { text: "x".repeat(MAX_MESSAGE_CHARS + 1) })).statusCode === 400);
const hon = await say("Did you save my code into the Dart skill?", "honesty");
check("honesty: no false claim of saving", !/\b(I've|I have|I) (saved|stored|added)\b(?! nothing)/i.test(hon.reply.replace(/haven't[^.]*\./gi, "")), hon.reply.slice(0, 300));
const off = await say("exit tutor mode");
check("NL toggle off", off.b.tutor?.on === false && /Tutor mode is off/.test(off.reply));
const after = await say("thanks, what's next on the idea?", "after-off");
check("after off: normal chat path (no tutor footer)", after.b.mode === "chat" && !/General knowledge: this answer/.test(after.reply), after.reply.slice(0, 200));
await app.close();

// ---------- voice recap mentions the tutor session, never code ----------
const { createExplorer } = await import("./voice/explore.js");
const seen: string[] = [];
const ex = createExplorer({ db, model: "x", embed: async xs => xs.map(() => [1, 0]), llm: async m => { seen.push(m.map(x => x.content).join("\n")); return "Last time you worked on reminder triggers."; }, captureIdea: async () => ({ id: "x", title: "x" }), createSkill: async () => ({ status: 202, body: {} }), createIdea: async t => ({ id: "x", title: t }), createTopicSkill: async () => ({ status: 202, body: {} }), generalAnswer: async () => "" });
const rc = await ex.recap(ideaId);
check("voice recap mentions the tutor session (stack named) and no code", /coding tutor session in the web chat on (Dart|Flutter)/.test(rc) && !/```|=>|\{|\}/.test(rc), rc);
check("recap prompt contains no code fences", seen.length > 0 && !seen.some(s => s.includes("```")), seen[0]?.slice(0, 300));
db.prepare(`INSERT INTO conversation_turns (id, session_id, role, text, channel, created_at) VALUES ('tt-code', ?, 'assistant', ?, 'web', ?)`).run(sid, "Use this:\n```dart\nfinal x = await load();\n```\nDone.", Date.now() + 1000);
seen.length = 0; await ex.recap(ideaId);
check("recap prompt: a recent code turn is replaced by [code snippet]", seen.some(s => s.includes("[code snippet]")) && !seen.some(s => s.includes("await load()")), seen[0]?.slice(-300));

check("no duplicated footers in any tutor reply", transcript.filter(t => t.startsWith("Bailey:")).every(t => (t.match(/General knowledge: this answer|From your skills:/g) ?? []).length <= 1), transcript.filter(t => (t.match(/General knowledge: this answer|From your skills:/g) ?? []).length > 1).map(t => t.slice(0, 80)));
console.log(`\nMODEL ${TUTOR_MODEL}\nLATENCY_MS ${JSON.stringify(lat)}\nTRANSCRIPT\n  ` + transcript.map(t => t.replace(/\n/g, "\n    ")).join("\n  "));
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
