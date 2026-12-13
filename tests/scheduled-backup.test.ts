import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { Store } from "../server/store.js";
import { demoSnapshot } from "../server/demo.js";
import { fileDigest, fingerprint } from "../server/storage-maintenance.js";
import {
  scheduledBackup,
  backupToObjects,
  restoreFromObjects,
  type ObjectStorage,
} from "../server/object-backup.js";

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "gc-scheduled-"));
  const path = join(dir, "source.sqlite");
  const destination = join(dir, "target.sqlite");
  const db = new Store(path);
  const old = process.env.BACKUP_FULL_ONLY;
  delete process.env.BACKUP_FULL_ONLY;
  t.after(async () => {
    if (old === undefined) delete process.env.BACKUP_FULL_ONLY;
    else process.env.BACKUP_FULL_ONLY = old;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  // Enough unchanged pages to make a differential worthwhile, even in a tiny fixture.
  db.db.exec(
    "CREATE TABLE other(data BLOB); INSERT INTO other VALUES(randomblob(262144))",
  );
  const add = (hours: number) =>
    db.ingest([
      {
        ...demoSnapshot(Math.floor(Date.now() / 1000) - 3600 * hours),
        mode: "live",
      },
    ]);
  add(4);
  const files = new Map<string, Buffer>();
  const bucket: ObjectStorage = {
    async put(key, file) {
      files.set(key, await readFile(file));
    },
    async read(key) {
      const file = files.get(key);
      if (!file) throw new Error("Missing file");
      return (async function* () {
        for (let i = 0; i < file.length; i += 3151)
          yield file.subarray(i, i + 3151);
      })();
    },
  };
  const save = (key: string | null = null) =>
    scheduledBackup(path, key, bucket);
  const restore = (key: string) => restoreFromObjects(key, destination, bucket);
  return { dir, db, path, destination, add, files, bucket, save, restore };
}
test("a daily restore requires just its own objects and one full, without earlier patches or base manifest", async (t) => {
  const { path, destination, add, files, save, restore } = await setup(t);
  const full = await save();
  assert.equal(full.version, 1);
  assert.match(full.key, /^backup-bases\//);
  add(3);
  const first = await save(full.key);
  assert.equal(first.version, 2);
  add(2);
  const second = await save(first.key);
  assert.equal(second.version, 2);
  assert.equal(second.base.key, full.key);
  assert.ok(second.compressedBytes < full.compressedBytes);
  assert.equal([...files.keys()].at(-1), second.key + "/manifest.json");
  assert.equal(second.evidence.records, 3);
  assert.equal(
    gunzipSync(files.get(second.key + "/evidence.ndjson.gz")!)
      .toString()
      .trim()
      .split("\n").length,
    3,
  );
  for (const name of files.keys())
    if (
      !name.startsWith(second.key + "/") &&
      !name.endsWith("/database.sqlite.gz")
    )
      files.delete(name);
  await restore(second.key);
  assert.equal(await fileDigest(destination), second.databaseSha256);
  assert.deepEqual(fingerprint(destination), fingerprint(path));
  await assert.rejects(restore(second.key), /already exists/);
});

test("rollover, no prior compatible manifest, unavailable bases and widespread changes produce independent full copies", async (t) => {
  const { path, db, files, bucket, save, restore, destination } =
    await setup(t);
  const legacy = await backupToObjects(path, bucket);
  const full = await save(legacy.key);
  assert.equal(full.version, 1);
  const manifest = full.key + "/manifest.json";
  const original = files.get(manifest)!;
  files.set(
    manifest,
    Buffer.from(
      JSON.stringify({
        ...JSON.parse(original.toString()),
        createdAt: new Date(Date.now() - 7 * 86400000).toISOString(),
      }),
    ),
  );
  assert.equal((await save(full.key)).version, 1);
  files.set(manifest, original);
  db.db.exec("UPDATE other SET data=randomblob(262144)");
  const fresh = await save(full.key);
  assert.equal(fresh.version, 1);
  files.delete(fresh.key + "/database.sqlite.gz");
  const replacement = await save(fresh.key);
  assert.equal(replacement.version, 1);
  const base = replacement.key + "/database.sqlite.gz";
  files.set(base, files.get(base)!.subarray(0, -1));
  const recovered = await save(replacement.key);
  assert.equal(recovered.version, 1);
  await restore(recovered.key);
  assert.deepEqual(fingerprint(destination), fingerprint(path));
  process.env.BACKUP_FULL_ONLY = "1";
  assert.equal((await save(recovered.key)).version, 1);
});

test("corruption, invalid paths or sidecar collisions never install a recovered database", async (t) => {
  const { dir, destination, files, add, save, restore } = await setup(t);
  const full = await save();
  add(3);
  const patch = await save(full.key);
  assert.equal(patch.version, 2);
  for (const name of [
    full.key + "/database.sqlite.gz",
    patch.key + "/database.delta.gz",
  ]) {
    const original = files.get(name)!;
    files.set(name, original.subarray(0, -1));
    await assert.rejects(restore(patch.key));
    files.set(name, original);
  }
  const manifest = patch.key + "/manifest.json";
  const original = files.get(manifest)!;
  for (const change of [
    { databaseSha256: "0".repeat(64) },
    { changedPages: 0 },
    { base: { ...patch.base, key: "backup-bases/.." } },
    { version: 3 },
    { base: { ...patch.base, version: 2 } },
  ]) {
    files.set(
      manifest,
      Buffer.from(
        JSON.stringify({ ...JSON.parse(original.toString()), ...change }),
      ),
    );
    await assert.rejects(restore(patch.key));
  }
  files.set(manifest, Buffer.alloc(65537));
  await assert.rejects(restore(patch.key), /too large/);
  files.set(manifest, original);
  await assert.rejects(restore("backups/.."), /exact backup/);
  assert.ok(
    !(await readdir(dir)).some(
      (name) => name.startsWith(".gaugecraft") || name.startsWith("target"),
    ),
  );
  await writeFile(destination + "-wal", "keep");
  await assert.rejects(restore(patch.key), /sidecars/);
  assert.equal(await readFile(destination + "-wal", "utf8"), "keep");
});

test("remote full, patch or evidence corruption blocks the final manifest", async (t) => {
  const { files, bucket, save, add } = await setup(t);
  const full = await save();
  add(2);
  const put = bucket.put;
  for (const suffix of [
    "/database.sqlite.gz",
    "/database.delta.gz",
    "/evidence.ndjson.gz",
  ]) {
    bucket.put = async (key, file) => {
      await put(key, file);
      if (key.endsWith(suffix)) files.set(key, files.get(key)!.subarray(0, -1));
    };
    await assert.rejects(
      save(suffix === "/database.sqlite.gz" ? null : full.key),
    );
    assert.deepEqual(
      [...files.keys()].filter((k) => k.endsWith("manifest.json")),
      [full.key + "/manifest.json"],
    );
  }
});
