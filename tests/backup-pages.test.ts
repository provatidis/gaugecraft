import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { applyPageDelta, writePageDelta } from "../server/backup-pages.js";

const page = 4096;
async function paths(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "gc-pages-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return ["base", "snapshot", "change.gz", "scratch"].map((name) =>
    join(dir, name),
  );
}

test("page differences round-trip sparse changes, batch boundaries and appended zero pages", async (t) => {
  const [base, snapshot, delta, scratch] = await paths(t);
  const original = Buffer.alloc(513 * page, 1);
  const current = Buffer.concat([original, Buffer.alloc(310 * page)]);
  for (const i of [0, 255, 256, 512]) current[i * page] = 8;
  await writeFile(base, original);
  await writeFile(snapshot, current);
  await writeFile(scratch, original);
  assert.equal(await writePageDelta(base, snapshot, delta, 10), null);
  await assert.rejects(stat(delta), /ENOENT/);
  assert.deepEqual(await writePageDelta(base, snapshot, delta), {
    changedPages: 314,
  });
  assert.equal((await stat(delta)).mode & 0o777, 0o600);
  const body = gunzipSync(await readFile(delta));
  assert.equal(body.length, 314 * (page + 4));
  assert.equal(body.readUInt32LE(2 * (page + 4)), 256);
  await assert.rejects(writePageDelta(base, snapshot, delta), /EEXIST/);
  await applyPageDelta(scratch, delta, current.length);
  assert.deepEqual(await readFile(scratch), current);
  assert.deepEqual(await readFile(base), original);
});

test("empty page stream preserves unchanged files and handles plain truncation", async (t) => {
  const [base, snapshot, delta, scratch] = await paths(t);
  const original = Buffer.alloc(3 * page, 5);
  await writeFile(base, original);
  await writeFile(snapshot, original.subarray(0, page));
  await writeFile(scratch, original);
  assert.deepEqual(await writePageDelta(base, snapshot, delta), {
    changedPages: 0,
  });
  await applyPageDelta(scratch, delta, original.length);
  assert.deepEqual(await readFile(scratch), original);
  await applyPageDelta(scratch, delta, page);
  assert.deepEqual(await readFile(scratch), original.subarray(0, page));
});

test("page restore rejects bad indices, gaps in growth, incomplete records and corrupt gzip", async (t) => {
  const [, , delta, scratch] = await paths(t);
  const record = (index: number) => {
    const data = Buffer.alloc(page + 4);
    data.writeUInt32LE(index);
    return data;
  };
  for (const [indices, target, reason] of [
    [[0, 0], 2, /index or order/],
    [[1, 0], 2, /index or order/],
    [[2], 2, /index or order/],
    [[3], 4, /growth/],
    [[2], 4, /growth/],
  ] as const) {
    await writeFile(scratch, Buffer.alloc(page * 2));
    await writeFile(delta, gzipSync(Buffer.concat(indices.map(record))));
    await assert.rejects(applyPageDelta(scratch, delta, page * target), reason);
  }
  await writeFile(delta, gzipSync(record(0).subarray(1)));
  await assert.rejects(applyPageDelta(scratch, delta, page), /Truncated/);
  await writeFile(delta, gzipSync(record(0)).subarray(0, -1));
  await assert.rejects(applyPageDelta(scratch, delta, page), /unexpected end/i);
});

test("misaligned files, invalid sizes and linked scratch paths fail safely", async (t) => {
  const [base, snapshot, delta, scratch] = await paths(t);
  await writeFile(base, Buffer.alloc(page));
  await writeFile(snapshot, Buffer.alloc(page + 1));
  await assert.rejects(writePageDelta(base, snapshot, delta), /page-aligned/);
  await assert.rejects(writePageDelta(snapshot, base, delta), /page-aligned/);
  await assert.rejects(stat(delta), /ENOENT/);
  for (const size of [0, -page, 1, NaN, (2 ** 32 + 1) * page])
    await assert.rejects(applyPageDelta(scratch, delta, size), /page-aligned/);
  await link(base, scratch);
  await assert.rejects(applyPageDelta(scratch, delta, page), /private scratch/);
});
