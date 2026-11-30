// Idempotent migration: creates the approvals table + index iff missing (see approvals.ts). Safe to run repeatedly; never drops data.
// Usage (copy first): BRAIN_DB=/tmp/brain-approvals.sqlite npx tsx apps/api/src/migrate-approvals.ts
import Database from "better-sqlite3";
import { ensureApprovalTables, approvalState } from "./approvals.js";

const dbPath = process.env.BRAIN_DB ?? "./data/brain.sqlite";
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
const before = approvalState(db);
ensureApprovalTables(db);
console.log(JSON.stringify({ db: dbPath, before, after: approvalState(db) }));
db.close();
