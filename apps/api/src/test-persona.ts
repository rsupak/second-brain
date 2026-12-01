// Bailey's phone persona: prompt rules, spoken-text polish, canned rewrites. Pure; no DB, no network.
// Usage: npx tsx apps/api/src/test-persona.ts
import { PERSONA_SYSTEM, personaFastReply, CAPABILITIES_REPLY, WEATHER_REPLY, polishSpoken, rewriteCanned, stripMarkdown, replaceSir, cleanSpoken, sentences, wantsDetail, MAX_WORDS, MODEL_MAX_SENTENCES, MODEL_MAX_WORDS } from "./persona.js";
import { TASK_HINT } from "./voice/intent.js";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d?: unknown) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}`, d === undefined ? "" : typeof d === "string" ? d : JSON.stringify(d));
};
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const MD = /[*_`#>\[\]]|^\s*[-•]\s|^\s*\d+[.)]\s/m;

// Prompt (Dec 1 rewrite: warm, casual, spoken)
check("prompt: warm casual spoken style with contractions", /warm friend on a phone call/.test(PERSONA_SYSTEM) && /contractions/.test(PERSONA_SYSTEM));
check("prompt: one or two sentences by default", /one or two sentences/.test(PERSONA_SYSTEM));
check("prompt: name only now and then, never sir", /his name only now and then/.test(PERSONA_SYSTEM) && /never call him sir/.test(PERSONA_SYSTEM));
check("prompt: bans stock phrases", /very well, how may I assist you, or is there anything else/.test(PERSONA_SYSTEM));
check("prompt: ask back only when needed; follow the conversation", /Only ask a question back when you really need/.test(PERSONA_SYSTEM) && /the second one mean what was just talked about/.test(PERSONA_SYSTEM));
check("prompt forbids markdown/lists/emoji", /no markdown, lists, headings, emoji/.test(PERSONA_SYSTEM));
check("prompt: general know-how answered from common knowledge; never invent Richard's data or capabilities", /answer from common knowledge/.test(PERSONA_SYSTEM) && /Never invent facts about Richard's own life or data/.test(PERSONA_SYSTEM) && /never invent capabilities/.test(PERSONA_SYSTEM) && /I can't reach Grok Bot from here yet\./.test(PERSONA_SYSTEM));
check("cleanup: '4 p. m.' becomes '4 p.m.'", cleanSpoken("Jules' shift is at 4 p. m.") === "Jules' shift is at 4 p.m.", cleanSpoken("Jules' shift is at 4 p. m."));
check("prompt keeps ask-before-acting and no false action claims", /Ask before acting/.test(PERSONA_SYSTEM) && /Never claim you have performed an action/.test(PERSONA_SYSTEM));

// sir is dropped, not turned into Richard
const p1 = polishSpoken("Your open task is to schedule a meeting with the marketing team. Shall I proceed with that, sir?");
check("'Shall I proceed with that, sir?' drops sir", p1 === "Your open task is to schedule a meeting with the marketing team. Shall I proceed with that?", p1);
check("Sir at the start is dropped", polishSpoken("Sir, your calendar is clear.") === "Your calendar is clear.", polishSpoken("Sir, your calendar is clear."));
const p2 = polishSpoken("Good evening, Richard. All quiet today, sir.");
check("sir dropped; a greeting opener before the real answer is dropped too", p2 === "All quiet today.", p2);
check("a greeting on its own is kept", polishSpoken("Good evening, Richard.") === "Good evening, Richard.", polishSpoken("Good evening, Richard."));
check("no 'sir' survives in any mix", ["Yes sir.", "SIR, done.", "Right away, sir!", "As you wish, Sir.", "I do not have a story to tell you, sir. What would you like me to do?"].every(t => !/\bsir\b/i.test(polishSpoken(t)) && polishSpoken(t).length > 0), ["Yes sir.", "SIR, done.", "Right away, sir!"].map(t => polishSpoken(t)));
check("words containing 'sir' are untouched", replaceSir("Sirius is visible and desire is human.") === "Sirius is visible and desire is human.", replaceSir("Sirius is visible and desire is human."));

// cleanup of stock phrases
const c1 = cleanSpoken("Certainly, Richard. Your calendar is clear today. Is there anything else I can help you with?");
check("cleanup: stock opener and 'anything else' closer dropped", c1 === "Richard. Your calendar is clear today." || c1 === "Your calendar is clear today.", c1);
check("cleanup: 'How may I assist you today?' alone becomes a casual line", cleanSpoken("Hello Richard. How may I assist you today?") === "What's up?", cleanSpoken("Hello Richard. How may I assist you today?"));
check("cleanup: 'I need more context' filler dropped after the real question", cleanSpoken("Which second one are you referring to, Richard? I need a little more context to give you the right information.") === "Which second one are you referring to, Richard?", cleanSpoken("Which second one are you referring to, Richard? I need a little more context to give you the right information."));
check("cleanup: 'Very well.' opener dropped; 'Could you please' loses please", cleanSpoken("Very well. Could you please say that again?") === "Could you say that again?", cleanSpoken("Very well. Could you please say that again?"));
check("cleanup: butler 'Very well,' becomes 'Okay,' but 'works very well' keeps its meaning", cleanSpoken("That works very well. Very well, I'll leave it.") === "That works very well. Okay, I'll leave it.", cleanSpoken("That works very well. Very well, I'll leave it."));
check("cleanup: at most one ', Richard' per reply", (cleanSpoken("Sure, Richard. That's done, Richard.").match(/Richard/g) ?? []).length === 1, cleanSpoken("Sure, Richard. That's done, Richard."));
check("cleanup: an opener alone is kept", cleanSpoken("Certainly.") === "Certainly.");
check("cleanup: plain text untouched", cleanSpoken("Yep, that's at three.") === "Yep, that's at three.");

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

// canned replies: casual, no sir, no 'Very well', name not forced in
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
  "Sure. What's the task?",
  "Okay, never mind.",
];
for (const c of canned) {
  const r = polishSpoken(c);
  check(`canned rewritten casually: ${c.slice(0, 40)}`, r !== c && !/\bsir\b|Very well|Understood|\bRichard\b/i.test(r), r);
}
for (const c of ["Noted.", "Okay.", "Okay, I'll keep it.", "Okay, I won't save it."]) check(`short replies stay as they are: ${c}`, polishSpoken(c) === c, polishSpoken(c));
check("idea title preserved in rewrite", rewriteCanned("Got it. I saved your idea: Solar dehydrator.") === "Got it, saved your idea: Solar dehydrator.");
check("non-canned text is left alone", rewriteCanned("Added: call Andrew, due tomorrow.") === "Added: call Andrew, due tomorrow.");
check("task list empty keeps the dry wit", rewriteCanned("Your task list is empty.") === "Your task list's empty. Enjoy it while it lasts.");
check("empty calendar in persona voice", rewriteCanned("Nothing on your calendar today.") === "Your calendar's clear today.");
check("empty calendar for a named day left alone", rewriteCanned("Nothing on your calendar on Friday.") === "Nothing on your calendar on Friday.");
check("model replies: capped at 2 sentences / 45 words when asked", polishSpoken("One. Two. Three.", { maxSentences: MODEL_MAX_SENTENCES, maxWords: MODEL_MAX_WORDS }) === "One. Two.");

// fast replies: no guessing on weather or capabilities
for (const q of ["how's the weather", "What's the weather like today?", "Hey Bailey, will it rain tomorrow?", "what's the forecast"])
  check(`weather is declined plainly: ${q}`, personaFastReply(q) === WEATHER_REPLY, personaFastReply(q));
for (const q of ["what can you do", "What can you do?", "Bailey, what can you help me with?", "what are your capabilities"])
  check(`capabilities answered truthfully: ${q}`, personaFastReply(q) === CAPABILITIES_REPLY, personaFastReply(q));
for (const q of ["what's on my plate today", "tell me a joke", "add an idea: weather station on the roof", "remind me to check the forecast friday", "research home weather stations", "what can you do about my calendar tomorrow"])
  check(`not a fast reply: ${q}`, personaFastReply(q) === null, personaFastReply(q));
for (const r of [CAPABILITIES_REPLY, WEATHER_REPLY])
  check("fast reply already in persona voice (casual, no forced name)", polishSpoken(r) === r && !/\bRichard\b|\bsir\b/.test(r) && words(r) <= 40, r);

// idempotent (stored turn == spoken reply)
const samples = [p1, p3, md, long, wordy, ...canned, "Shall I proceed with that, sir?", "It is 6.57 p.m. Nothing is due today.", "Certainly, Richard. Your calendar is clear today. Is there anything else I can help you with?", "Hello Richard. How may I assist you today?", "Sure, Richard. That's done, Richard.", "Very well. Could you please say that again?"];
check("polishSpoken is idempotent", samples.every(s => polishSpoken(polishSpoken(s)) === polishSpoken(s)), samples.find(s => polishSpoken(polishSpoken(s)) !== polishSpoken(s)));
check("empty-ish input doesn't vanish", polishSpoken("🙂") !== undefined);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
