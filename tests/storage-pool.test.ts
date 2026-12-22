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
import { restoreRedundantIndexes, version } from "../server/storage-schema.js";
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
    restoreRedundantIndexes(db);
    db.exec(
      "DELETE FROM storage_dictionaries WHERE kind LIKE '%:%'; PRAGMA user_version=4",
    );
  } finally {
    store.close();
  }
}

const indexes = (db: DatabaseSync) =>
  db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name",
    )
    .all()
    .map((row) => String(row.name));
const current = ["forecast_dates", "snapshot_export"];
const redundant = ["forecast_due", "forecast_pool", "snapshot_history"];

test("opening for writing removes redundant indexes for reuse, and reading leaves them alone", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gaugecraft-indexes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "source.sqlite");
  let store = new Store(path);
  assert.deepEqual(indexes(store.db), current);
  store.ingest(
    Array.from({ length: 300 }, (_, i) =>
      demoSnapshot(1792656000 + i * 1800, i % 5),
    ),
  );
  restoreRedundantIndexes(store.db);
  const pages = (name: string) =>
    Number(store.db.prepare(`PRAGMA ${name}`).get()![name]);
  const before = { total: pages("page_count"), free: pages("freelist_count") };
  store.close();
  const expected = fingerprint(path);

  store = new Store(path, { readOnly: true });
  assert.deepEqual(indexes(store.db), [...current, ...redundant].sort());
  store.close();

  store = new Store(path);
  assert.deepEqual(indexes(store.db), current);
  assert.equal(pages("page_count"), before.total);
  assert.ok(pages("freelist_count") >= before.free + 10);
  store.close();
  assert.deepEqual(fingerprint(path), expected);
});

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
  assert.deepEqual(indexes(store.db), current);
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
    assert.deepEqual(indexes(old), [...current, ...redundant].sort());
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

test("latest records and time windows match a full search and need no index beyond the primary keys", () => {
  const store = new Store(":memory:");
  const t = 1800000000;
  const live = (at: number, pool: number) => ({
    ...demoSnapshot(at, pool),
    mode: "live" as const,
  });
  try {
    // Uneven histories, a gap, observations off the half hour and a pool whose
    // latest observation was collected without a forecast.
    store.ingest([
      ...[0, 1, 2, 3, 9].map((i) => live(t - i * 1800 + 7, 0)),
      ...[1, 2, 5].map((i) => live(t - i * 1800 + 1799, 1)),
      live(t - 86400 * 40, 2),
      ...[0, 4].map((i) => demoSnapshot(t - i * 1800, 3)),
    ]);
    store.ingest([live(t + 1800, 1)], false);
    const rows = [...store.observations("live")];
    const newest = <T>(
      all: T[],
      pool: (x: T) => string,
      at: (x: T) => number,
    ) =>
      [...new Set(all.map(pool))]
        .map(
          (id) =>
            all.filter((x) => pool(x) === id).sort((a, b) => at(b) - at(a))[0],
        )
        .sort((a, b) => at(a) - at(b) || (pool(a) < pool(b) ? -1 : 1));
    const check = () => {
      assert.deepEqual(
        store.latest("live"),
        newest(
          rows,
          (s) => s.id,
          (s) => s.observedAt,
        ),
      );
      const frozen = new Map(
        newest(
          [...store.frozenForecasts("live")],
          (f) => f.poolId,
          (f) => f.madeAt,
        ).map((f) => [f.poolId, f]),
      );
      const inputs = store.latestMarketInputs("live");
      assert.equal(inputs.length, 3);
      for (const { snapshot, frozen: found } of inputs) {
        const last = frozen.get(snapshot.id)!;
        const current = last.input.observedAt === snapshot.observedAt;
        assert.equal(found?.id ?? null, current ? last.id : null);
      }
      for (const id of new Set(rows.map((s) => s.id)))
        for (const [from, to] of [
          [0, Number.MAX_SAFE_INTEGER],
          [t - 1800 + 7, t + 7],
          [t - 1800 + 8, t + 6],
          [t - 5 * 1800, t],
          [t + 1, t],
        ]) {
          const expected = rows.filter(
            (s) => s.id === id && s.observedAt >= from && s.observedAt <= to,
          );
          assert.deepEqual(store.history("live", id, from, to), expected);
          assert.deepEqual(
            store.latestInWindow("live", id, from, to),
            expected.at(-1),
          );
        }
    };
    restoreRedundantIndexes(store.db);
    check();
    store.db.exec(
      "DROP INDEX snapshot_history; DROP INDEX forecast_pool; DROP INDEX forecast_due",
    );
    check();
  } finally {
    store.close();
  }
});
