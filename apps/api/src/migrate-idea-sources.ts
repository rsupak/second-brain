// Idempotent migration: creates the idea_sources table + indexes iff missing (see idea-intake.ts). Safe to run repeatedly; never drops data.
// Usage (copy first): BRAIN_DB=/tmp/brain-copy.sqlite npx tsx apps/api/src/migrate-idea-sources.ts
import Database from "better-sqlite3";
import { ensureIdeaSourceTables, ideaSourceState } from "./idea-intake.js";

const dbPath = process.env.BRAIN_DB ?? "./data/brain.sqlite";
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
const before = ideaSourceState(db);
ensureIdeaSourceTables(db);
console.log(JSON.stringify({ db: dbPath, before, after: ideaSourceState(db) }));
db.close();
