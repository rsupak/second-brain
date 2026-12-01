// Idempotent migration: creates project_updates + index iff missing (see project-updates.ts). Never drops data; projects is untouched.
// Usage (copy first): BRAIN_DB=/tmp/brain-copy.sqlite npx tsx apps/api/src/migrate-project-updates.ts
import Database from "better-sqlite3";
import { ensureProjectUpdateTables, projectUpdateState } from "./project-updates.js";

const dbPath = process.env.BRAIN_DB ?? "./data/brain.sqlite";
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
const before = projectUpdateState(db);
ensureProjectUpdateTables(db);
console.log(JSON.stringify({ db: dbPath, before, after: projectUpdateState(db) }));
db.close();
