# Company Man review and promote-idea flow (built on branch company-man)

Richard (2026-11-30 / 2026-12-01): Company Man is subordinate to Bailey and reviews ideas like a CEO. Richard promotes an
idea to a team project by phone tap or voice; it goes through Company Man as a project brief and is tracked in the
Command Center. Bots only suggest project status changes; Richard approves. Bots working on a project may run Mac
commands when the project needs it (so Company Man calls these loopback routes on the Mac mini).

## Routes (same guards as every route: loopback, or a device token over the tailnet)
Review
- `GET /reviews/queue?limit=5`: top-level ideas (Richard's or from bots) that are expanded and scored, not yet reviewed
  or promoted, newest first, each as a review packet.
- `GET /ideas/:id/review-packet`: idea, expansion children, evaluation (score = feasibility + relevance + novelty - cost,
  summary, requirements, limitations), up to 8 research findings, reviews, promotion.
- `POST /ideas/:id/reviews` `{reviewer, verdict: go|hold|drop, score?: 0-10, priority?: P1|P2|P3, notes, risks?,
  firstMilestone?, externalKey}`: 201 new, 200 repeat key (original kept), 409 key used for another idea, 404 unknown idea.
- `GET /ideas/:id/reviews`.

Promote
- `POST /ideas/:id/promote` `{via: phone|voice|chat|bot, requestedBy?: "richard", linkProjectId?, createNew?, projectName?, externalKey?}`
  (`projectId` is accepted as an alias of `linkProjectId`): one promotion per idea. In one transaction it uses
  `linkProjectId` if given, else the project the idea is already linked to, else creates a `planned` project named
  `projectName` or the idea title (description = idea + latest Company Man note). Richard's decision (Dec 1):
  if a project with that name already exists it is NEVER auto-linked: the reply is **409**
  `{needsConfirmation: true, created: false, candidateProject: {id, name, status, nextStep}, options: {link:
  {linkProjectId}, createNew: {createNew: true}}}` and nothing is written. Re-send with `linkProjectId` or
  `createNew: true` (a taken name then gets a numbered name, e.g. "Name (2)"). Sets `ideas.project_id` only where NULL;
  adds an open task "Project brief for <project> (Company Man)" (source `promote`). 201 new; 200 with the existing
  promotion if the idea was already promoted; 409 for a child idea or a key used for another idea; 404 unknown
  idea/project; 400 for createNew together with linkProjectId.
- `GET /promotions?needsBrief=1`: promotions whose brief task is still open (Company Man's to-do list).

Status suggestions (bots suggest, Richard decides)
- `POST /projects/updates` with a `status` that differs from the project's current status now also creates a pending
  suggestion (key `<update key>#status`). The project row is never changed by a bot.
- `GET /projects/status-suggestions?status=pending|approved|rejected|all`
- `POST /projects/status-suggestions/:id/approve` applies it only if still pending AND the project's status is still
  what it was when suggested (409 stale otherwise; Richard's newer change is kept). `.../reject` records the rejection.

Voice (server-side in `POST /voice/turn`, no model call, no APK change)
- "promote the idea X" / "promote X to a project": promotes when the name matches one idea clearly; asks "which one?"
  when ambiguous and does nothing; says so when not found. If a same-named project exists it asks link-or-new and
  creates nothing; Richard answers "link the idea X to <project>" or "promote X as a new project".
- "what did Company Man think of X", "what came in from my bots", "where was I on <project>", "brief me".

Briefing: `GET /briefing/on-track` now also lists pending status suggestions, promotions awaiting a brief, and reviews
from the last day.

## Company Man's loop
1. `GET /reviews/queue` -> review each packet -> `POST /ideas/:id/reviews`.
2. `GET /promotions?needsBrief=1` -> write the brief -> `POST /projects/updates` (summary = brief, nextStep, waitingOn,
   optional status = a suggestion only) -> `PATCH /tasks/<briefTask.id>` `{"status":"done"}`.

## Tables (additive, created iff missing; `migrate-company-man.ts`)
`idea_reviews`, `idea_promotions` (idea_id primary key = one per idea), `project_status_suggestions`.
Reused: `ideas.project_id`, `projects`, `tasks`, `idea_evaluations`, `research_findings`, `jobs`, `project_updates`.

## Still open
How Bailey hands a request to Company Man (group chat, webhook routine, or Richard forwarding). The server does not
depend on it: Company Man can simply poll the queue and `/promotions?needsBrief=1`.
