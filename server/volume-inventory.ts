import { createHash } from "node:crypto";
import { lstat, readdir, statfs } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Private startup diagnostic. Only inspect metadata beside the database. Never
// follow links, open an old database, or publish a directory listing over HTTP.
export async function volumeInventory(database: string) {
  const dir = dirname(database);
  const active = basename(database);
  const disk = await statfs(dir);
  const names = await readdir(dir);
  const entries = [];
  for (const name of names.sort().slice(0, 64)) {
    const info = await lstat(join(dir, name)).catch(() => null);
    if (!info) continue;
    let kind = "other";
    if (info.isSymbolicLink()) kind = "symlink";
    else if (info.isDirectory()) kind = "directory";
    else if (name === active) kind = "active";
    else if (name === active + "-wal") kind = "active-wal";
    else if (name === active + "-shm") kind = "active-shm";
    else if (name.startsWith(active + ".lp-v1.json")) kind = "pilot";
    else if (name.startsWith(active + ".backup-status.json"))
      kind = "backup-status";
    else if (/-(wal|shm|journal)$/.test(name)) kind = "sqlite-sidecar";
    else if (/\.[a-f0-9-]{36}\.restore$/i.test(name)) kind = "restore-temp";
    else if (/\.(sqlite3?|db)$/i.test(name)) kind = "other-database";
    else if (/\.gz$/i.test(name)) kind = "compressed";
    entries.push({
      kind,
      id: createHash("sha256").update(name).digest("hex").slice(0, 16),
      inode: info.ino,
      links: info.nlink,
      bytes: info.size,
      allocatedBytes: info.blocks * 512,
      modified: info.mtime.toISOString(),
    });
  }
  return {
    capacityBytes: disk.blocks * disk.bsize,
    freeBytes: disk.bavail * disk.bsize,
    reservedBytes: (disk.bfree - disk.bavail) * disk.bsize,
    count: names.length,
    entries,
  };
}
