import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { databasePath } from "./store.js";

export interface BackupStatus {
  enabled: boolean;
  lastSuccess: string | null;
  lastAttempt: string | null;
  key: string | null;
  error: string | null;
  running: boolean;
}
interface VerifiedBackup {
  key: string;
  version: 1 | 2;
  databaseBytes: number;
  compressedBytes: number;
  evidenceBytes: number;
}

// A full backup takes minutes. One still running after this has stopped making
// progress, and would block every later backup until the service restarted.
const WORKER_LIMIT = 2 * 3600000;

export async function runWorker(
  path: string,
  previousKey: string | null,
  script = new URL("./backup-worker.mjs", import.meta.url),
  limitMs = WORKER_LIMIT,
) {
  // Owned here because a stopped worker cannot remove its own database copies.
  const scratch = await mkdtemp(
    join(process.env.BACKUP_TEMP_DIR || tmpdir(), "gaugecraft-worker-"),
  );
  try {
    return await workerResult(path, previousKey, script, limitMs, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function workerResult(
  path: string,
  previousKey: string | null,
  script: URL,
  limitMs: number,
  scratch: string,
) {
  return new Promise<VerifiedBackup>((resolve, reject) => {
    const worker = new Worker(script, {
      execArgv: [],
      env: { ...process.env, BACKUP_TEMP_DIR: scratch },
      workerData: { path, previousKey },
    });
    const limit = setTimeout(() => void worker.terminate(), limitMs);
    let result: VerifiedBackup | undefined;
    worker.once("message", (value: VerifiedBackup) => {
      result = value;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      clearTimeout(limit);
      if (code === 0 && result?.key) resolve(result);
      else reject(new Error("Backup worker did not finish"));
    });
  });
}

const failed =
  "External backup failed; previous verified backups remain available";
const persistFailed = "Could not persist backup status";

function timestamp(input: unknown) {
  if (typeof input !== "string") return null;
  const time = Date.parse(input);
  return time <= Date.now() ? new Date(time).toISOString() : null;
}

export async function scheduleBackups(path = databasePath(), run = runWorker) {
  const enabled = process.env.BACKUP_ENABLED === "1";
  const status: BackupStatus = {
    enabled,
    lastSuccess: null,
    lastAttempt: null,
    key: null,
    error: null,
    running: false,
  };
  const file = `${path}.backup-status.json`;
  try {
    const prior = JSON.parse(await readFile(file, "utf8"));
    status.lastSuccess = timestamp(prior.lastSuccess);
    status.lastAttempt = timestamp(prior.lastAttempt);
    if (status.lastSuccess && typeof prior.key === "string")
      status.key = prior.key;
    if (prior.running) status.error = "Previous backup interrupted";
    else if (prior.error) status.error = failed;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      status.error = "Backup status unreadable";
  }
  async function persist(value: BackupStatus) {
    await writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  }
  let stopped = false,
    active: Promise<void> = Promise.resolve();
  const tick = () => {
    if (!enabled || stopped || status.running) return;
    // One verified backup per day; failures are retried after an hour.
    if (
      status.lastSuccess &&
      Date.now() - Date.parse(status.lastSuccess) < 24 * 3600000
    )
      return;
    if (
      status.lastAttempt &&
      Date.now() - Date.parse(status.lastAttempt) < 3600000
    )
      return;
    const started = Date.now();
    status.running = true;
    status.lastAttempt = new Date(started).toISOString();
    active = (async () => {
      let peakProcessRssBytes = process.memoryUsage.rss();
      const sample = setInterval(() => {
        peakProcessRssBytes = Math.max(
          peakProcessRssBytes,
          process.memoryUsage.rss(),
        );
      }, 2000);
      try {
        // A forced shutdown leaves the previous verified key and retry time.
        // Still try to back up if a full volume prevents writing this marker.
        await persist(status).catch(() => {
          status.error = persistFailed;
        });
        const result = await run(path, status.key);
        const next = {
          ...status,
          lastSuccess: new Date().toISOString(),
          running: false,
          key: result.key,
          error: null,
        };
        await persist(next);
        Object.assign(status, next);
        console.log(
          "External backup verified",
          JSON.stringify({
            version: result.version,
            elapsedMs: Date.now() - started,
            databaseBytes: result.databaseBytes,
            compressedBytes: result.compressedBytes,
            evidenceBytes: result.evidenceBytes,
            peakProcessRssBytes,
          }),
        );
      } catch {
        status.error = failed;
        await persist({ ...status, running: false }).catch(() => {
          status.error = persistFailed;
        });
        console.error(status.error);
      } finally {
        clearInterval(sample);
        status.running = false;
      }
    })();
  };
  const timer = setInterval(tick, 60000);
  timer.unref();
  tick();
  return {
    status,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await active;
    },
  };
}
