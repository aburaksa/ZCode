#!/usr/bin/env node
/**
 * Diagnostik kompaksi ZCode — membaca payload CompactBoundary/CompactCompleted penuh.
 *
 * Tujuan: membuktikan secara pasti kenapa auto-compact terpicu berulang, dengan
 * mencetak angka kunci yang TIDAK tersedia di log CLI biasa:
 *   - postCompactTokenCount      : token context yang dilaporkan provider setelah compact
 *   - truePostCompactTokenCount  : estimasi lokal isi riwayat pasca-compact
 *   - willRetriggerNextTurn      : apakah pasca-compact sudah >= threshold (akan compact lagi)
 *   - preCompactTokenCount, keptMessageCount, groupsPreserved, autoCompactThreshold
 *
 * Sumber data (dibaca READ-ONLY, tidak pernah menulis):
 *   1) session event store SQLite : <dataRoot>/cli/db/db.sqlite  (tabel message/part)
 *   2) log CLI JSONL              : <dataRoot>/cli/log/zcode-<date>.jsonl
 *   dataRoot default = %USERPROFILE%\.zcode  (app terinstall);  --dev -> %USERPROFILE%\.zcode-dev-home
 *
 * Pemakaian:
 *   node scripts/diagnose-compact.mjs            # app terinstall (.zcode)
 *   node scripts/diagnose-compact.mjs --dev      # dev terisolasi (.zcode-dev-home)
 *   node scripts/diagnose-compact.mjs --session sess_xxx   # filter satu sesi
 *
 * Tidak butuh dependensi eksternal; memakai node:sqlite (Node >= 22).
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const useDev = args.includes("--dev");
const sessionFilterIdx = args.indexOf("--session");
const sessionFilter = sessionFilterIdx >= 0 ? args[sessionFilterIdx + 1] : undefined;

const dataRoot = useDev
  ? join(homedir(), ".zcode-dev-home")
  : join(homedir(), ".zcode");

const BOUNDARY_KEYS = [
  "preCompactTokenCount",
  "postCompactTokenCount",
  "truePostCompactTokenCount",
  "willRetriggerNextTurn",
  "keptMessageCount",
  "summarizedMessageCount",
  "groupsPreserved",
  "autoCompactThreshold",
  "compactReason",
  "trigger",
  "phase",
];

function grab(flat, key) {
  const m = flat.match(new RegExp('"' + key + '":\\s*([0-9]+|true|false|null|"[^"]*")'));
  return m ? m[1] : undefined;
}

function printBoundary(source, time, sessionId, data) {
  const flat = typeof data === "string" ? data : JSON.stringify(data);
  if (!/truePostCompactTokenCount|postCompactTokenCount|CompactBoundary/.test(flat)) return false;
  const out = {};
  for (const k of BOUNDARY_KEYS) {
    const v = grab(flat, k);
    if (v !== undefined) out[k] = v;
  }
  if (Object.keys(out).length === 0) return false;
  const post = Number(out.postCompactTokenCount);
  const thr = Number(out.autoCompactThreshold);
  console.log(`\n[${source}] ${time}  session=${sessionId}`);
  for (const k of BOUNDARY_KEYS) {
    if (out[k] !== undefined) console.log(`   ${k}: ${out[k]}`);
  }
  if (!Number.isNaN(post) && !Number.isNaN(thr)) {
    console.log(
      post >= thr
        ? "  <-- PASCA-COMPACT MASIH >= threshold (compact tidak membebaskan ruang; akan compact lagi)"
        : "  <-- pasca-compact di bawah threshold (sehat)",
    );
  }
  return true;
}

function scanSqlite(dbPath) {
  if (!existsSync(dbPath)) return 0;
  console.log(`\n=== SQLite session store: ${dbPath} ===`);
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    console.log(`   (gagal membuka: ${e.message})`);
    return 0;
  }
  let found = 0;
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((x) => x.name);
    for (const t of tables) {
      const cols = db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name);
      const dataCol = cols.find((c) => /data|payload|json|content|value/i.test(c));
      if (!dataCol) continue;
      let rows;
      try {
        rows = db
          .prepare(
            `SELECT * FROM "${t}" WHERE CAST("${dataCol}" AS TEXT) LIKE '%truePostCompactTokenCount%' ORDER BY rowid DESC LIMIT 40`,
          )
          .all();
      } catch {
        continue;
      }
      for (const r of rows) {
        const time = r.time_created ?? r.time_updated ?? r.created_at ?? "";
        const sid = r.session_id ?? "";
        if (sessionFilter && !String(sid).includes(sessionFilter)) continue;
        if (printBoundary(`sqlite:${t}`, time, sid, r[dataCol])) found++;
      }
    }
  } finally {
    db.close();
  }
  if (!found) console.log("   (tidak ada payload boundary di sqlite ini)");
  return found;
}

function scanJsonlDir(logDir) {
  if (!existsSync(logDir)) return 0;
  let found = 0;
  const files = readdirSync(logDir).filter((f) => f.endsWith(".jsonl")).sort();
  for (const f of files) {
    const full = join(logDir, f);
    let lines;
    try {
      lines = readFileSync(full, "utf8").split("\n").filter(Boolean);
    } catch {
      continue;
    }
    for (const line of lines) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      const sid = e.sessionId ?? "";
      if (sessionFilter && !String(sid).includes(sessionFilter)) continue;
      if (printBoundary(`jsonl:${f}`, e.timestamp, sid, line)) found++;
    }
  }
  return found;
}

console.log(`ZCode compact diagnostics`);
console.log(`data root : ${dataRoot}${useDev ? "  (dev isolated)" : ""}`);
if (sessionFilter) console.log(`filter    : session ~ "${sessionFilter}"`);

const cliDir = join(dataRoot, "cli");
let total = 0;
total += scanSqlite(join(cliDir, "db", "db.sqlite"));
total += scanJsonlDir(join(cliDir, "log"));

if (total === 0) {
  console.log(
    "\nTidak menemukan payload CompactBoundary. Jalankan sesi yang memicu auto-compact " +
      "lebih dulu (buka ZCode, kerjakan tugas berat sampai 'Auto compact completed' muncul), " +
      "lalu jalankan skrip ini lagi. Gunakan --dev bila memakai build dev terisolasi.",
  );
} else {
  console.log(`\nTotal boundary ditemukan: ${total}`);
  console.log(
    "Interpretasi: bila postCompactTokenCount >= autoCompactThreshold berulang, " +
      "compact tidak membebaskan ruang cukup (summary + preserved tail + overhead system/tools " +
      "sudah menyita window) — itulah penyebab compact terpicu berulang dan rapid-refill breaker trip.",
  );
}
