# Bot ideas intake (bot-ideas M1)

Grok bots (Bailey for now) send ideas from Richard's conversations down to the Second Brain, which expands, scores
and researches them locally with the existing workers (expansion, evaluation, research; local Ollama).

## Send an idea (on the Mac mini, loopback; no token needed. Tailnet callers need a device token.)

    curl -s -X POST http://127.0.0.1:3333/ideas/intake -H 'content-type: application/json' \
      -d '{"title":"...","content":"...","sourceBot":"bailey","conversationRef":"<chat or call id>","externalKey":"bailey:<conversation>:<slug>"}'

- New key: 201 `{created:true, idea, jobId, evaluationJobId, researchJobId, source}`; the idea is stored with origin `grok-bot`.
- Repeat key: 200 `{created:false, idea, source}`; nothing is created or queued again, and the stored idea is never changed.
- 400 on invalid input (strict body; externalKey is printable ASCII with no spaces, 3-300 chars).
- `POST /ideas` is unchanged.

## Schema (additive, idempotent)

New table `idea_sources` (external_key PK, idea_id, source_bot, conversation_ref, job ids, captured_at) plus two
indexes, created iff missing. The `ideas` table is not altered. Copy first:

    BRAIN_DB=/path/to/copy.sqlite npx tsx apps/api/src/migrate-idea-sources.ts

(The server also creates it on start.)

## M2-M4 server pieces (branch bot-ideas-next, stacked on bot-ideas)

- `GET /ideas/intake/recent?limit=10&sinceHours=24` (read-only): newest bot ideas with `expansion {status, childCount}`,
  `evaluation {status, score, summary}` (score = feasibility + relevance + novelty - cost), `research {status, findings}`, `ready`.
- `POST /projects/updates` (append-only, idempotent by externalKey): `{project (id or name), summary, status?, nextStep?,
  waitingOn?, sourceBot, conversationRef?, externalKey}`. 404 lists project names when the project is unknown.
  Updates never change the `projects` row; they are shown next to it.
- `GET /projects/context?project=<id or name>&updates=10` (read-only): project, latest reported status / next step /
  waiting-on, recent updates, linked ideas. For "where was I on X?".
- `GET /briefing/on-track?staleDays=14` (read-only): tasks overdue/due today, bot ideas from the last day, what is waiting
  on Richard, projects quiet for staleDays (no update, edit or git commit), ideas stuck in expansion, parked ideas,
  pending approvals, and a one-paragraph `text` for speaking.
- New table `project_updates` (iff missing): `npx tsx apps/api/src/migrate-project-updates.ts` with BRAIN_DB set.
