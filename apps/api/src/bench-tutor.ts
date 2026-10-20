// Compares tutor models on seeded-bug code reviews. Local-only; read-only (no DB writes).
import { generateResponse } from "./ai.js";
import { tutorSystem, finishTutor, TUTOR_NUM_CTX } from "./voice/tutor.js";
import { SNIPPETS } from "./fixtures/tutor-snippets.js";
const models = (process.env.MODELS ?? "gemma4:e4b-it-qat,qwen3:4b").split(",");
const out: any[] = [];
for (const model of models) {
  for (const s of SNIPPETS) {
    const t0 = Date.now(); let raw = "";
    try { raw = await generateResponse([{ role: "system", content: tutorSystem(["Dart", "Flutter"], [], null) }, { role: "user", content: `Can you review this?\n\n\`\`\`${s.lang}\n${s.code}\n\`\`\`` }], { model, think: false, temperature: 0.2, numPredict: 1200, numCtx: TUTOR_NUM_CTX, timeoutMs: 240_000 }); } catch (e) { raw = "ERROR " + String(e); }
    const ms = Date.now() - t0; const leaked = /<think>|<\/think>/i.test(raw); const f = finishTutor(raw, [], "");
    const hit = s.bug.test(f.text), fenced = /```/.test(f.text);
    out.push({ model, snippet: s.name, ms, hit, fenced, leaked, chars: f.text.length });
    console.log(`${model.padEnd(18)} ${s.name.padEnd(38)} ${String(ms).padStart(6)}ms bug=${hit ? "Y" : "n"} fenced=${fenced ? "Y" : "n"} leakedThink=${leaked ? "Y" : "n"}`);
    if (process.env.SHOW) console.log("---\n" + f.text.slice(0, 1500) + "\n---");
  }
}
for (const m of models) { const r = out.filter(o => o.model === m); console.log(`SUMMARY ${m}: bugs ${r.filter(o => o.hit).length}/${r.length}, fenced ${r.filter(o => o.fenced).length}/${r.length}, leaked ${r.filter(o => o.leaked).length}, median ${r.map(o => o.ms).sort((a, b) => a - b)[Math.floor(r.length / 2)]}ms`); }
