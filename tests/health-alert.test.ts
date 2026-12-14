import assert from "node:assert/strict";
import test from "node:test";
import chains from "../config/chains.json" with { type: "json" };
import {
  CONFIRM_RUNS,
  REMIND_AFTER,
  decide,
  idle,
  runMonitor,
  type AlertMessage,
} from "../workers/health-alert/src/monitor.js";

const origin = "https://example.test";
const start = 1_800_000_000;

// A production stand-in whose storage and data checks can be switched to failing.
function service() {
  const failing = new Set<string>();
  const request = (async (url: URL | RequestInfo) => {
    const path = new URL(String(url)).pathname;
    const now = Math.floor(Date.now() / 1000);
    if (path === "/health/live") return Response.json({ status: "up" });
    if (path === "/health/data")
      return Response.json(
        {
          status: failing.has(path) ? "attention" : "current",
          currentNetworks: chains.length - (failing.has(path) ? 1 : 0),
          expectedNetworks: chains.length,
          stalePools: 0,
          collectionIssues: 0,
          newest: now,
          oldest: now - 60,
        },
        { status: failing.has(path) ? 503 : 200 },
      );
    return Response.json(
      {
        status: failing.has(path) ? "attention" : "healthy",
        freeBytes: failing.has(path) ? 900 * 1024 ** 2 : 2 ** 31,
        backup: {
          enabled: true,
          current: true,
          error: null,
          lastSuccess: new Date().toISOString(),
        },
      },
      { status: failing.has(path) ? 503 : 200 },
    );
  }) as typeof fetch;
  const saved = new Map<string, string>();
  const sent: AlertMessage[] = [];
  let writes = 0,
    time = start,
    refuseDelivery = false;
  const run = () => {
    time += 300;
    return runMonitor({
      origin,
      request,
      retryMs: 0,
      clock: () => time,
      store: {
        read: async (key) => saved.get(key) ?? null,
        write: async (key, value) => {
          writes++;
          saved.set(key, value);
        },
        remove: async (key) => void saved.delete(key),
      },
      notify: async (message) => {
        if (refuseDelivery) throw new Error("delivery refused");
        sent.push(message);
      },
    });
  };
  return {
    failing,
    saved,
    sent,
    run,
    writes: () => writes,
    advance: (seconds: number) => (time += seconds),
    refuse: (value: boolean) => (refuseDelivery = value),
  };
}

test("a healthy service sends nothing and stores nothing", async () => {
  const s = service();
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await s.run(), { failing: [], sent: null, test: false });
  assert.equal(s.sent.length, 0);
  assert.equal(s.writes(), 0);
});

test("one failed run stays quiet and the second alerts once", async () => {
  const s = service();
  s.failing.add("/health/storage");
  assert.equal((await s.run()).sent, null);
  const second = await s.run();
  assert.equal(second.sent, "Gaugecraft health alert: storage");
  assert.deepEqual(second.failing, [
    { path: "/health/storage", error: "HTTP 503 (900 MiB free)" },
  ]);
  assert.match(s.sent[0].text, /failed on 2 runs in a row/);
  assert.match(s.sent[0].text, /\/health\/storage: HTTP 503 \(900 MiB free\)/);
  assert.match(s.sent[0].text, /Failing since 2027-01-15 08:05 UTC/);
  // A steady outage neither repeats the alert nor rewrites the saved state.
  const writes = s.writes();
  for (let i = 0; i < 5; i++) assert.equal((await s.run()).sent, null);
  assert.equal(s.sent.length, 1);
  assert.equal(s.writes(), writes);
});

test("a blip that clears before confirmation is forgotten", async () => {
  const s = service();
  s.failing.add("/health/data");
  await s.run();
  s.failing.clear();
  await s.run();
  s.failing.add("/health/data");
  assert.equal((await s.run()).sent, null);
  assert.equal(s.sent.length, 0);
  assert.equal(JSON.parse(s.saved.get("state")!).failures, 1);
});

test("a changed set of failures alerts again and a steady one reminds after six hours", async () => {
  const s = service();
  s.failing.add("/health/storage");
  await s.run();
  await s.run();
  s.failing.add("/health/data");
  assert.equal(
    (await s.run()).sent,
    "Gaugecraft health alert changed: data, storage",
  );
  s.advance(REMIND_AFTER - 600);
  assert.equal((await s.run()).sent, null);
  assert.equal(
    (await s.run()).sent,
    "Gaugecraft health alert continues: data, storage",
  );
  assert.equal(s.sent.length, 3);
});

test("recovery needs two passing runs and reports when the problem began", async () => {
  const s = service();
  s.failing.add("/health/storage");
  await s.run();
  await s.run();
  s.failing.clear();
  assert.equal((await s.run()).sent, null);
  // A relapse between the two passing runs keeps the incident open without a new alert.
  s.failing.add("/health/storage");
  assert.equal((await s.run()).sent, null);
  s.failing.clear();
  assert.equal((await s.run()).sent, null);
  assert.equal((await s.run()).sent, "Gaugecraft health recovered");
  assert.match(s.sent.at(-1)!.text, /failing since 2027-01-15 08:05 UTC/);
  assert.deepEqual(JSON.parse(s.saved.get("state")!), idle);
  assert.equal((await s.run()).sent, null);
  assert.equal(s.sent.length, 2);
});

test("an alert that could not be delivered is sent on the next run", async () => {
  const s = service();
  s.failing.add("/health/data");
  await s.run();
  s.refuse(true);
  await assert.rejects(s.run(), /delivery refused/);
  assert.equal(JSON.parse(s.saved.get("state")!).notified, null);
  s.refuse(false);
  assert.equal((await s.run()).sent, "Gaugecraft health alert: data");
  assert.equal(s.sent.length, 1);
});

test("a test request proves delivery once and reports the live result", async () => {
  const s = service();
  s.saved.set("test", "1");
  assert.deepEqual(await s.run(), { failing: [], sent: null, test: true });
  assert.equal(s.sent[0].subject, "Gaugecraft health alert test");
  assert.match(s.sent[0].text, /All 3 production checks .* passed at/);
  assert.equal(s.saved.has("test"), false);
  assert.equal((await s.run()).test, false);
  assert.equal(s.sent.length, 1);
});

test("unreadable saved state is treated as a fresh start", async () => {
  const s = service();
  s.saved.set("state", "{not json");
  s.failing.add("/health/storage");
  assert.equal((await s.run()).sent, null);
  assert.equal((await s.run()).sent, "Gaugecraft health alert: storage");
});

test("the decision is a pure function of the saved state and the findings", () => {
  const finding = [{ path: "/health/live", error: "Request timed out" }];
  const first = decide(idle, finding, start, origin);
  assert.equal(first.message, null);
  assert.deepEqual(first.state, {
    since: start,
    failures: 1,
    recoveries: 0,
    notified: null,
  });
  const second = decide(first.state, finding, start + 300, origin);
  assert.equal(second.state.failures, CONFIRM_RUNS);
  assert.deepEqual(second.state.notified, {
    at: start + 300,
    paths: ["/health/live"],
  });
  assert.equal(decide(idle, [], start, origin).state, idle);
});
