import { createHash } from "node:crypto";
import { gzipSync, gunzipSync, deflateSync, inflateSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";

// Compression is bounded to one record, never a complete database or export.
export function json(value: unknown) {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === "number" && !Number.isFinite(v))
      throw new Error("Non-finite metric");
    return v;
  });
}
export const recordTables = ["forecasts", "snapshots", "raw_evidence"] as const;
export type RecordTable = (typeof recordTables)[number];
export const isGzip = (body: Uint8Array) =>
  body[0] === 0x1f && body[1] === 0x8b;

// 0x05 cannot start either gzip or a zlib DEFLATE stream (CM=8). The next
// eight bytes select an immutable dictionary, independent of SQLite rowids.
// Even a tag collision only shares a compression seed, not a record key.
const tag = 0x05;
const headerSize = 9;
export const isPoolRecord = (body: Uint8Array) => body[0] === tag;
const dictionaryKey = (table: RecordTable, header: Uint8Array) =>
  table + ":" + Buffer.from(header.subarray(1, headerSize)).toString("hex");
const cacheLimit = 8 * 1024 ** 2;

// Each database preserves its own seed bytes. No other observation needs
// to remain available. Existing v4 streams still use their original table seed.
export class RecordCodec {
  private dictionaries = new Map<string, Buffer>();
  private cachedBytes = 0;
  constructor(private db: DatabaseSync) {}

  // A failed writer transaction may have rolled back its first dictionary.
  clear() {
    this.dictionaries.clear();
    this.cachedBytes = 0;
  }
  private dictionary(key: string, seed?: Buffer): Buffer {
    const cached = this.dictionaries.get(key);
    if (cached) return cached;
    const select = this.db.prepare(
      "SELECT body FROM storage_dictionaries WHERE kind=?",
    );
    let row = select.get(key);
    if (!row && seed) {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO storage_dictionaries(kind,body) VALUES(?,?)",
        )
        .run(key, seed.subarray(-32768));
      row = select.get(key);
    }
    if (!(row?.body instanceof Uint8Array))
      throw new Error("Missing storage dictionary");
    const result = Buffer.from(row.body);
    if (!result.length || result.length > 32768)
      throw new Error("Invalid storage dictionary");
    while (this.cachedBytes + result.length > cacheLimit) {
      const first = this.dictionaries.keys().next().value!;
      this.cachedBytes -= this.dictionaries.get(first)!.length;
      this.dictionaries.delete(first);
    }
    this.cachedBytes += result.length;
    this.dictionaries.set(key, result);
    return result;
  }
  compress(table: RecordTable, bytes: Buffer, record?: unknown) {
    // A tiny fixture is a poor seed and needs no dictionary.
    if (bytes.length < 128) return gzipSync(bytes);
    const value = (record ?? JSON.parse(bytes.toString("utf8"))) as Record<
      string,
      unknown
    > | null;
    const pool =
      value?.[
        table === "snapshots" ? "id" : table === "forecasts" ? "poolId" : "lp"
      ];
    if (typeof pool !== "string" || !pool)
      return deflateSync(bytes, {
        level: 4,
        dictionary: this.dictionary(table, bytes),
      });
    const header = Buffer.allocUnsafe(headerSize);
    header[0] = tag;
    createHash("sha256").update(pool).digest().copy(header, 1, 0, 8);
    const packed = deflateSync(bytes, {
      level: 4,
      dictionary: this.dictionary(dictionaryKey(table, header), bytes),
    });
    return Buffer.concat([header, packed]);
  }
  expand(table: RecordTable, bytes: Uint8Array) {
    if (isGzip(bytes)) return gunzipSync(bytes);
    if (isPoolRecord(bytes))
      return inflateSync(bytes.subarray(headerSize), {
        dictionary: this.dictionary(dictionaryKey(table, bytes)),
      });
    return inflateSync(bytes, { dictionary: this.dictionary(table) });
  }
  encode(table: RecordTable, value: unknown) {
    return this.compress(table, Buffer.from(json(value)), value);
  }
  decode<T>(table: RecordTable, value: unknown): T {
    if (typeof value === "string") return JSON.parse(value) as T;
    if (!(value instanceof Uint8Array))
      throw new Error("Invalid stored record");
    return JSON.parse(this.expand(table, value).toString("utf8")) as T;
  }
}

// Object property order is irrelevant; every value (including raw evidence) is retained.
export function digest(value: unknown): string {
  const canonical = (v: any): any =>
    Array.isArray(v)
      ? v.map(canonical)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canonical(v[k])]),
          )
        : v;
  return createHash("sha256")
    .update(json(canonical(value)))
    .digest("hex");
}
