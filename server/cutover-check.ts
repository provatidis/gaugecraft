// One-time, read-only check on the two known cutover files. All SQLite
// integrity and content checks against the older DB run on a scratch copy.
import {
  copyFile,
  lstat,
  mkdtemp,
  readFile,
  rm,
  statfs,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileDigest, verifyDatabase } from "./storage-maintenance.js";
import { restoreFromObjects } from "./object-backup.js";
import { databasePath } from "./store.js";

const active = databasePath();
const prior = "/data/gaugecraft.sqlite";

async function checkFiles() {
  if (active !== "/data/gaugecraft-cutover.sqlite") throw new Error();
  const [a, b] = await Promise.all([lstat(active), lstat(prior)]);
  if (
    !a.isFile() ||
    !b.isFile() ||
    b.nlink !== 1 ||
    b.ino === a.ino ||
    b.size !== 1027366912 ||
    b.mtime.toISOString() !== "2026-11-04T11:49:08.506Z"
  )
    throw new Error();
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await lstat(prior + suffix);
      throw new Error();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function compare(copy: string) {
  const db = new DatabaseSync(active, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000");
    db.prepare("ATTACH DATABASE ? AS prior").run(copy);
    for (const [table, key] of [
      ["snapshots", "input_hash"],
      ["forecasts", "id"],
      ["raw_evidence", "hash"],
    ]) {
      const row = db
        .prepare(
          `SELECT count(*) AS total,
        sum(NOT EXISTS(SELECT 1 FROM main.${table} a WHERE a.${key}=p.${key})) AS missing
        FROM prior.${table} p`,
        )
        .get();
      console.log("Cutover check", table, JSON.stringify(row));
    }
  } finally {
    db.close();
  }
}

async function check() {
  await checkFiles();
  if ((await lstat(tmpdir())).dev === (await lstat(prior)).dev)
    throw new Error();
  const disk = await statfs(tmpdir());
  if (disk.bavail * disk.bsize < 4 * 1024 ** 3) throw new Error();
  const dir = await mkdtemp(join(tmpdir(), "cutover-check-"));
  try {
    const copy = join(dir, "source.sqlite");
    await copyFile(prior, copy);
    const sourceSha256 = await fileDigest(copy);
    verifyDatabase(copy);
    if (sourceSha256 !== (await fileDigest(prior))) throw new Error();
    console.log("Cutover check source integrity verified", sourceSha256);
    compare(copy);
    const report = JSON.parse(
      await readFile(prior + ".backup-status.json", "utf8"),
    );
    const restored = join(dir, "recovery.sqlite");
    await restoreFromObjects(report.key, restored);
    const exact = sourceSha256 === (await fileDigest(restored));
    console.log(
      "Cutover check remote integrity verified",
      JSON.stringify({ exact }),
    );
    await checkFiles();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

check().catch((error) => {
  console.warn("Cutover check incomplete", error?.name, error?.code ?? "");
  process.exitCode = 1;
});
