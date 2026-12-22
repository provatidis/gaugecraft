import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { runWorker, scheduleBackups } from "../server/backup-scheduler.js";
import { limitIdle } from "../server/object-backup.js";

const ago = (hours: number) =>
  new Date(Date.now() - hours * 3600000).toISOString();
const verified = {
  key: "backups/new",
  version: 2 as const,
  databaseBytes: 12345,
  compressedBytes: 567,
  evidenceBytes: 123,
};

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "gaugecraft-scheduler-"));
  const previous = process.env.BACKUP_ENABLED;
  process.env.BACKUP_ENABLED = "1";
  t.after(async () => {
    if (previous === undefined) delete process.env.BACKUP_ENABLED;
    else process.env.BACKUP_ENABLED = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, "test.sqlite");
  const file = path + ".backup-status.json";
  return {
    path,
    load: async () => JSON.parse(await readFile(file, "utf8")),
    seed: (data: object) => writeFile(file, JSON.stringify(data)),
  };
}

test("only a finished job advances a verified receipt and blocks another run for 24 hours", async (t) => {
  const { path, seed, load } = await fixture(t);
  const lastSuccess = ago(25);
  await seed({ key: "backups/prior", lastSuccess, lastAttempt: ago(26) });
  let calls = 0;
  const scheduler = await scheduleBackups(path, async (db, key) => {
    calls++;
    assert.equal(db, path);
    assert.equal(key, "backups/prior");
    const receipt = await load();
    assert.ok(receipt.running);
    assert.equal(receipt.lastSuccess, lastSuccess);
    assert.equal(receipt.key, key);
    return verified;
  });
  await scheduler.stop();
  assert.equal(scheduler.status.key, verified.key);
  assert.equal(scheduler.status.error, null);
  assert.equal(scheduler.status.running, false);
  assert.deepEqual(await load(), scheduler.status);
  const restarted = await scheduleBackups(path, async () => {
    calls++;
    return verified;
  });
  await restarted.stop();
  assert.equal(calls, 1);
});

test("a failed backup preserves the last verified key, redacts the failure and waits an hour on restart", async (t) => {
  const { path, seed, load } = await fixture(t);
  const lastSuccess = ago(25);
  await seed({
    key: "backups/good",
    lastSuccess,
    lastAttempt: ago(2),
    error: "failed",
  });
  const job = await scheduleBackups(path, async () => {
    throw new Error("sensitive provider message");
  });
  await job.stop();
  assert.equal(job.status.key, "backups/good");
  assert.equal(job.status.lastSuccess, lastSuccess);
  assert.match(job.status.error!, /failed/);
  assert.doesNotMatch(JSON.stringify(await load()), /sensitive/);
  const restarted = await scheduleBackups(path, async () => verified);
  await restarted.stop();
  assert.deepEqual(restarted.status, job.status);
});

test("interrupted attempts stay failed and future dates cannot defer recovery", async (t) => {
  const { path, seed } = await fixture(t);
  await seed({
    running: true,
    lastAttempt: ago(0.5),
    lastSuccess: ago(25),
    key: "backups/good",
  });
  const interrupted = await scheduleBackups(path, async () => verified);
  await interrupted.stop();
  assert.match(interrupted.status.error!, /interrupted/);
  assert.equal(interrupted.status.key, "backups/good");
  await seed({
    lastSuccess: ago(-1),
    lastAttempt: ago(-1),
    key: "backups/future",
  });
  const fresh = await scheduleBackups(path, async (_, key) => {
    assert.equal(key, null);
    return verified;
  });
  await fresh.stop();
  assert.equal(fresh.status.key, verified.key);
});

test("a failed receipt write cannot turn the health check green", async (t) => {
  const { path, seed, load } = await fixture(t);
  const prior = { lastSuccess: ago(25), key: "backups/good" };
  await seed(prior);
  await mkdir(path + ".backup-status.json.tmp");
  let ran = false;
  const scheduler = await scheduleBackups(path, async () => {
    ran = true;
    return verified;
  });
  await scheduler.stop();
  assert.ok(ran);
  assert.match(scheduler.status.error!, /persist/);
  assert.equal(scheduler.status.key, prior.key);
  assert.equal(scheduler.status.lastSuccess, prior.lastSuccess);
  assert.deepEqual(await load(), prior);
});

test("a backup worker that never finishes is stopped, reported as failed and leaves no copies", async (t) => {
  const { path } = await fixture(t);
  const scratch = await mkdtemp(join(tmpdir(), "gaugecraft-worker-test-"));
  const previous = process.env.BACKUP_TEMP_DIR;
  process.env.BACKUP_TEMP_DIR = scratch;
  t.after(async () => {
    if (previous === undefined) delete process.env.BACKUP_TEMP_DIR;
    else process.env.BACKUP_TEMP_DIR = previous;
    await rm(scratch, { recursive: true, force: true });
  });
  const script = join(scratch, "stuck.mjs");
  await writeFile(
    script,
    `import { writeFileSync } from "node:fs";
     writeFileSync(process.env.BACKUP_TEMP_DIR + "/copy.sqlite", "x");
     setInterval(() => {}, 1000);`,
  );
  const scheduler = await scheduleBackups(path, (db, key) =>
    runWorker(db, key, pathToFileURL(script), 500),
  );
  await scheduler.stop();
  assert.equal(scheduler.status.running, false);
  assert.match(scheduler.status.error!, /failed/);
  assert.deepEqual(await readdir(scratch), ["stuck.mjs"]);
});

test("a backup worker that finishes reports its result and keeps no timer", async (t) => {
  const { path } = await fixture(t);
  const script = path + ".done.mjs";
  await writeFile(
    script,
    `import { parentPort, workerData } from "node:worker_threads";
     parentPort.postMessage({ key: workerData.previousKey + "/next" });`,
  );
  const result = await runWorker(path, "backups/a", pathToFileURL(script));
  assert.equal(result.key, "backups/a/next");
});

test("a download that stops sending fails, while slow readers and steady downloads finish", async () => {
  const read = async (body: Readable, pauseMs = 0) => {
    let text = "";
    for await (const chunk of limitIdle(body, 80)) {
      text += chunk;
      if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    return text;
  };
  const stalled = new Readable({ read() {} });
  stalled.push("part");
  await assert.rejects(read(stalled), /stalled/);
  assert.ok(stalled.destroyed);
  const steady = Readable.from(
    (async function* () {
      for (const part of ["a", "b", "c", "d", "e"]) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        yield Buffer.from(part);
      }
    })(),
  );
  assert.equal(await read(steady), "abcde");
  const waiting = Readable.from([Buffer.from("x"), Buffer.from("y")]);
  assert.equal(await read(waiting, 120), "xy");
});
