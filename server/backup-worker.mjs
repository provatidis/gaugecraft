import process from "node:process";
import { parentPort, workerData } from "node:worker_threads";
import { register } from "tsx/esm/api";

// Keep synchronous SQLite verification and compression off the HTTP thread.
// Only report the verified generation and counters, never SDK errors or secrets.
try {
  register();
  const { scheduledBackup } = await import("./object-backup.ts");
  const result = await scheduledBackup(workerData.path, workerData.previousKey);
  parentPort.postMessage({
    key: result.key,
    version: result.version,
    databaseBytes: result.databaseBytes,
    compressedBytes: result.compressedBytes,
    evidenceBytes: result.evidence.compressedBytes,
  });
} catch {
  // An unsuccessful exit cannot advance the parent's last verified receipt.
  process.exit(1);
}
// The job has closed its files and completed read-back. Drop any SDK timers.
process.exit(0);
