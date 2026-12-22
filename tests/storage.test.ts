import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm, readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync, gunzipSync } from "node:zlib";
import { createServer, get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { RecordCodec, recordTables } from "../server/storage-codec.js";
import { repackRecords } from "../server/storage-repack.js";
import { version } from "../server/storage-schema.js";
import { Store } from "../server/store.js";
import { demoSnapshot } from "../server/demo.js";
import { forecast } from "../src/analysis/forecast.js";
import {
  createBackup,
  restoreBackup,
  fingerprint,
  migrateDatabase,
  fileDigest,
} from "../server/storage-maintenance.js";
import {
  backupToObjects,
  restoreFromObjects,
  type ObjectStorage,
} from "../server/object-backup.js";
import { handler } from "../server/http.js";
import {
  PROSPECTIVE_GRACE,
  PROSPECTIVE_START,
} from "../src/shared/prospective.js";
import { csvLines, inTurns, toCsv } from "../server/csv.js";
const t = 1792656000;
function legacy(path: string, mismatched = false) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE snapshots(mode TEXT,pool_id TEXT,bucket INTEGER,at INTEGER,chain_id INTEGER,block TEXT,body TEXT,PRIMARY KEY(mode,pool_id,bucket));
    CREATE INDEX snapshot_history ON snapshots(mode,pool_id,at);
    CREATE TABLE forecasts(id TEXT PRIMARY KEY,mode TEXT,pool_id TEXT,made_at INTEGER,due_at INTEGER,body TEXT);
    CREATE INDEX forecast_dates ON forecasts(mode,made_at,due_at);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,startedAt INTEGER,finishedAt INTEGER,chainId INTEGER,mode TEXT,status TEXT,poolCount INTEGER,error TEXT);
    CREATE TABLE decisions(mode TEXT,bucket INTEGER,at INTEGER,body TEXT,PRIMARY KEY(mode,bucket));
    CREATE TABLE leases(name TEXT PRIMARY KEY,until INTEGER,owner TEXT,pid INTEGER);
    PRAGMA user_version=2;`);
  for (const mode of ["live", "demo"] as const) {
    const s = {
      ...demoSnapshot(t),
      mode,
      raw: {
        exact: "12345678901234567890",
        unicode: "Ελλάδα",
        source: [null, 0, false],
      },
    };
    const f = forecast(s, [s]);
    if (mismatched) f.input = { ...s, allocation: 1 };
    db.prepare("INSERT INTO snapshots VALUES(?,?,?,?,?,?,?)").run(
      mode,
      s.id,
      Math.floor(t / 1800),
      t,
      s.chainId,
      s.block,
      JSON.stringify(s),
    );
    db.prepare("INSERT INTO forecasts VALUES(?,?,?,?,?,?)").run(
      f.id,
      mode,
      s.id,
      f.madeAt,
      f.dueAt,
      JSON.stringify(f),
    );
  }
  db.prepare("INSERT INTO decisions VALUES(?,?,?,?)").run(
    "live",
    1,
    t,
    JSON.stringify({ highestApr: "frozen choice" }),
  );
  db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,?)").run(
    1,
    t,
    t + 5,
    8453,
    "live",
    "success",
    1,
    null,
  );
  db.close();
}

test("offline migration preserves every logical record and refuses to overwrite its source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-migration-"));
  try {
    const old = join(dir, "old.sqlite"),
      next = join(dir, "next.sqlite");
    legacy(old);
    const before = fingerprint(old),
      hash = await fileDigest(old);
    assert.throws(() => new Store(old), /offline migration/);
    await migrateDatabase(old, next);
    assert.deepEqual(fingerprint(next), before);
    assert.equal(await fileDigest(old), hash);
    const db = new Store(next);
    const data = db.db
      .prepare("SELECT body,input_hash FROM forecasts LIMIT 1")
      .get()!;
    assert.equal(
      new RecordCodec(db.db).decode<{ input?: unknown }>("forecasts", data.body)
        .input,
      undefined,
    );
    assert.equal(
      db.forecasts("live")[0].input.raw.exact,
      "12345678901234567890",
    );
    assert.equal(db.ingest([demoSnapshot(t)]), 0);
    db.close();
    await assert.rejects(migrateDatabase(old, next), /already exists/);
    await assert.rejects(migrateDatabase(old, old), /already exists/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("a mismatched frozen input aborts migration without installing a partial destination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-abort-"));
  try {
    const old = join(dir, "old.sqlite"),
      next = join(dir, "next.sqlite");
    legacy(old, true);
    const before = await fileDigest(old);
    await assert.rejects(migrateDatabase(old, next), /does not match/);
    await assert.rejects(access(next));
    assert.equal(await fileDigest(old), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("streamed backup restores exact records and rejects corruption and existing destinations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-backup-"));
  try {
    const source = join(dir, "source.sqlite"),
      archive = join(dir, "backup.gz"),
      restored = join(dir, "restore.sqlite");
    const db = new Store(source);
    db.ingest([demoSnapshot(t)]);
    db.close();
    await createBackup(source, archive);
    await restoreBackup(archive, restored);
    assert.deepEqual(fingerprint(restored), fingerprint(source));
    await assert.rejects(restoreBackup(archive, source), /already exists/);
    await writeFile(archive, Buffer.from("truncated"));
    await assert.rejects(
      restoreBackup(archive, join(dir, "bad.sqlite")),
      /checksum or size/,
    );
    await assert.rejects(access(join(dir, "bad.sqlite")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("external backups publish their manifest only after verified read-back and restore completely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-objects-"));
  try {
    const source = join(dir, "source.sqlite");
    const db = new Store(source);
    db.ingest([
      { ...demoSnapshot(Math.floor(Date.now() / 1000)), mode: "live" },
    ]);
    db.close();
    const objects = new Map<string, Buffer>();
    const storage: ObjectStorage = {
      async put(key, file) {
        objects.set(key, await readFile(file));
      },
      async read(key) {
        if (!objects.has(key)) throw new Error("missing");
        return (async function* () {
          yield objects.get(key)!;
        })();
      },
    };
    const saved = await backupToObjects(source, storage);
    assert.equal([...objects.keys()].at(-1), `${saved.key}/manifest.json`);
    assert.equal(saved.evidence.records, 1);
    const evidence = JSON.parse(
      gunzipSync(objects.get(`${saved.key}/evidence.ndjson.gz`)!).toString(),
    );
    assert.equal(evidence.raw.fixture, true);
    const restored = join(dir, "restored.sqlite");
    await restoreFromObjects(saved.key, restored, storage);
    assert.deepEqual(fingerprint(restored), fingerprint(source));
    const failed = new Map<string, Buffer>();
    const corrupt: ObjectStorage = {
      async put(key, file) {
        failed.set(key, await readFile(file));
      },
      async read() {
        return (async function* () {
          yield Buffer.from("corrupt");
        })();
      },
    };
    await assert.rejects(
      backupToObjects(source, corrupt),
      /verification failed/,
    );
    assert.equal(
      [...failed.keys()].some((k) => k.endsWith("manifest.json")),
      false,
    );
    assert.deepEqual(fingerprint(restored), fingerprint(source));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("CSV rows are generated lazily and retain the existing export format", () => {
  let read = 0;
  function* rows() {
    for (let i = 0; i < 3; i++) {
      read++;
      yield demoSnapshot(t + i * 1800);
    }
  }
  const stream = csvLines(rows());
  stream.next();
  assert.equal(read, 0);
  stream.next();
  assert.equal(read, 1);
  assert.equal(
    [...csvLines([demoSnapshot(t)])].join(""),
    toCsv([demoSnapshot(t)]),
  );
});
test("a long export lets other work run, keeps every row in order and closes its source when abandoned", async () => {
  let closed = 0;
  function* slowRows() {
    try {
      for (let i = 0; i < 30; i++) {
        const until = performance.now() + 2;
        while (performance.now() < until);
        yield i;
      }
    } finally {
      closed++;
    }
  }
  let turns = 0;
  const other = setInterval(() => turns++, 1);
  try {
    const rows: number[] = [];
    for await (const row of inTurns(slowRows(), 5)) rows.push(row);
    assert.deepEqual(
      rows,
      Array.from({ length: 30 }, (_, i) => i),
    );
    assert.ok(turns >= 3, `other work ran ${turns} times`);
    for await (const row of inTurns(slowRows(), 5)) if (row === 10) break;
    assert.equal(closed, 2);
  } finally {
    clearInterval(other);
  }
});
test("hosted API remains read-only, distinguishes liveness from stale data, and streams bounded history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-http-"));
  const path = join(dir, "db.sqlite"),
    db = new Store(path);
  db.ingest([
    { ...demoSnapshot(t), mode: "live" },
    { ...demoSnapshot(t - 31 * 86400), mode: "live" },
  ]);
  let clock = t + 76 * 60;
  const frozen = t - 90 * 86400;
  db.ingest([
    demoSnapshot(t, 1),
    ...[0, 1, 2, 30, 31].map((days) => demoSnapshot(frozen - days * 86400)),
  ]);
  const server = createServer(
    handler(db, {
      hosts: ["127.0.0.1"],
      origins: ["https://provatidis.com"],
      collectorEnabled: false,
      database: path,
      now: () => clock,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${root}/health/live`)).status, 200);
    assert.equal((await fetch(`${root}/health/data`)).status, 503);
    const robots = await fetch(`${root}/robots.txt`);
    assert.equal(
      robots.headers.get("content-type"),
      "text/plain; charset=utf-8",
    );
    assert.equal(
      await robots.text(),
      "User-agent: *\nDisallow: /api/export.csv\n",
    );
    assert.equal(
      (await fetch(`${root}/api/state`, { method: "POST" })).status,
      405,
    );
    const rejectedHost = await new Promise<number | undefined>(
      (resolve, reject) => {
        httpGet(
          `${root}/api/state`,
          { headers: { Host: "untrusted.test" } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        ).on("error", reject);
      },
    );
    assert.equal(rejectedHost, 403);
    const state = await fetch(`${root}/api/state`, {
      headers: { Origin: "https://provatidis.com" },
    });
    assert.equal(
      state.headers.get("access-control-allow-origin"),
      "https://provatidis.com",
    );
    const full = await state.json();
    assert.equal(full.collectionKind, "persistent-service");
    const url = `${root}/api/state?view=overview`;
    const first = await fetch(url);
    const etag = first.headers.get("etag")!;
    assert.equal(first.headers.get("content-encoding"), "gzip");
    const overview = await first.json();
    const { coverage, forecast, ...row } = full.markets[0];
    const { input, ...compactForecast } = forecast;
    assert.deepEqual(input, row.snapshot);
    assert.deepEqual(overview.markets, [{ ...row, forecast: compactForecast }]);
    assert.deepEqual(
      await (
        await fetch(`${root}/api/coverage?pool=${row.snapshot.id}&at=${t}`)
      ).json(),
      coverage,
    );
    assert.equal(
      (await fetch(`${root}/api/coverage?pool=${row.snapshot.id}&at=${t + 1}`))
        .status,
      404,
    );
    clock += 60;
    const validate = () => fetch(url, { headers: { "If-None-Match": etag } });
    const unchanged = await validate();
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), "");
    assert.equal((await (await fetch(`${root}/api/state`)).json()).now, clock);
    const identity = await fetch(url, {
      headers: { "Accept-Encoding": "gzip;q=0, *;q=1" },
    });
    assert.equal(identity.headers.get("content-encoding"), null);
    assert.equal(identity.headers.get("etag"), etag);
    const run = db.startRun(8453, "live", clock);
    const started = await validate();
    assert.equal((await started.json()).runs[0].status, "running");
    db.finishRun(run, "error", 0, "unavailable", clock);
    const ended = await fetch(url, {
      headers: { "If-None-Match": started.headers.get("etag")! },
    });
    assert.equal((await ended.json()).runs[0].status, "error");
    const perfUrl = `${root}/api/performance`;
    const [pending, concurrent] = await Promise.all([
      fetch(perfUrl),
      fetch(perfUrl),
    ]);
    const firstSample = await pending.json();
    assert.equal(firstSample.prospective.nextAt, PROSPECTIVE_START);
    assert.equal(firstSample.prospective.recorded, 0);
    assert.equal(firstSample.evaluations[0].status, "pending");
    assert.deepEqual(await concurrent.json(), firstSample);
    assert.equal(concurrent.headers.get("etag"), pending.headers.get("etag"));
    assert.equal(
      (
        await fetch(perfUrl, {
          headers: { "If-None-Match": pending.headers.get("etag")! },
        })
      ).status,
      304,
    );
    clock = t + 48 * 3600;
    const mature = await fetch(perfUrl, {
      headers: { "If-None-Match": pending.headers.get("etag")! },
    });
    assert.equal(mature.status, 200);
    assert.equal((await mature.json()).evaluations[0].status, "insufficient");
    clock = t + 76 * 60;
    assert.equal(
      (await fetch(`${root}/api/export.csv`)).headers.get("content-type"),
      "text/csv; charset=utf-8",
    );
    const csv = await (await fetch(`${root}/api/export.csv`)).text();
    assert.equal(csv.trim().split("\n").length, 2);
    assert.equal((await fetch(`${root}/api/history?pool=bad`)).status, 400);
    const history = await (
      await fetch(`${root}/api/history?pool=${demoSnapshot(t).id}`)
    ).json();
    assert.equal(history.length, 1);
    assert.equal(history[0].raw, undefined);
    for (const days of [1, 2]) {
      const fixturePoints = await (
        await fetch(
          `${root}/api/history?mode=demo&pool=${demoSnapshot(frozen).id}&days=${days}`,
        )
      ).json();
      assert.deepEqual(
        fixturePoints.map((p: { observedAt: number }) => p.observedAt),
        days === 1
          ? [frozen - 86400, frozen]
          : [frozen - 172800, frozen - 86400, frozen],
      );
    }
    const sampleCsv = await (
      await fetch(`${root}/api/export.csv?mode=demo`)
    ).text();
    const lines = sampleCsv.trim().split("\n");
    assert.equal(lines.length, 6);
    assert.ok(
      lines[1].includes(new Date((frozen - 30 * 86400) * 1000).toISOString()),
    );
    assert.ok(lines.at(-1)!.includes(new Date(t * 1000).toISOString()));
    const writer = new Store(path);
    try {
      writer.ingest(
        [{ ...demoSnapshot(t + 1800), mode: "live", allocation: 71 }],
        false,
      );
      const changed = await fetch(url, {
        headers: { "If-None-Match": ended.headers.get("etag")! },
      });
      const [next] = (await changed.json()).markets;
      assert.equal(next.snapshot.allocation, 71);
      assert.equal(next.forecast.madeAt, t + 1800);
      // A detail opened just before collection must keep the original cutoff.
      assert.deepEqual(
        await (
          await fetch(`${root}/api/coverage?pool=${row.snapshot.id}&at=${t}`)
        ).json(),
        coverage,
      );
    } finally {
      writer.close();
    }
    // With no additional observations the live comparison must still expose an
    // open slot and then its missed deadline. Older demo exports have no trial.
    clock = PROSPECTIVE_START - 1;
    const beforeTrial = await fetch(perfUrl);
    clock = PROSPECTIVE_START;
    const open = await fetch(perfUrl, {
      headers: { "If-None-Match": beforeTrial.headers.get("etag")! },
    });
    assert.equal(open.status, 200);
    assert.equal((await open.json()).prospective.slots[0].status, "open");
    clock += PROSPECTIVE_GRACE;
    const missed = await fetch(perfUrl, {
      headers: { "If-None-Match": open.headers.get("etag")! },
    });
    assert.equal(missed.status, 200);
    assert.equal((await missed.json()).prospective.missed, 1);
    assert.equal(
      (await (await fetch(`${perfUrl}?mode=demo`)).json()).prospective,
      undefined,
    );
    assert.equal(
      (
        await fetch(`${root}/api/state`, {
          headers: { Origin: "https://untrusted.test" },
        })
      ).headers.get("access-control-allow-origin"),
      null,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v3 upgrade, interrupted repack, mixed-format backups and rollback preserve every frozen record", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-storage-v4-"));
  const path = join(dir, "mixed.sqlite");
  try {
    let store = new Store(path);
    for (let i = 0; i < 9; i++)
      store.ingest([
        {
          ...demoSnapshot(t + i * 1800),
          raw: { proof: "αβ".repeat(100), index: i },
        },
      ]);
    store.saveDecision("demo", t + 8 * 1800);
    const codec = new RecordCodec(store.db);
    // Reconstruct the exact v3 tables and encoding that existing deployments use.
    for (const table of recordTables) {
      const rows = store.db.prepare(`SELECT rowid,body FROM ${table}`).all();
      const write = store.db.prepare(
        `UPDATE ${table} SET body=? WHERE rowid=?`,
      );
      for (const row of rows)
        write.run(
          gzipSync(codec.expand(table, row.body as Uint8Array)),
          row.rowid,
        );
    }
    store.db.exec(
      "DROP TABLE storage_repack; DROP TABLE storage_dictionaries; PRAGMA user_version=3",
    );
    store.close();

    const before = fingerprint(path);
    const reader = new Store(path, { readOnly: true });
    assert.equal(version(reader.db), 3);
    assert.equal(reader.forecasts("demo").length, 9);
    reader.close();
    store = new Store(path);
    assert.equal(version(store.db), 5);
    assert.equal(
      store.db.prepare("SELECT count(*) n FROM storage_dictionaries").get()!.n,
      0,
    );
    assert.deepEqual(fingerprint(path), before);
    const ids = () =>
      recordTables.map((table) =>
        store.db.prepare(`SELECT rowid FROM ${table} ORDER BY rowid`).all(),
      );
    const initialIds = ids();
    assert.equal((await repackRecords(store.db, 3, false)).rewritten, 3);
    store.close();

    const saved = join(dir, "mixed.gz"),
      restore = join(dir, "restored.sqlite");
    await createBackup(path, saved);
    await restoreBackup(saved, restore);
    assert.deepEqual(fingerprint(restore), before);
    store = new Store(restore);
    while (!(await repackRecords(store.db, 3, false)).complete) {
      /* resume */
    }
    assert.deepEqual(ids(), initialIds);
    assert.deepEqual(fingerprint(restore), before);
    store.ingest([demoSnapshot(t + 10 * 1800)]);
    assert.equal((await repackRecords(store.db, 3, false)).scanned, 0);
    const after = fingerprint(restore);
    store.close();

    const rollback = join(dir, "rollback.sqlite");
    await migrateDatabase(restore, rollback, 3);
    assert.deepEqual(fingerprint(rollback), after);
    const old = new DatabaseSync(rollback, { readOnly: true });
    assert.equal(version(old), 3);
    for (const table of recordTables)
      for (const row of old.prepare(`SELECT body FROM ${table}`).all())
        assert.doesNotThrow(() =>
          JSON.parse(gunzipSync(row.body as Uint8Array).toString()),
        );
    old.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("first-write dictionary rollback is safe to retry with a different pool", () => {
  const store = new Store(":memory:");
  try {
    const first = demoSnapshot(t);
    assert.throws(() => store.ingest([first, { ...first, id: "broken" }]));
    assert.equal(
      store.db.prepare("SELECT count(*) n FROM storage_dictionaries").get()!.n,
      0,
    );
    const next = demoSnapshot(t, 1);
    store.ingest([next]);
    assert.deepEqual(store.latest("demo"), [next]);
    assert.deepEqual(store.forecasts("demo"), [forecast(next, [next])]);
  } finally {
    store.close();
  }
});

test("concurrent restores can only install one verified destination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gaugecraft-restore-race-"));
  try {
    const source = join(dir, "source.sqlite");
    const store = new Store(source);
    store.ingest([demoSnapshot(t)]);
    store.close();
    const backup = join(dir, "verified.gz");
    await createBackup(source, backup);
    const dest = join(dir, "restored.sqlite");
    const results = await Promise.allSettled([
      restoreBackup(backup, dest),
      restoreBackup(backup, dest),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.deepEqual(fingerprint(dest), fingerprint(source));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
