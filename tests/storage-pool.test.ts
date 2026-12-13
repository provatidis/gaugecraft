import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateSync, gzipSync, inflateSync } from "node:zlib";
import { demoSnapshot } from "../server/demo.js";
import {
  isGzip,
  isPoolRecord,
  RecordCodec,
  recordTables,
} from "../server/storage-codec.js";
import { fingerprint, migrateDatabase } from "../server/storage-maintenance.js";
import { repackRecords } from "../server/storage-repack.js";
import { version } from "../server/storage-schema.js";
import { Store } from "../server/store.js";

// Recreate a v4 DB mid-repack with both pre-v4 gzip and original zlib bodies.
function v4Fixture(path: string) {
  const store = new Store(path);
  const db = store.db;
  try {
    for (let i = 0; i < 10; i++) {
      const sample = demoSnapshot(1792656000 + i * 1800, i % 2);
      store.ingest([
        {
          ...sample,
          raw: { lp: sample.address, block: i, proof: "αβ".repeat(150) },
        },
      ]);
    }
    const codec = new RecordCodec(db);
    for (const table of recordTables) {
      const rows = db
        .prepare(`SELECT rowid,body FROM ${table} ORDER BY rowid`)
        .all();
      const write = db.prepare(`UPDATE ${table} SET body=? WHERE rowid=?`);
      const dictionary = codec.expand(table, rows[0].body as Uint8Array);
      db.prepare("INSERT INTO storage_dictionaries VALUES(?,?)").run(
        table,
        dictionary,
      );
      for (const row of rows) {
        const bytes = codec.expand(table, row.body as Uint8Array);
        write.run(
          Number(row.rowid) <= 5
            ? deflateSync(bytes, { level: 4, dictionary })
            : gzipSync(bytes),
          row.rowid,
        );
      }
      db.prepare("INSERT INTO storage_repack VALUES(?,5,10)").run(table);
    }
    db.exec(
      "DELETE FROM storage_dictionaries WHERE kind LIKE '%:%'; PRAGMA user_version=4",
    );
  } finally {
    store.close();
  }
}

test("v4 upgrades resume across mixed formats, preserve exact fingerprints and support offline v4 rollback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gaugecraft-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "source.sqlite");
  v4Fixture(path);
  const expected = fingerprint(path);
  const reader = new Store(path, { readOnly: true });
  assert.equal(version(reader.db), 4);
  assert.equal(reader.forecasts("demo").length, 10);
  reader.close();

  let store = new Store(path);
  assert.equal(version(store.db), 5);
  assert.equal(
    store.db.prepare("SELECT sum(last_rowid) n FROM storage_repack").get()!.n,
    0,
  );
  const partial = await repackRecords(store.db, 3, false);
  assert.equal(partial.scanned, 3);
  const rows = store.db
    .prepare("SELECT body FROM forecasts ORDER BY rowid")
    .all();
  assert.ok(isPoolRecord(rows[1].body as Uint8Array));
  assert.equal((rows[4].body as Uint8Array)[0], 0x78);
  assert.ok(isGzip(rows[6].body as Uint8Array));
  store.close();
  assert.deepEqual(fingerprint(path), expected);

  store = new Store(path);
  assert.equal((await repackRecords(store.db, 100, false)).scanned, 27);
  assert.equal((await repackRecords(store.db, 100, false)).scanned, 0);
  store.close();
  assert.deepEqual(fingerprint(path), expected);

  const rollback = join(dir, "rollback.sqlite");
  await migrateDatabase(path, rollback, 4);
  assert.deepEqual(fingerprint(rollback), expected);
  const old = new DatabaseSync(rollback, { readOnly: true });
  try {
    assert.equal(version(old), 4);
    for (const table of recordTables) {
      const dictionary = old
        .prepare("SELECT body FROM storage_dictionaries WHERE kind=?")
        .get(table)!.body as Uint8Array;
      for (const row of old.prepare(`SELECT body FROM ${table}`).iterate()) {
        const bytes = row.body as Uint8Array;
        if (!isGzip(bytes))
          assert.doesNotThrow(() => inflateSync(bytes, { dictionary }));
      }
    }
  } finally {
    old.close();
  }
});

test("pool dictionaries survive cache eviction and VACUUM, and missing dictionaries fail closed", () => {
  const store = new Store(":memory:");
  try {
    const codec = new RecordCodec(store.db);
    const record = (i: number) => ({
      id: "pool-" + i,
      proof: "abc".repeat(11000),
    });
    const initial = codec.encode("snapshots", record(0));
    for (let i = 1; i <= 270; i++) codec.encode("snapshots", record(i));
    store.db.exec("VACUUM");
    assert.deepEqual(codec.decode("snapshots", initial), record(0));
    const bad = Buffer.from(initial);
    bad[bad.length - 1] ^= 0xff;
    assert.throws(() => codec.decode("snapshots", bad));
    store.db.exec("DELETE FROM storage_dictionaries");
    codec.clear();
    assert.throws(
      () => codec.decode("snapshots", initial),
      /Missing storage dictionary/,
    );
  } finally {
    store.close();
  }
});
