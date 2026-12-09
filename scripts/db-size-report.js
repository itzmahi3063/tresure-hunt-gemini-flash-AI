/**
 * READ-ONLY report: where is the MongoDB space going, and how many users are safe-TTL eligible?
 * Run on the VPS:   node scripts/db-size-report.js
 * Nothing is written or deleted.
 */
const fs = require("fs"), path = require("path");
const envFile = path.resolve(__dirname, "../.env");
if (fs.existsSync(envFile)) fs.readFileSync(envFile, "utf8").split("\n").forEach((l) => {
  const t = l.trim(); if (!t || t.startsWith("#")) return; const i = t.indexOf("="); if (i < 1) return;
  const k = t.slice(0, i).trim(); let v = t.slice(i + 1).trim().replace(/^["']|["']$/g, ""); if (!process.env[k]) process.env[k] = v;
});
const { getDb } = require("../lib/mongodb");
const { evaluateGhost, getConfig } = require("../lib/ttlManager");
const mb = (n) => (n / 1048576).toFixed(2).padStart(9) + " MB";

(async () => {
  const db = await getDb();
  const cols = await db.listCollections().toArray();
  const rows = [];
  for (const c of cols) {
    try {
      const s = await db.command({ collStats: c.name });
      rows.push({ name: c.name, count: s.count, data: s.size, store: s.storageSize, idx: s.totalIndexSize, avg: s.avgObjSize || 0 });
    } catch (_) {}
  }
  rows.sort((a, b) => (b.store + b.idx) - (a.store + a.idx));
  console.log("\nCOLLECTION".padEnd(28), "DOCS".padStart(9), "AVG(B)".padStart(8), "DATA".padStart(12), "STORAGE".padStart(12), "INDEXES".padStart(12));
  let total = 0;
  for (const r of rows) {
    total += r.store + r.idx;
    console.log(r.name.padEnd(27), String(r.count).padStart(9), String(Math.round(r.avg)).padStart(8), mb(r.data), mb(r.store), mb(r.idx));
  }
  console.log("TOTAL (storage + indexes):", mb(total));

  const cfg = getConfig();
  const cutoff = Date.now() - cfg.inactiveDays * 86400000;
  const users = db.collection("users");
  const total_u = await users.estimatedDocumentCount();
  let eligible = 0, scanned = 0; const why = {};
  const cur = users.find({}, { projection: undefined }).batchSize(1000);
  for await (const u of cur) {
    scanned++;
    const r = evaluateGhost(u, cutoff);
    if (r.ok) eligible++; else { const k = (r.reason || "").startsWith("unknown_field") ? r.reason : r.reason; why[k] = (why[k] || 0) + 1; }
  }
  console.log(`\nUSERS: ${total_u} total | ghost-eligible (never earned, inactive ${cfg.inactiveDays}d, before link checks): ${eligible}`);
  console.log("Kept because (top reasons):");
  Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 15).forEach(([k, v]) => console.log("  ", k.padEnd(28), v));
  console.log("\nAlso check sizes of: broadcast_deliveries, ipRegistry, users. Nothing was changed.");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
