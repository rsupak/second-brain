// Idempotent migration for the company-man branch: idea_reviews, idea_promotions, project_status_suggestions (+ indexes),
// each created iff missing. Never drops or alters existing tables. Copy first:
//   BRAIN_DB=/tmp/brain-copy.sqlite npx tsx apps/api/src/migrate-company-man.ts
import Database from "better-sqlite3";
import { ensureCompanyManTables, companyManState } from "./company-man.js";
import { ensureStatusSuggestionTables } from "./status-suggestions.js";

const dbPath = process.env.BRAIN_DB ?? "./data/brain.sqlite";
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
const sugg = () => { const t = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_status_suggestions'`).get(); return { table: t, rows: t ? db.prepare(`SELECT count(*) FROM project_status_suggestions`).pluck().get() : 0 }; };
const before = { ...companyManState(db), project_status_suggestions: sugg() };
ensureCompanyManTables(db);
ensureStatusSuggestionTables(db);
console.log(JSON.stringify({ db: dbPath, before, after: { ...companyManState(db), project_status_suggestions: sugg() } }));
db.close();
