// Size-based rotation for logs/*.log (launchd StandardOutPath files).
// launchd keeps the log open in append mode, so we copy then truncate in place (copytruncate):
// the service keeps writing to the same inode and new lines start at offset 0.
// Keeps `keep` generations: name.log.1 (newest) .. name.log.N (oldest). Lines written between copy and truncate can be lost (rare, tiny).
import { readdirSync, statSync, copyFileSync, truncateSync, renameSync, existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LOG_MAX_BYTES = Number(process.env.LOG_MAX_BYTES ?? 5 * 1024 * 1024);
export const LOG_KEEP = Number(process.env.LOG_KEEP ?? 5);

export interface RotateResult { file: string; bytes: number }

export function rotateLogs(dir = resolve("logs"), maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP): RotateResult[] {
  const out: RotateResult[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".log")) continue;
    const file = join(dir, name);
    let size = 0;
    try { size = statSync(file).size; } catch { continue; }
    if (size < maxBytes || size === 0) continue;
    try { if (existsSync(`${file}.${keep}`)) unlinkSync(`${file}.${keep}`); } catch {}
    for (let i = keep - 1; i >= 1; i--) if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    copyFileSync(file, `${file}.1`);
    truncateSync(file, 0);
    out.push({ file: name, bytes: size });
  }
  return out;
}

/** Sizes of current and rotated logs (for the status page). */
export function logInventory(dir = resolve("logs")) {
  if (!existsSync(dir)) return [];
  const rows: { name: string; bytes: number; rotated: number; rotatedBytes: number; modifiedAt: number }[] = [];
  const names = readdirSync(dir);
  for (const name of names.filter(n => n.endsWith(".log"))) {
    try {
      const st = statSync(join(dir, name));
      const gens = names.filter(n => n.startsWith(`${name}.`) && /^\d+$/.test(n.slice(name.length + 1)));
      const rotatedBytes = gens.reduce((a, g) => { try { return a + statSync(join(dir, g)).size; } catch { return a; } }, 0);
      rows.push({ name, bytes: st.size, rotated: gens.length, rotatedBytes, modifiedAt: st.mtimeMs });
    } catch {}
  }
  return rows;
}

// CLI: tsx apps/api/src/log-rotate.ts [--max-bytes N]
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--max-bytes");
  const max = i > 0 ? Number(process.argv[i + 1]) : LOG_MAX_BYTES;
  const r = rotateLogs(resolve("logs"), max);
  console.log(r.length ? r.map(x => `rotated ${x.file} (${x.bytes} bytes)`).join("\n") : `nothing to rotate (threshold ${max} bytes)`);
}
