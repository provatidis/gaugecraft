// Temporary, operator-approved retirement of one pre-cutover copy.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statfsSync, unlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databasePath } from "./store.js";
import { fileDigest } from "./storage-maintenance.js";
import { restoreFromObjects } from "./object-backup.js";

const active = "/data/gaugecraft-cutover.sqlite";
const prior = "/data/gaugecraft.sqlite";
const receipt = prior + ".backup-status.json";
const sha = "ea768f76f496e9b561613beeb01736192bca3a5fb01b37244b66c40e739ff91f";

function requireMatch(ok: boolean, what: string) {
  if (!ok) throw new Error(what);
}

function guard() {
  requireMatch(
    createHash("sha256")
      .update(process.env.RAILWAY_ENVIRONMENT_ID ?? "")
      .digest("hex") ===
      "a317a952c127ae55ca00f159901c8a18aac698940552d0ccb8720ca6f56c6898" &&
      databasePath() === active &&
      process.env.BACKUP_ENABLED === "1" &&
      Date.now() >= Date.parse("2026-12-13T16:49:00Z") &&
      Date.now() < Date.parse("2026-12-13T16:58:00Z"),
    "deployment",
  );
  const live = lstatSync(active);
  const old = lstatSync(prior);
  const status = lstatSync(receipt);
  requireMatch(
    live.isFile() &&
      live.ino === 16 &&
      live.dev === old.dev &&
      live.size >= 3336007680,
    "active",
  );
  requireMatch(
    old.isFile() &&
      old.ino === 13 &&
      old.nlink === 1 &&
      old.size === 1027366912 &&
      old.mtime.toISOString() === "2026-11-04T11:49:08.506Z",
    "previous",
  );
  requireMatch(
    status.isFile() &&
      status.ino === 18 &&
      status.size === 175 &&
      status.mtime.toISOString() === "2026-11-04T11:58:35.988Z",
    "receipt",
  );
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    requireMatch(
      !lstatSync(prior + suffix, { throwIfNoEntry: false }),
      "journal",
    );
  }
  return readFileSync(receipt, "utf8");
}

function compare(restored: string) {
  const db = new DatabaseSync(active, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000");
    db.prepare("ATTACH DATABASE ? AS prior").run(restored);
    for (const [table, key, expected] of [
      ["snapshots", "input_hash", 214757],
      ["forecasts", "id", 214757],
      ["raw_evidence", "hash", 203897],
    ] as const) {
      const row = db
        .prepare(
          `SELECT count(*) AS total,
        sum(NOT EXISTS(SELECT 1 FROM main.${table} a WHERE a.${key}=p.${key})) AS missing
        FROM prior.${table} p`,
        )
        .get();
      requireMatch(row?.total === expected && row.missing === 0, table);
      console.log("Cutover retirement verified", table, expected);
    }
  } finally {
    db.close();
  }
}

async function retire() {
  const record = guard();
  const scratch = process.env.BACKUP_TEMP_DIR || tmpdir();
  const disk = statfsSync(scratch);
  requireMatch(
    lstatSync(scratch).dev !== lstatSync(active).dev &&
      disk.bavail * disk.bsize > 3 * 1024 ** 3,
    "scratch",
  );
  const dir = await mkdtemp(join(scratch, "verified-restore-"));
  try {
    const restored = join(dir, "restored.sqlite");
    await restoreFromObjects(JSON.parse(record).key, restored);
    requireMatch((await fileDigest(restored)) === sha, "remote hash");
    console.log("Cutover retirement verified R2 restore and SHA-256");
    compare(restored);
    requireMatch((await fileDigest(prior)) === sha, "local hash");
    requireMatch(guard() === record, "receipt changed");
    unlinkSync("/data/gaugecraft.sqlite");
    console.log(
      "Cutover retirement complete",
      JSON.stringify({
        releasedBytes: 1027366912,
        receiptPreserved: readFileSync(receipt, "utf8") === record,
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

retire().catch((error) => {
  console.warn(
    "Cutover retirement stopped",
    error?.name,
    error?.code ?? "",
    error?.message?.match(/^[a-z ]{1,20}$/)?.[0] ?? "",
  );
  process.exitCode = 1;
});
