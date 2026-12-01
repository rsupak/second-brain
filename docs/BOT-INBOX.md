# Bot inbox (bots -> phone), milestone 1

Bots post proposals into the existing approvals queue; they show up in Bailey's "Needs you" list and on the
dashboard (Operations). Richard approves or rejects on the phone; the bot reads the decision back. Recording a
decision never executes anything.

## How a bot posts (loopback on the Mac mini, no token needed; tailnet callers need a device token)

    curl -s -X POST http://127.0.0.1:3333/approvals \
      -H 'content-type: application/json' -H 'origin: http://127.0.0.1:3333' -H 'sec-fetch-site: same-origin' \
      -d '{"kind":"other","title":"Bot check-in: OK to proceed?","detail":"...","source":"<routine or run>","proposedBy":"grok-bot:<name>","externalKey":"grok-bot:<name>:<unique-per-item>"}'

- `kind`: one of message, memory, local_action, ingest, other (fixed by the table's CHECK constraint).
- `externalKey` (optional, printable ASCII, no spaces, max 200): idempotency key. A repeat POST with the same key
  returns the existing row with HTTP 200 and `"created": false`; it is never overwritten or reset to pending.
  A new item returns 201 and `"created": true`.

## How a bot reads the decision

    curl -s http://127.0.0.1:3333/approvals/<id>

`approval.status` is pending | approved | rejected, with `decidedAt`, `decidedBy`, `decisionNote`.

## Schema change (additive, idempotent)

`ALTER TABLE approvals ADD COLUMN external_key TEXT` only if the column is missing, plus
`CREATE UNIQUE INDEX IF NOT EXISTS approvals_external_key ON approvals(external_key) WHERE external_key IS NOT NULL`.
The table is never recreated and its CHECK constraints are untouched. Run on a copy first:

    BRAIN_DB=/path/to/copy.sqlite npx tsx apps/api/src/migrate-approvals.ts

(The server also runs this on start via `ensureApprovalTables`.)

## Not in this milestone

Phone -> bots (voice handoff, `bot_requests` queue, routine webhook ping) comes later and needs Richard's OK for the
cloud signal.
