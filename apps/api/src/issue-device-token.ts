// Issue a device token: hash is stored in the DB, the raw token is written to --out (mode 0600) and never printed.
// Usage: SECOND_BRAIN_NO_LISTEN=1 npx tsx apps/api/src/issue-device-token.ts --name s25 --out ./data/s25.token
import "dotenv/config";
import { writeFileSync, chmodSync, existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { createDeviceTokenStore, ensureDeviceTokenTables } from "./device-auth.js";

const args = process.argv.slice(2);
const get = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const name = get("--name");
const out = get("--out");
if (!name || !out) {
  console.error("Usage: issue-device-token.ts --name <device> --out <path>");
  process.exit(2);
}
const dbPath = process.env.BRAIN_DB ?? "./data/brain.sqlite";
if (!existsSync(dbPath)) { console.error("DB not found"); process.exit(2); }
const db = new Database(dbPath);
db.pragma("busy_timeout = 5000");
ensureDeviceTokenTables(db);
const store = createDeviceTokenStore(db);
const issued = store.issue(name);
const dest = resolve(out);
writeFileSync(dest, issued.token + "\n", { encoding: "utf8", mode: 0o600 });
chmodSync(dest, 0o600);
console.log(`Wrote token for device ${JSON.stringify(name)} (id ${issued.id}) to ${dest} (mode 0600). The token value is not logged.`);
db.close();
