// Server-side voice answers for the bot integration (company-man branch). Deterministic: no model call, no APK change.
// Hooked into POST /voice/turn before the general chat pipeline. Handles:
//   "promote <idea> (to a project)"            -> POST /ideas/:id/promote logic, via 'voice'
//   "promote <idea> as a new project"          -> same, createNew (when a same-named project exists)
//   "link the idea <idea> to <project>"        -> same, linkProjectId
//   "what did Company Man think of <idea>"     -> latest idea review
//   "what came in from my bots"                -> GET /ideas/intake/recent (last 24 h)
//   "where was I on <project>"                 -> GET /projects/context
//   "brief me" / "keep me on track"            -> GET /briefing/on-track text
// Anything else returns null and the normal pipeline answers. Ambiguous idea names never act: Bailey asks which one.
import type Database from "better-sqlite3";
import { similarity, TASK_MATCH } from "./tasks.js";
import { createCompanyMan, PromoteError } from "./company-man.js";
import { recentBotIdeas } from "./idea-intake.js";
import { resolveProject, projectContext } from "./project-updates.js";
import { onTrackBriefing } from "./on-track.js";

export type BotVoiceIntent =
  | { kind: "promote"; query: string; createNew?: boolean; linkTo?: string } | { kind: "review"; query: string } | { kind: "recent" }
  | { kind: "project"; query: string } | { kind: "brief" };

const LEAD = /^\s*(?:(?:hey|ok|okay)[\s,]+)?(?:(?:bailey|baily|bailee|bayley)[\s,.!]+)?(?:please[\s,]+)?(?:(?:can|could|would) you\s+)?/i;
const clean = (s: string) => s.trim().replace(/^["'“”]+|["'“”]+$/g, "").trim();

export function detectBotVoiceIntent(text: string): BotVoiceIntent | null {
  const t = text.replace(LEAD, "").trim().replace(/[\s?.!]+$/, "").replace(/\s+please$/i, "").trim();
  let m: RegExpMatchArray | null;
  const SUFFIX = String.raw`\s+(?:to|as|into)\s+(?:a\s+)?(new\s+)?(?:project|team task|task)(?:\s+for the (?:dev(?:elopment)?\s+)?team)?`;
  // Richard's answer to "link or new?": "link the idea X to (the) Y (project)" / "promote (the idea) X and link it to Y"
  if ((m = t.match(/^(?:link\s+(?:the\s+|my\s+)?idea\s+(?:(?:called|about|named)\s+)?(.+?)|promote\s+(?:the\s+|my\s+)?(?:idea\s+)?(.+?)\s+and\s+link\s+it)\s+(?:to|with)\s+(?:the\s+)?(?:project\s+)?(.+?)(?:\s+project)?$/i)) && clean(m[1] ?? m[2] ?? "") && clean(m[3]!))
    return { kind: "promote", query: clean(m[1] ?? m[2]!), linkTo: clean(m[3]!) };
  // "promote" needs the word "idea" or a "to a project" ending, so everyday uses of the word fall through to normal chat.
  if ((m = t.match(new RegExp(String.raw`^promote\s+(?:the\s+|my\s+)?idea\s+(?:(?:called|about|named)\s+)?(.+?)(?:${SUFFIX})?$`, "i"))) && clean(m[1]!)) return { kind: "promote", query: clean(m[1]!), ...(m[2] ? { createNew: true } : {}) };
  if ((m = t.match(new RegExp(String.raw`^promote\s+(?:the\s+|my\s+)?(.+?)${SUFFIX}$`, "i"))) && clean(m[1]!)) return { kind: "promote", query: clean(m[1]!), ...(m[2] ? { createNew: true } : {}) };
  if ((m = t.match(/^what (?:did|does) company\s?man (?:think|say) (?:of|about)\s+(?:the\s+)?(?:idea\s+)?(.+)$/i)) && clean(m[1]!)) return { kind: "review", query: clean(m[1]!) };
  if (/^(?:what(?:'s)?\s+(?:came|has come|new|ideas came)\s+in\s+from|any new ideas from|what(?:'s| is) new from)\s+(?:my\s+|the\s+)?bots(?:\s+today)?$/i.test(t)) return { kind: "recent" };
  if ((m = t.match(/^where (?:was|am|were) i (?:on|with)\s+(?:the\s+)?(.+?)(?:\s+project)?$/i)) && clean(m[1]!)) return { kind: "project", query: clean(m[1]!) };
  if (/^(?:brief me|keep me on track|am i on track|what needs me|what needs my attention)(?:\s+today)?$/i.test(t)) return { kind: "brief" };
  return null;
}

type IdeaRow = { id: string; title: string };
export function matchIdea(db: Database.Database, query: string): { kind: "one" | "ambiguous" | "none"; top: IdeaRow[] } {
  const ideas = db.prepare(`SELECT id, title FROM ideas WHERE depth = 0 AND origin IN ('user','grok-bot')`).all() as IdeaRow[];
  const ranked = ideas.map(i => ({ i, s: similarity(query, i.title) })).filter(x => x.s >= TASK_MATCH.floor).sort((a, b) => b.s - a.s);
  if (!ranked.length) return { kind: "none", top: [] };
  if (ranked.length === 1 || ranked[0]!.s - ranked[1]!.s >= TASK_MATCH.margin) return { kind: "one", top: [ranked[0]!.i] };
  return { kind: "ambiguous", top: ranked.slice(0, 3).map(x => x.i) };
}

const list = (xs: string[]) => xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
const num = (n: number) => ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n] ?? String(n);

export function answerBotVoice(db: Database.Database, intent: BotVoiceIntent, deps: { now?: number } = {}): string | null {
  const cm = createCompanyMan(db);
  const pickIdea = (q: string, verb: string): { idea?: IdeaRow; reply?: string } => {
    const m = matchIdea(db, q);
    if (m.kind === "none") return { reply: `I couldn't find an idea called ${q}, Richard.` };
    if (m.kind === "ambiguous") return { reply: `I found a few close matches, Richard: ${list(m.top.map(i => i.title))}. Which one should I ${verb}?` };
    return { idea: m.top[0]! };
  };
  switch (intent.kind) {
    case "promote": {
      const p = pickIdea(intent.query, "promote"); if (!p.idea) return p.reply!;
      let linkProjectId: string | undefined;
      if (intent.linkTo) {
        const proj = resolveProject(db, intent.linkTo);
        if (!proj) return `I couldn't find a project called ${intent.linkTo}, Richard. Nothing was promoted.`;
        linkProjectId = proj.id;
      }
      try {
        const r = cm.promote(p.idea.id, { via: "voice", requestedBy: "richard", ...(linkProjectId ? { linkProjectId } : {}), ...(intent.createNew ? { createNew: true } : {}) });
        if (r.needsConfirmation)
          return `I found an existing project called ${r.candidate.name}, Richard. Should I link ${p.idea.title} to it, or make a new project? Say "link the idea ${p.idea.title} to ${r.candidate.name}", or "promote ${p.idea.title} as a new project". Nothing was created yet.`;
        const v = cm.viewPromotion(r.promotion);
        return r.created
          ? `Done, Richard. ${p.idea.title} is now ${v.createdProject ? "a new project" : "part of the project"} ${v.project?.name ?? ""}, and Company Man has a task to write the project brief.`
          : `${p.idea.title} was already promoted to ${v.project?.name ?? "a project"}, Richard. Nothing new was created.`;
      } catch (e) { if (e instanceof PromoteError) return `I couldn't promote that, Richard: ${e.message.toLowerCase()}.`; throw e; }
    }
    case "review": {
      const p = pickIdea(intent.query, "check"); if (!p.idea) return p.reply!;
      const r = cm.reviewsFor(p.idea.id)[0];
      if (!r) return `Company Man hasn't reviewed ${p.idea.title} yet, Richard.`;
      const bits = [`said ${r.verdict}`, r.priority ? `priority ${r.priority.replace("P", "P ")}` : null, r.score !== null ? `${r.score} out of 10` : null].filter(Boolean).join(", ");
      return `On ${p.idea.title}, Company Man ${bits}. ${r.notes}${r.first_milestone ? ` First milestone: ${r.first_milestone}.` : ""}`.replace(/\.\./g, ".");
    }
    case "recent": {
      const now = deps.now ?? Date.now();
      const ideas = recentBotIdeas(db, { limit: 10, sinceMs: now - 86_400_000 });
      if (!ideas.length) return "Nothing new from your bots in the last day, Richard.";
      const ready = ideas.filter(i => i.ready).length;
      const n = num(ideas.length);
      return `${n[0]!.toUpperCase() + n.slice(1)} ${ideas.length === 1 ? "idea" : "ideas"} came in from your bots in the last day: ${list(ideas.slice(0, 3).map(i => i.title))}. ${ready ? `${num(ready)[0]!.toUpperCase() + num(ready).slice(1)} ${ready === 1 ? "is" : "are"} already expanded.` : "None are expanded yet."}`;
    }
    case "project": {
      const proj = resolveProject(db, intent.query);
      if (!proj) return `I couldn't find a project called ${intent.query}, Richard.`;
      const c = projectContext(db, proj, 3);
      const parts = [`On ${proj.name}, Richard: it's ${proj.status}.`];
      if (c.updates[0]) parts.push(`Last update: ${c.updates[0].summary}`);
      const next = c.reported.nextStep?.value ?? proj.next_step; if (next) parts.push(`Next step: ${next}.`);
      if (c.reported.waitingOn?.value) parts.push(`Waiting on you: ${c.reported.waitingOn.value}.`);
      return parts.join(" ").replace(/\.\./g, ".");
    }
    case "brief":
      return onTrackBriefing(db, deps.now ? { now: deps.now } : {}).text;
  }
}
