import assert from "node:assert/strict";
import test from "node:test";
import { checkHealth } from "../scripts/check-health.js";
import chains from "../config/chains.json" with { type: "json" };

const origin = "https://example.test";
const data = {
  status: "current",
  currentNetworks: chains.length,
  expectedNetworks: chains.length,
  stalePools: 0,
  collectionIssues: 0,
  newest: Math.floor(Date.now() / 1000),
  oldest: Math.floor(Date.now() / 1000) - 60,
};
const storage = {
  status: "healthy",
  freeBytes: 2 ** 31,
  backup: {
    enabled: true,
    current: true,
    error: null,
    lastSuccess: new Date().toISOString(),
  },
};

test("production checks retry only failures and accept a recovered endpoint", async () => {
  let calls = 0;
  const result = await checkHealth(
    origin,
    async (url, options) => {
      calls++;
      assert.equal(options?.redirect, "manual");
      assert.ok(options?.signal);
      if (String(url).endsWith("/live")) return Response.json({ status: "up" });
      if (String(url).endsWith("/data")) return Response.json(data);
      if (calls === 3) throw new Error("connection interrupted");
      return Response.json(storage);
    },
    0,
  );
  assert.equal(calls, 4);
  assert.ok(result.every(({ error }) => error === null));
});

test("all failures are reported even when one endpoint is unreachable", async () => {
  const result = await checkHealth(
    origin,
    async (url) => {
      if (String(url).endsWith("/live"))
        throw new Error("connection interrupted");
      if (String(url).endsWith("/data")) return new Response("<html>");
      return Response.json(storage, { status: 503 });
    },
    0,
  );
  assert.deepEqual(
    result.map(({ error }) => error),
    [
      "Request failed or invalid JSON",
      "Expected a JSON response",
      "HTTP 503 (2048 MiB free)",
    ],
  );
});

test("the storage alert identifies low space and overdue backups without disclosing raw errors", async () => {
  const result = await checkHealth(
    origin,
    async () =>
      Response.json(
        {
          status: "attention",
          freeBytes: 422 * 1024 ** 2,
          backup: { current: false, error: "private details" },
        },
        { status: 503 },
      ),
    0,
  );
  assert.equal(
    result.find(({ path }) => path === "/health/storage")?.error,
    "HTTP 503 (422 MiB free, check the external backup)",
  );
});

test("a redirect, stale data and a disabled backup cannot yield a green check", async () => {
  const result = await checkHealth(
    origin,
    async (url) => {
      if (String(url).endsWith("/live")) return Response.redirect(origin);
      if (String(url).endsWith("/data"))
        return Response.json({ ...data, oldest: data.oldest - 5000 });
      return Response.json({
        ...storage,
        backup: { ...storage.backup, enabled: false },
      });
    },
    0,
  );
  assert.ok(result.every(({ error }) => error));
  await assert.rejects(checkHealth("http://example.test"), /HTTPS/);
});
