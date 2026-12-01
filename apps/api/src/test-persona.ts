// Bailey's phone persona: prompt rules, spoken-text polish, canned rewrites. Pure; no DB, no network.
// Usage: npx tsx apps/api/src/test-persona.ts
import { PERSONA_SYSTEM, personaFastReply, CAPABILITIES_REPLY, WEATHER_REPLY, polishSpoken, rewriteCanned, stripMarkdown, replaceSir, sentences, wantsDetail, MAX_WORDS } from "./persona.js";
import { TASK_HINT } from "./voice/intent.js";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d));
};
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const MD = /[*_`#>\[\]]|^\s*[-•]\s|^\s*\d+[.)]\s/m;

// Prompt
check("prompt names Richard and forbids sir", /Address him as Richard, never as "sir"/.test(PERSONA_SYSTEM));
check("prompt keeps 1-3 sentences and ~40 words", /one to three short spoken sentences/.test(PERSONA_SYSTEM) && /about 40 words/.test(PERSONA_SYSTEM));
check("prompt forbids markdown/lists/emoji", /no markdown, lists, headings, emoji/.test(PERSONA_SYSTEM));
check("prompt forbids invented facts and asks for plain can't/don't-know", /Never invent facts/.test(PERSONA_SYSTEM) && /I can't reach Grok Bot from here yet, Richard/.test(PERSONA_SYSTEM));
check("prompt keeps ask-before-acting and no false action claims", /Ask before acting/.test(PERSONA_SYSTEM) && /Never claim you have performed an action/.test(PERSONA_SYSTEM));
check("prompt itself contains no 'sir' address", !/\bsir\b(?!")/i.test(PERSONA_SYSTEM.replace(/"sir"/g, "")));

// sir -> Richard
const p1 = polishSpoken("Your open task is to schedule a meeting with the marketing team. Shall I proceed with that, sir?");
check("'Shall I proceed with that, sir?' becomes Richard", p1 === "Your open task is to schedule a meeting with the marketing team. Shall I proceed with that, Richard?", p1);
check("Sir at the start becomes Richard", polishSpoken("Sir, your calendar is clear.") === "Richard, your calendar is clear.", polishSpoken("Sir, your calendar is clear."));
const p2 = polishSpoken("Good evening, Richard. All quiet today, sir.");
check("sir dropped when already named", p2 === "Good evening, Richard. All quiet today.", p2);
check("no 'sir' survives in any mix", ["Yes sir.", "SIR, done.", "Right away, sir!", "As you wish, Sir."].every(t => !/\bsir\b/i.test(polishSpoken(t))));
check("words containing 'sir' are untouched", replaceSir("Sirius is visible and desire is human.") === "Sirius is visible and desire is human.", replaceSir("Sirius is visible and desire is human."));

// markdown, lists, emoji
const md = "**Here's your day:**\n\n- Call Andrew at 3\n- Review the *budget*\n1. Dentist\n\n`code` and [a link](http://x) ✅🚀";
const p3 = polishSpoken(md, { detail: true });
check("markdown, bullets, numbering, code, links and emoji are stripped", !MD.test(p3) && !/✅|🚀|http/.test(p3), p3);
check("list items become spoken sentences", /Call Andrew at 3\./.test(stripMarkdown(md)) && /Review the budget\./.test(stripMarkdown(md)), stripMarkdown(md));
check("headings are stripped", stripMarkdown("## Today\nAll clear.") === "Today All clear.", stripMarkdown("## Today\nAll clear."));

// length cap
const long = "One thing. Two things. Three things. Four things. Five things.";
check("trims to 3 sentences", polishSpoken(long) === "One thing. Two things. Three things.", polishSpoken(long));
const wordy = Array.from({ length: 5 }, (_, i) => `Sentence ${i} has quite a few words in it to make it long enough for the cap.`).join(" ");
check(`hard word ceiling (${MAX_WORDS}) at a sentence boundary`, words(polishSpoken(wordy)) <= MAX_WORDS && /\.$/.test(polishSpoken(wordy)), polishSpoken(wordy));
check("detail requests allow more sentences", sentences(polishSpoken(long, { detail: true })).length === 5);
check("wantsDetail recognises asks for detail", wantsDetail("explain the plan in detail") && wantsDetail("walk me through it") && !wantsDetail("what's on my plate today"));
check("decimals and p.m. don't split sentences", sentences("It is 6.57 p.m. Nothing is due today. Call at 6 p.m. tomorrow.").length === 3, sentences("It is 6.57 p.m. Nothing is due today. Call at 6 p.m. tomorrow."));
check("e.g. doesn't split", sentences("Say a task, e.g. call Andrew. Then I'll add it.").length === 2);

// canned replies use Richard
const canned = [
  "Got it. I saved your idea: Solar dehydrator.",
  "Sorry, I couldn't save that idea.",
  TASK_HINT,
  "Sorry, I couldn't reach your calendar just now.",
  "I don't have your calendar connected yet.",
  "Your task list is empty.",
  "There's nothing to save yet. Tell me about it first.",
  "Sorry, I don't have a short answer for that.",
  "I couldn't find an idea like that. Try saying part of its title.",
  "Noted.",
];
for (const c of canned) {
  const r = polishSpoken(c);
  check(`canned uses Richard: ${c.slice(0, 40)}`, /\bRichard\b/.test(r) && !/\bsir\b/i.test(r) && r !== c, r);
}
check("idea title preserved in rewrite", rewriteCanned("Got it. I saved your idea: Solar dehydrator.") === "Done, Richard. Your idea is saved: Solar dehydrator.");
check("non-canned text is left alone", rewriteCanned("Added: call Andrew, due tomorrow.") === "Added: call Andrew, due tomorrow.");

check("empty calendar in persona voice", rewriteCanned("Nothing on your calendar today.") === "Your calendar is clear today, Richard.");
check("empty calendar for a named day left alone", rewriteCanned("Nothing on your calendar on Friday.") === "Nothing on your calendar on Friday.");

// fast replies: no guessing on weather or capabilities
for (const q of ["how's the weather", "What's the weather like today?", "Hey Bailey, will it rain tomorrow?", "what's the forecast"])
  check(`weather is declined plainly: ${q}`, personaFastReply(q) === WEATHER_REPLY, personaFastReply(q));
for (const q of ["what can you do", "What can you do?", "Bailey, what can you help me with?", "what are your capabilities"])
  check(`capabilities answered truthfully: ${q}`, personaFastReply(q) === CAPABILITIES_REPLY, personaFastReply(q));
for (const q of ["what's on my plate today", "tell me a joke", "add an idea: weather station on the roof", "remind me to check the forecast friday", "research home weather stations", "what can you do about my calendar tomorrow"])
  check(`not a fast reply: ${q}`, personaFastReply(q) === null, personaFastReply(q));
for (const r of [CAPABILITIES_REPLY, WEATHER_REPLY])
  check("fast reply already in persona voice", polishSpoken(r) === r && /\bRichard\b/.test(r) && words(r) <= 40, r);

// idempotent (stored turn == spoken reply)
const samples = [p1, p3, md, long, wordy, ...canned, "Shall I proceed with that, sir?", "It is 6.57 p.m. Nothing is due today."];
check("polishSpoken is idempotent", samples.every(s => polishSpoken(polishSpoken(s)) === polishSpoken(s)), samples.find(s => polishSpoken(polishSpoken(s)) !== polishSpoken(s)));
check("empty-ish input doesn't vanish", polishSpoken("🙂") !== undefined);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
