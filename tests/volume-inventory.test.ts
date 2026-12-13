import assert from "node:assert/strict";
import {
  link,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { volumeInventory } from "../server/volume-inventory.js";

test("volume inventory distinguishes active files without following links or disclosing names", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gaugecraft-inventory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, "private.sqlite");
  await writeFile(db, "private data");
  await writeFile(db + "-wal", "wal");
  await writeFile(db + ".11111111-1111-4111-8111-111111111111.restore", "tmp");
  await link(db, join(dir, "old.sqlite"));
  await symlink(db, join(dir, "unrelated.db"));
  const before = await readdir(dir);
  const result = await volumeInventory(db);
  const byKind = new Map(result.entries.map((entry) => [entry.kind, entry]));
  assert.equal(result.count, 5);
  assert.equal(byKind.get("active")?.links, 2);
  assert.equal(
    byKind.get("active")?.inode,
    byKind.get("other-database")?.inode,
  );
  assert.equal(byKind.get("active-wal")?.bytes, 3);
  assert.equal(byKind.get("restore-temp")?.bytes, 3);
  assert.ok(byKind.has("symlink"));
  assert.doesNotMatch(JSON.stringify(result), /private|unrelated|old\.sqlite/);
  assert.deepEqual(await readdir(dir), before);
});
