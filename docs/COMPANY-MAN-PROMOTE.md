# Company Man review and promote-idea flow (design only; not built)

Richard (2026-11-30): Company Man is subordinate to Bailey. Bailey sends ideas to Company Man to review them like a CEO.
Richard can promote a Second Brain idea to a team project by telling Bailey; she sends it through Company Man as a fully
formed project for the development team, tracked in the Command Center.

## Open question first: the Bailey -> Company Man channel
Not verified yet. Grok Bot agents can read another of the owner's agents' transcripts (ReadTranscript/SearchTranscripts
with that agent's id), but no tool seen so far sends a message from one bot to another. Options to verify with Richard:
a Grok Bot group chat both bots are in, a routine on Company Man with a webhook trigger, or Richard forwarding.
Everything below works with any of these; the Second Brain side does not depend on the choice.

## Stage A: idea review by Company Man
1. Bailey picks ideas that are `ready` from `GET /ideas/intake/recent` (or any idea id) and builds a review packet from
   existing read-only routes: `GET /ideas/:id/tree` (expansion children), `GET /evaluations` (score, summary,
   requirements, limitations), `GET /ideas/:id/research` (verified findings).
2. Bailey sends the packet to Company Man. He returns: verdict (go / hold / drop), priority (P1-P3), a short CEO note,
   risks, and the first milestone.
3. Bailey records it: `POST /ideas/:id/reviews` (new, idempotent by externalKey) into a new table `idea_reviews`
   (idea_id, reviewer, verdict CHECK go|hold|drop, priority, note, risks, external_key UNIQUE, created_at). Additive, iff missing.
4. Shown on the dashboard idea page and in `/briefing/on-track` ("Company Man says go on X").

## Stage B: promote an idea to a team project
1. Richard tells Bailey, by voice or chat: "promote <idea> to a project". Bailey resolves the idea (title search via
   `GET /ideas`) and reads it back for confirmation.
2. Optional safety gate (reuses the bot-inbox approvals queue): Bailey posts an approval "Promote <idea> to a project?"
   (kind other, externalKey promote:<ideaId>); Richard taps Approve in Needs you. Recording a decision executes nothing;
   Bailey polls `GET /approvals/:id` and continues only on `approved`.
3. `POST /ideas/:id/promote` (new, idempotent by externalKey) does, in one transaction:
   - creates a project through the existing project store (`projects` table, status `planned`, description from the idea),
     or links to an existing project named in the request;
   - sets `ideas.project_id` (existing column, currently unused by bot ideas) only where it is NULL, so a link is never overwritten;
   - adds a task through the existing task store (`tasks`, source `promote`): "Company Man: project brief for <name>";
   - records the promotion row in a new `idea_promotions` table (idea_id UNIQUE, project_id, requested_by, external_key, created_at).
4. Bailey sends the idea, review and research to Company Man; he returns a project brief (goal, scope, milestones,
   team roles, risks, first next step). Bailey logs it with the existing M3 route `POST /projects/updates`
   (summary = brief, status = planned/active, nextStep, waitingOn) and marks the brief task done via `PATCH /tasks/:id`.
5. Tracking: the Command Center already lists projects with status, next step, idea count and activity (`GET /projects`,
   `GET /command-center`); `GET /projects/context` gives the brief and later updates; `/briefing/on-track` flags it when it stalls.

## Reuse summary
- Existing tables: `ideas` (project_id), `projects`, `tasks`, `idea_evaluations`, `research_findings`, `approvals` (bot-inbox branch).
- Existing routes: `GET /ideas`, `GET /ideas/:id/tree`, `GET /evaluations`, `GET /ideas/:id/research`, `GET /projects`,
  `PATCH /tasks/:id`, `GET /command-center`, `/approvals` (bot-inbox).
- From bot-ideas: `idea_sources`, `GET /ideas/intake/recent`, `project_updates`, `POST /projects/updates`,
  `GET /projects/context`, `GET /briefing/on-track`.
- New, small, additive: `idea_reviews` + `POST /ideas/:id/reviews`; `idea_promotions` + `POST /ideas/:id/promote`.

## Decisions for Richard
1. How Bailey reaches Company Man (group chat, webhook routine, or forwarding).
2. Whether promotion needs the phone approval tap (recommended) or Bailey's spoken read-back is enough.
3. Which development team receives the brief, and where (Command Center only, or also GitHub issues / Slack).
