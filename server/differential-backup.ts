import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { applyPageDelta, writePageDelta } from "./backup-pages.js";
import type { ObjectStorage } from "./object-backup.js";
import {
  type BackupManifest,
  fileDigest,
  verifyDatabase,
} from "./storage-maintenance.js";

type Full = BackupManifest & { databaseSha256: string };
type Base = Full & { key: string };
type Delta = Omit<Full, "version"> & {
  version: 2;
  base: Base;
  changedPages: number;
};

export type ObjectManifest = BackupManifest | Full | Delta;

const week = 7 * 86400000;
const hash = (value: unknown) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const size = (n: number) => Number.isSafeInteger(n) && n > 0;
const validKey = (key: string) =>
  typeof key === "string" &&
  /^(backups|backup-bases)\/[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/.test(key);
const validMetadata = (m: BackupManifest | Delta) =>
  m &&
  typeof m.createdAt === "string" &&
  Number.isFinite(Date.parse(m.createdAt)) &&
  hash(m.sha256) &&
  size(m.compressedBytes) &&
  size(m.databaseBytes);

async function readManifest(
  storage: ObjectStorage,
  key: string,
): Promise<ObjectManifest> {
  if (!validKey(key)) throw new Error("Use an exact backup generation key");
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of await storage.read(key + "/manifest.json")) {
    length += chunk.length;
    if (length > 65536) throw new Error("Backup manifest too large");
    parts.push(Buffer.from(chunk));
  }
  const m = JSON.parse(Buffer.concat(parts).toString()) as Full | Delta;
  if (validMetadata(m)) {
    if (
      m.version === 1 &&
      (m.databaseSha256 === undefined || hash(m.databaseSha256))
    )
      return m;
    if (
      m.version === 2 &&
      key.startsWith("backups/") &&
      hash(m.databaseSha256) &&
      Number.isSafeInteger(m.changedPages) &&
      m.changedPages >= 0 &&
      m.changedPages <= m.databaseBytes / 4096 &&
      validMetadata(m.base) &&
      m.base.version === 1 &&
      hash(m.base.databaseSha256) &&
      validKey(m.base.key) &&
      m.base.key.startsWith("backup-bases/")
    )
      return m;
  }
  throw new Error("Invalid backup manifest");
}

// Bound both compressed and expanded streams, including old full backups that
// predate the second checksum. Only private scratch files receive unchecked data.
function checked(bytes: number, sha256?: string) {
  return async function* (source: AsyncIterable<Uint8Array>) {
    const hash = createHash("sha256");
    let remaining = bytes;
    for await (const chunk of source) {
      remaining -= chunk.length;
      if (remaining < 0) throw new Error("Backup size exceeded");
      hash.update(chunk);
      yield chunk;
    }
    if (remaining || (sha256 && hash.digest("hex") !== sha256))
      throw new Error("Backup checksum or size mismatch");
  };
}
const output = (path: string) =>
  createWriteStream(path, { flags: "wx", mode: 0o600 });

async function readFull(
  storage: ObjectStorage,
  key: string,
  m: BackupManifest | Full,
  path?: string,
) {
  await pipeline(
    await storage.read(key + "/database.sqlite.gz"),
    checked(m.compressedBytes, m.sha256),
    createGunzip({ chunkSize: 128 * 1024 }),
    checked(
      m.databaseBytes,
      "databaseSha256" in m ? m.databaseSha256 : undefined,
    ),
    path
      ? output(path)
      : new Writable({
          write(_chunk, _encoding, done) {
            done();
          },
        }),
  );
}
async function recoverDelta(
  storage: ObjectStorage,
  key: string,
  m: Delta,
  scratch: string,
) {
  // Stream directly to the private base. A second file on the destination
  // volume can leave too little room to restore even a healthy database.
  const patch = checked(
    m.compressedBytes,
    m.sha256,
  )(await storage.read(key + "/database.delta.gz"));
  await applyPageDelta(scratch, patch, m.databaseBytes, m.changedPages);
  if (
    (await stat(scratch)).size !== m.databaseBytes ||
    (await fileDigest(scratch)) !== m.databaseSha256
  )
    throw new Error("Restored database checksum or size mismatch");
}

async function loadBase(
  storage: ObjectStorage,
  previousKey: string,
  scratch: string,
  now: number,
  snapshotBytes: number,
): Promise<{ base: Base; maxPatchBytes: number } | null> {
  try {
    const previous = await readManifest(storage, previousKey);
    if (
      previous.version === 1 &&
      (!previousKey.startsWith("backup-bases/") ||
        !("databaseSha256" in previous))
    )
      return null;
    const base =
      previous.version === 2
        ? previous.base
        : {
            key: previousKey,
            version: previous.version,
            createdAt: previous.createdAt,
            sha256: previous.sha256,
            compressedBytes: previous.compressedBytes,
            databaseBytes: previous.databaseBytes,
            databaseSha256: previous.databaseSha256,
          };
    const age = now - Date.parse(base.createdAt);
    if (age < 0 || age >= week || base.databaseBytes % 4096) return null;
    // The verified snapshot is already on disk. Keep room for the larger
    // of the downloaded and reconstructed files, plus working headroom.
    const disk = await statfs(dirname(scratch));
    const maxPatchBytes = Math.min(
      base.compressedBytes * 0.8,
      disk.bavail * disk.bsize -
        Math.max(base.databaseBytes, snapshotBytes) -
        128 * 1024 ** 2,
    );
    if (maxPatchBytes <= 0) {
      console.warn("Limited temporary disk; writing a new full backup");
      return null;
    }
    await readFull(storage, base.key, base, scratch);
    return { base, maxPatchBytes };
  } catch {
    // An absent or damaged previous generation must not block a fresh full.
    console.warn(
      "Backup base unavailable or invalid; writing a new full backup",
    );
    await rm(scratch, { force: true });
    return null;
  }
}

// A patch always starts from the same immutable weekly full, never from a
// previous patch. Publication is deferred until the remote bytes reproduce the
// exact, integrity-checked online snapshot.
export async function uploadSnapshot(
  storage: ObjectStorage,
  previousKey: string | null,
  snapshot: string,
  dir: string,
  generation: string,
  createdAt: string,
) {
  const database = {
    createdAt,
    databaseBytes: (await stat(snapshot)).size,
    databaseSha256: await fileDigest(snapshot),
  };
  const scratch = join(dir, "base.sqlite");
  const prior =
    previousKey && !(database.databaseBytes % 4096)
      ? await loadBase(
          storage,
          previousKey,
          scratch,
          Date.parse(createdAt),
          database.databaseBytes,
        )
      : null;
  if (prior) {
    const { base, maxPatchBytes } = prior;
    const patch = join(dir, "database.delta.gz");
    const result = await writePageDelta(
      scratch,
      snapshot,
      patch,
      maxPatchBytes,
    );
    if (result) {
      const { changedPages } = result;
      const compressedBytes = (await stat(patch)).size;
      const key = "backups/" + generation;
      const manifest: Delta = {
        version: 2,
        ...database,
        base,
        changedPages,
        compressedBytes,
        sha256: await fileDigest(patch),
      };
      await storage.put(key + "/database.delta.gz", patch);
      await rm(patch);
      await recoverDelta(storage, key, manifest, scratch);
      return { key, manifest };
    }
    await rm(scratch);
  }
  const key = "backup-bases/" + generation;
  const file = join(dir, "database.sqlite.gz");
  await pipeline(createReadStream(snapshot), createGzip(), output(file));
  const manifest: Full = {
    version: 1,
    ...database,
    compressedBytes: (await stat(file)).size,
    sha256: await fileDigest(file),
  };
  await storage.put(key + "/database.sqlite.gz", file);
  await readFull(storage, key, manifest);
  return { key, manifest };
}

export async function restoreGeneration(
  key: string,
  destination: string,
  storage: ObjectStorage,
) {
  const m = await readManifest(storage, key);
  await mkdir(dirname(destination), { recursive: true });
  async function requireEmpty() {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        await lstat(destination + suffix);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      throw new Error("Destination already exists or has SQLite sidecars");
    }
  }
  await requireEmpty();
  const dir = await mkdtemp(join(dirname(destination), ".gaugecraft-restore-"));
  const file = join(dir, "database.sqlite");
  try {
    if (m.version === 2) {
      await readFull(storage, m.base.key, m.base, file);
      await recoverDelta(storage, key, m, file);
    } else await readFull(storage, key, m, file);
    verifyDatabase(file);
    await requireEmpty();
    await link(file, destination);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
