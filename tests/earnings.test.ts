import test from "node:test";
import assert from "node:assert/strict";
import {
  allocationEarnings,
  compareEarnings,
  projectedCompetition,
} from "../src/analysis/earnings.js";
import { simulateAllocation } from "../src/analysis/scenarios.js";
import { forecast } from "../src/analysis/forecast.js";
import { percentChange } from "../src/analysis/math.js";
import { demoSnapshot } from "../server/demo.js";
import type { MarketRow } from "../src/shared/types.js";
const t = 1792656000;
function row(allocation = 1000, fees = 100): MarketRow {
  const snapshot = {
    ...demoSnapshot(t),
    allocation,
    programs: [],
    eligibleFees48hUsd: fees,
  };
  return {
    snapshot,
    forecast: forecast(snapshot, [snapshot]),
    aprChange: null,
    allocationChange: null,
  };
}
test("reference earnings match frozen forecasts and are nonlinear in allocation size", () => {
  const r = row();
  assert.equal(
    allocationEarnings(r, 1000).earnings,
    r.forecast.expectedPer1000,
  );
  assert.equal(allocationEarnings(r, 1000).stress, r.forecast.stressedPer1000);
  assert.equal(allocationEarnings(r, 2000).earnings, (2000 / 3000) * 100);
  const smallPool = row(100, 20),
    largePool = row(10000, 500);
  assert.ok(
    allocationEarnings(smallPool, 10).earnings! >
      allocationEarnings(largePool, 10).earnings!,
  );
  assert.ok(
    allocationEarnings(smallPool, 10000).earnings! <
      allocationEarnings(largePool, 10000).earnings!,
  );
});
test("existing power is removed before forecast growth and intended allocation", () => {
  const r = row();
  r.forecast.projectedAllocation = 2000;
  r.forecast.projectedIncentives = 50;
  r.forecast.basis = "history";
  const e = allocationEarnings(r, 300, 200);
  assert.equal(e.earnings, (300 / (800 * 2 + 300)) * 150);
  assert.equal(e.stress, (300 / (800 * 2 * 1.5 + 300)) * 100);
  assert.equal(e.earnings, e.fees! + e.incentives!);
});
test("partial windows, stale, missing, inactive and invalid inputs do not rank", () => {
  const r = row();
  r.snapshot.windowStart = t - 12 * 3600;
  assert.equal(allocationEarnings(r, 1000).basis, "partial");
  assert.equal(allocationEarnings(r, 1000).earnings, null);
  r.snapshot.windowStart = t - 48 * 3600;
  r.snapshot.mode = "live";
  assert.equal(allocationEarnings(r, 1000, 0, t + 76 * 60).earnings, null);
  r.snapshot.mode = "demo";
  for (const power of [0, -1, NaN, Infinity])
    assert.equal(allocationEarnings(r, power).earnings, null);
  assert.equal(allocationEarnings(r, 1000, 1001).earnings, null);
  r.forecast.projectedFees = null;
  assert.equal(allocationEarnings(r, 1000).earnings, null);
  r.snapshot.active = false;
  assert.equal(allocationEarnings(r, 1000).basis, "unavailable");
});
test("zero competition and zero revenue are valid; stress retains scheduled incentives", () => {
  const r = row(0, 0);
  assert.equal(allocationEarnings(r, 1000).earnings, 0);
  r.forecast.projectedIncentives = 50;
  assert.equal(allocationEarnings(r, 1000).earnings, 50);
  assert.equal(allocationEarnings(r, 1000).stress, 50);
});
test("personal stress counts existing power once, reports when the historical floor binds and preserves legacy stress", () => {
  const r = row(1000, 100);
  r.forecast.projectedAllocation = 2000;
  r.forecast.basis = "history";
  r.forecast.medianAllocation48h = 5000;
  const guarded = allocationEarnings(r, 300, 200);
  assert.equal(guarded.returningStress, (300 / (4800 + 300)) * 50);
  assert.equal(guarded.stressUsesMedian, true);
  r.forecast.medianAllocation48h = 1000;
  const projected = allocationEarnings(r, 300, 200);
  assert.equal(projected.stress, (300 / (800 * 2 * 1.5 + 300)) * 50);
  assert.equal(projected.stressUsesMedian, false);
  delete r.forecast.medianAllocation48h;
  const legacy = allocationEarnings(r, 300, 200);
  assert.equal(legacy.returningStress, null);
  assert.equal(legacy.stress, projected.stress);
  assert.equal(guarded.stress, projected.stress);
  assert.equal(projected.stress, projected.returningStress);
  assert.equal(guarded.earnings, projected.earnings);
});
test("sorting separates evidence cohorts and keeps unavailable values last", () => {
  const baseline = allocationEarnings(row(), 1000);
  const history = { ...baseline, basis: "history" as const, earnings: 1 };
  const partial = { ...baseline, basis: "partial" as const, earnings: null };
  for (const descending of [true, false]) {
    assert.ok(compareEarnings(history, baseline, "earnings", descending) < 0);
    assert.ok(compareEarnings(baseline, partial, "earnings", descending) < 0);
  }
});

test("the latest observation needs priced fees even with a complete priced history or an older frozen estimate", () => {
  const r = row();
  const history = Array.from({ length: 97 }, (_, i) => ({
    ...r.snapshot,
    observedAt: t - (96 - i) * 1800,
    retrievedAt: t - (96 - i) * 1800,
  }));
  r.snapshot.eligibleFees48hUsd = null;
  history[96] = r.snapshot;
  r.forecast.basis = "history"; // Earlier releases could freeze the recent median for this case.
  assert.equal(allocationEarnings(r, 1000).earnings, null);
  assert.equal(forecast(r.snapshot, history).projectedRevenue, null);
});

// Full history in which only the pool's total voting power changes over time.
function voted(power: (hoursAgo: number) => number, fees = 5000): MarketRow {
  const history = Array.from({ length: 97 }, (_, i) => {
    const at = t - (96 - i) * 1800;
    return {
      ...demoSnapshot(t),
      observedAt: at,
      retrievedAt: at,
      windowStart: at - 48 * 3600,
      windowEnd: at,
      programs: [],
      eligibleFees48hUsd: fees,
      allocation: power((t - at) / 3600),
    };
  });
  const snapshot = history.at(-1)!;
  return {
    snapshot,
    forecast: forecast(snapshot, history),
    aprChange: null,
    allocationChange: percentChange(snapshot.allocation, power(6)),
  };
}
test("a vote placed in the last six hours is not projected as growth by competitors", () => {
  const before = voted(() => 1e6);
  const recent = voted((h) => (h <= 3 ? 1.1e6 : 1e6));
  const settled = voted((h) => (h <= 10 ? 1.1e6 : 1e6));
  assert.equal(recent.forecast.basis, "history");
  assert.ok(recent.forecast.projectedAllocation! > 1.9e6);
  const expected = allocationEarnings(before, 1e5, 0, t);
  for (const row of [recent, settled]) {
    const e = allocationEarnings(row, 1e5, 1e5, t);
    assert.ok(Math.abs(e.earnings! - expected.earnings!) < 1e-6);
    assert.ok(Math.abs(e.stress! - expected.stress!) < 1e-6);
    const input = {
      power: 1e5,
      existingPower: 1e5,
      stakeValueUsd: null,
      remainingDays: null,
      activationDelayHours: 0,
    };
    assert.equal(
      simulateAllocation(row, input, "forecast", undefined, t).earnings,
      e.earnings,
    );
  }
});
test("growth by other allocators still counts beside the user's own recent vote", () => {
  // Others rise 5% to 1,050,000 while the user adds 100,000.
  const both = voted((h) => (h <= 3 ? 1.15e6 : 1e6));
  const othersOnly = voted((h) => (h <= 3 ? 1.05e6 : 1e6));
  const close = (a: number, b: number) =>
    assert.ok(Math.abs(a / b - 1) < 1e-9, `${a} ${b}`);
  close(
    projectedCompetition(both, 1e5),
    othersOnly.forecast.projectedAllocation!,
  );
  // A rise beyond the cap stays at the forecast's +100%.
  const rush = voted((h) => (h <= 3 ? 2.1e6 : 1e6));
  close(projectedCompetition(rush, 1e5), 4e6);
});
test("a rise too small to contain the existing power, or no existing power, keeps the frozen growth", () => {
  const r = voted((h) => (h <= 3 ? 1.05e6 : 1e6));
  const growth = r.forecast.projectedAllocation! / r.snapshot.allocation!;
  assert.ok(growth > 1);
  assert.equal(
    projectedCompetition(r, 1e5),
    (r.snapshot.allocation! - 1e5) * growth,
  );
  assert.equal(projectedCompetition(r, 0), r.snapshot.allocation! * growth);
  // The registered trial ranks rows without a change figure or existing power.
  assert.deepEqual(
    allocationEarnings({ ...r, allocationChange: null }, 1000, 0, t),
    allocationEarnings(r, 1000, 0, t),
  );
});
