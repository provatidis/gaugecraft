import { setTimeout as wait } from "node:timers/promises";
import chains from "../config/chains.json" with { type: "json" };

const checks = ["live", "data", "storage"] as const;
type Check = (typeof checks)[number];

// An HTML fallback, redirect, or disabled backup must never pass as healthy.
async function probe(url: URL, check: Check, request: typeof fetch) {
  const signal = AbortSignal.timeout(15_000);
  try {
    const response = await request(url, {
      signal,
      redirect: "manual",
      cache: "no-store",
    });
    if (response.status !== 200) {
      if (response.status === 503 && check === "storage") {
        const report: any = await response.json().catch(() => null);
        const details = [];
        if (Number.isSafeInteger(report?.freeBytes) && report.freeBytes >= 0)
          details.push(`${Math.floor(report.freeBytes / 1024 ** 2)} MiB free`);
        if (report?.backup && (!report.backup.current || report.backup.error))
          details.push("check the external backup");
        if (details.length) return `HTTP 503 (${details.join(", ")})`;
      }
      return `HTTP ${response.status}`;
    }
    if (
      response.headers.get("content-type")?.split(";")[0] !== "application/json"
    )
      return "Expected a JSON response";
    const body: any = await response.json();
    if (check === "live")
      return body?.status === "up" ? null : "Invalid liveness response";
    const now = Date.now() / 1000;
    if (check === "data") {
      return body?.status === "current" &&
        body.currentNetworks === chains.length &&
        body.expectedNetworks === chains.length &&
        body.stalePools === 0 &&
        body.collectionIssues === 0 &&
        Number.isSafeInteger(body.oldest) &&
        Number.isSafeInteger(body.newest) &&
        body.oldest >= now - 75 * 60 &&
        body.oldest <= body.newest &&
        body.newest <= now + 60
        ? null
        : "Missing, stale or incomplete network data";
    }
    if (
      body?.status !== "healthy" ||
      !Number.isSafeInteger(body.freeBytes) ||
      body.freeBytes <= 1024 ** 3
    )
      return "Invalid storage report or low free space";
    const backup = body.backup;
    const age = now - Date.parse(backup?.lastSuccess) / 1000;
    return backup?.enabled === true &&
      backup.current === true &&
      backup.error === null &&
      age >= -60 &&
      age < 36 * 3600
      ? null
      : "External backup disabled, overdue or unverified";
  } catch {
    return signal.aborted
      ? "Request timed out"
      : "Request failed or invalid JSON";
  }
}

export async function checkHealth(
  origin: string,
  request = fetch,
  retryMs = 10_000,
) {
  const base = new URL(origin);
  if (base.protocol !== "https:" || base.href !== base.origin + "/")
    throw new Error("VITE_API_ORIGIN must be the production HTTPS origin");
  return Promise.all(
    checks.map(async (check) => {
      const url = new URL("/health/" + check, base);
      let error = await probe(url, check, request);
      if (error) {
        await wait(retryMs);
        error = await probe(url, check, request);
      }
      return { path: url.pathname, error };
    }),
  );
}

if (import.meta.main) {
  for (const { path, error } of await checkHealth(
    process.env.VITE_API_ORIGIN ?? "",
  )) {
    if (error) {
      console.error(
        `::error title=Gaugecraft health::${path} ${error} after retry`,
      );
      process.exitCode = 1;
    } else console.log(`${path} healthy`);
  }
}
