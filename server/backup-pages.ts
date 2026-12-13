import { constants, createReadStream, writeSync } from "node:fs";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

// Fixed chunks of the SQLite file, independent of its internal page size.
// Each gzip record is a zero-based uint32 LE index followed by a full chunk.
const PAGE = 4096;
const RECORD = 4 + PAGE;
const BATCH = 256;

function pages(bytes: number) {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes % PAGE ||
    bytes / PAGE > 2 ** 32
  )
    throw new Error("Invalid page-aligned backup size");
  return bytes / PAGE;
}

async function readBatch(file: FileHandle, buffer: Buffer, length: number) {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(
      buffer,
      offset,
      length - offset,
      null,
    );
    if (!bytesRead) throw new Error("Truncated page input");
    offset += bytesRead;
  }
}

// Stop compressing early if a full would be cheaper or scratch space is tight.
class DeltaLimit extends Error {}
export async function writePageDelta(
  basePath: string,
  snapshotPath: string,
  destGz: string,
  maxBytes = Infinity,
): Promise<{ changedPages: number } | null> {
  const base = await open(basePath, "r");
  let snapshot: FileHandle | undefined;
  let changedPages = 0;
  try {
    snapshot = await open(snapshotPath, "r");
    const original = pages((await base.stat()).size);
    const target = pages((await snapshot.stat()).size);
    async function* records(source: FileHandle) {
      const old = Buffer.allocUnsafe(BATCH * PAGE);
      const current = Buffer.allocUnsafe(BATCH * PAGE);
      let out = Buffer.allocUnsafe(BATCH * RECORD);
      let used = 0;
      for (let start = 0; start < target; start += BATCH) {
        const n = Math.min(BATCH, target - start);
        const shared = Math.max(0, Math.min(n, original - start));
        await readBatch(base, old, shared * PAGE);
        await readBatch(source, current, n * PAGE);
        for (let i = 0; i < n; i++) {
          const a = i * PAGE,
            b = a + PAGE;
          if (i < shared && current.compare(old, a, b, a, b) === 0) continue;
          out.writeUInt32LE(start + i, used);
          current.copy(out, used + 4, a, b);
          changedPages++;
          used += RECORD;
          if (used === out.length) {
            yield out;
            out = Buffer.allocUnsafe(BATCH * RECORD);
            used = 0;
          }
        }
      }
      if (used) yield out.subarray(0, used);
    }
    const output = await open(destGz, "wx", 0o600);
    try {
      await pipeline(
        records(snapshot),
        createGzip({ chunkSize: 128 * 1024 }),
        async function* limit(chunks: AsyncIterable<Buffer>) {
          let bytes = 0;
          for await (const chunk of chunks) {
            bytes += chunk.length;
            if (bytes >= maxBytes) throw new DeltaLimit();
            yield chunk;
          }
        },
        output.createWriteStream(),
      );
    } catch (error) {
      await output.close();
      await unlink(destGz);
      if (error instanceof DeltaLimit) return null;
      throw error;
    }
    return { changedPages };
  } finally {
    await snapshot?.close();
    await base.close();
  }
}

// The caller supplies an isolated, disposable restore, never the active DB.
// A rejected delta may have partially modified scratch. Verify the final SHA
// and database integrity before installing a restored file.
export async function applyPageDelta(
  scratchBasePath: string,
  deltaGz: string | AsyncIterable<Uint8Array>,
  targetBytes: number,
  expectedPages?: number,
): Promise<void> {
  const target = pages(targetBytes);
  const scratch = await open(
    scratchBasePath,
    constants.O_RDWR | constants.O_NOFOLLOW,
  );
  try {
    const info = await scratch.stat();
    if (!info.isFile() || info.nlink !== 1)
      throw new Error("Expected a private scratch file");
    let nextNew = pages(info.size);
    let last = -1;
    let changed = 0;
    await pipeline(
      typeof deltaGz === "string" ? createReadStream(deltaGz) : deltaGz,
      createGunzip({ chunkSize: 128 * 1024 }),
      async (source: AsyncIterable<Buffer>) => {
        let carry: Buffer = Buffer.alloc(0);
        for await (const chunk of source) {
          const input = carry.length ? Buffer.concat([carry, chunk]) : chunk;
          let pos = 0;
          for (; pos + RECORD <= input.length; pos += RECORD) {
            const index = input.readUInt32LE(pos);
            if (index <= last || index >= target)
              throw new Error("Invalid page index or order");
            if (index > nextNew) throw new Error("Missing growth page");
            if (index === nextNew) nextNew++;
            last = index;
            changed++;
            let written = 0;
            while (written < PAGE) {
              const n = writeSync(
                scratch.fd,
                input,
                pos + 4 + written,
                PAGE - written,
                index * PAGE + written,
              );
              if (!n) throw new Error("Incomplete scratch write");
              written += n;
            }
          }
          carry = input.subarray(pos);
        }
        if (carry.length) throw new Error("Truncated page record");
        if (nextNew < target) throw new Error("Missing growth page");
      },
    );
    if (expectedPages !== undefined && changed !== expectedPages)
      throw new Error("Page count mismatch");
    if (targetBytes < info.size) await scratch.truncate(targetBytes);
  } finally {
    await scratch.close();
  }
}
