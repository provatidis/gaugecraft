import test from "node:test";
import assert from "node:assert/strict";
import { demoSnapshot } from "../server/demo.js";
import { evaluateForecast, forecast } from "../src/analysis/forecast.js";
import { HORIZON } from "../src/analysis/math.js";
import {
  auditOutcome,
  auditTotal,
  summarizePairs,
  summarizeRules,
  type AuditPick,
  type OutcomeAudit,
} from "../src/analysis/outcome-audit.js";
import type { Snapshot } from "../src/shared/types.js";

const t = 1792656000;
// 9,000 competing power gives 1,000 added power a tenth of the pool.
const sample = (at: number, staked = 0.5, counted = 0): Snapshot => ({
  ...demoSnapshot(at),
  allocation: 9000,
  grossFees48hUsd: 200,
  stakedFraction: staked,
  eligibleFees48hUsd: 200 * staked,
  incentives48hUsd: 0,
  rewards48hUsd: 200 * staked,
  programs: [],
  feeAccumulator0: "0",
  feeAccumulator1: String(counted),
});
// Each half hour credits $100 / 96 to the pool: 1e-6 * raw / 1e6 per unit of power.
const STEP = 115740740n;
const hold = (closingShare = 0.5) =>
  Array.from({ length: 97 }, (_, i) =>
    sample(
      t + i * 1800,
      i === 96 ? closingShare : 0.5,
      Number(STEP * BigInt(i)),
    ),
  );
const close = (actual: number | null, expected: number, tolerance = 1e-6) =>
  assert.ok(
    actual !== null && Math.abs(actual - expected) <= tolerance,
    `${actual} is not within ${tolerance} of ${expected}`,
  );

test("a steady staked share gives the same fees under all three measures", () => {
  const history = hold();
  const f = forecast(history[0], [history[0]]);
  const a = auditOutcome(f, history, t + HORIZON);
  assert.equal(a.status, "proxy");
  assert.equal(a.reconciled, true);
  assert.equal(a.intervals, 96);
  close(a.published, 10);
  close(a.closingFees, 10);
  close(a.sampledFees, 10);
  close(a.counterFees, 10);
  close(a.counterPer1000, 100 / 9);
  assert.equal(a.counterMoves, 96);
  assert.equal(a.incentives, 0);
  close(a.meanShare, 0.5);
  close(a.meanCompetingPower, 9000);
  for (const measure of ["closing", "sampled", "counter"] as const)
    close(auditTotal(a, measure), 10);
});

test("a staked share that collapses at the close moves only the published measure", () => {
  const history = hold(0.1);
  const f = forecast(history[0], [history[0]]);
  const published = evaluateForecast(f, history, t + HORIZON);
  const a = auditOutcome(f, history, t + HORIZON);
  assert.equal(a.published, published.observedReturnProxy);
  assert.equal(a.reconciled, true);
  close(a.closingFees, 2);
  // 95 intervals at one half and the last one sloping from 0.5 to 0.1.
  close(a.meanShare, (95 * 0.5 + 0.3) / 96);
  close(a.sampledFees, (20 * (95 * 0.5 + 0.3)) / 96);
  close(a.counterFees, 10);
  assert.equal(a.closingShare, 0.1);
  assert.equal(a.grossFees, 200);
});

test("incentives are carried unchanged into every measure", () => {
  const program = {
    id: "1",
    token: demoSnapshot(t).token1,
    // 0.01 USDC a second at the contract's 1e18 rate scale.
    rateRaw: (10n ** 22n).toString(),
    start: t - 86400,
    end: t + 2 * HORIZON,
    priceUsd: 1,
  };
  const history = hold(0.1).map((s) => ({ ...s, programs: [program] }));
  const f = forecast(history[0], [history[0]]);
  const a = auditOutcome(f, history, t + HORIZON);
  assert.equal(a.reconciled, true);
  close(a.incentives, 0.1 * 0.01 * HORIZON, 1e-4);
  close(a.published, a.closingFees! + a.incentives!);
  close(auditTotal(a, "counter"), 10 + a.incentives!);
  close(auditTotal(a, "sampled"), a.sampledFees! + a.incentives!);
});

test("an unusable counter or staked share withholds only its own measure", () => {
  const f = forecast(hold()[0], [hold()[0]]);
  const missing = hold();
  missing[40] = { ...missing[40], feeAccumulator1: null };
  const a = auditOutcome(f, missing, t + HORIZON);
  assert.equal(a.counterFees, null);
  assert.equal(a.counterPer1000, null);
  assert.equal(a.counterMoves, null);
  assert.match(a.counterNote!, /missing/);
  close(a.closingFees, 10);
  close(a.sampledFees, 10);
  assert.equal(auditTotal(a, "counter"), null);

  const reset = hold();
  reset[50] = { ...reset[50], feeAccumulator1: "1" };
  assert.match(auditOutcome(f, reset, t + HORIZON).counterNote!, /decreased/);

  const unstaked = hold();
  unstaked[10] = { ...unstaked[10], stakedFraction: null };
  const b = auditOutcome(f, unstaked, t + HORIZON);
  assert.equal(b.sampledFees, null);
  assert.equal(b.meanShare, null);
  close(b.counterFees, 10);
});

test("the counter is withheld where samples cannot fix the power it credited", () => {
  // The only checkpoint lands in the half hour in which an empty pool gets its first votes.
  const arriving = hold().map((s, i) => ({
    ...s,
    allocation: i < 49 ? 1e-18 : 9000,
    feeAccumulator1: i < 49 ? "0" : String(STEP * 96n),
  }));
  const a = auditOutcome(
    forecast(arriving[0], [arriving[0]]),
    arriving,
    t + HORIZON,
  );
  assert.equal(a.status, "proxy");
  assert.equal(a.reconciled, true);
  assert.equal(a.counterFees, null);
  assert.equal(a.counterPer1000, null);
  assert.equal(a.counterMoves, null);
  assert.match(a.counterNote!, /power moved/);
  assert.equal(auditTotal(a, "counter"), null);
  assert.ok(a.closingFees !== null && a.sampledFees !== null);

  // One of 96 checkpoints straddling a change in power stays well inside the tolerance.
  const drifting = hold().map((s, i) => ({
    ...s,
    allocation: i < 49 ? 9000 : 12000,
  }));
  const b = auditOutcome(
    forecast(drifting[0], [drifting[0]]),
    drifting,
    t + HORIZON,
  );
  const perPower = 100 / 96 / 9000,
    taken = (power: number) => (perPower * power * 1000) / (power + 1000);
  close(b.counterFees, 48 * taken(9000) + taken(10500) + 47 * taken(12000));
  assert.equal(b.counterNote, null);
  assert.equal(b.counterMoves, 96);
});

test("unsettled and incomplete holds carry the published reason and no measures", () => {
  const history = hold();
  const f = forecast(history[0], [history[0]]);
  const pending = auditOutcome(f, history, t + HORIZON - 1);
  assert.equal(pending.status, "pending");
  assert.equal(pending.published, null);
  assert.equal(pending.closingFees, null);
  const sparse = auditOutcome(f, [history[0], history[96]], t + HORIZON);
  assert.equal(sparse.status, "insufficient");
  assert.match(sparse.reason, /Fewer than 80/);
  assert.equal(auditTotal(sparse, "closing"), null);
});

test("summaries compare rules on the same holds under each measure", () => {
  const row = (
    poolId: string,
    closing: number,
    sampled: number,
    counter: number | null,
    power = 50000,
  ): OutcomeAudit => ({
    forecastId: `${poolId}:${closing}`,
    poolId,
    madeAt: t,
    dueAt: t + HORIZON,
    status: "proxy",
    reason: "",
    published: closing,
    reconciled: true,
    incentives: 0,
    closingFees: closing,
    sampledFees: sampled,
    counterFees: counter,
    counterPer1000: counter,
    counterNote: null,
    counterMoves: counter === null ? null : 96,
    grossFees: 100,
    closingShare: 0.5,
    meanShare: 0.5,
    meanCompetingPower: power,
    intervals: 96,
  });
  const pick = (
    decision: number,
    rule: string,
    audit: OutcomeAudit | null,
  ): AuditPick => ({
    source: "trial",
    decision,
    at: t + decision,
    rule,
    label: audit?.poolId ?? null,
    audit,
  });
  const picks = [
    pick(0, "persistence", row("a", 3, 1, 0.4)),
    pick(0, "highestFees", row("big", 0.5, 0.5, 0.4)),
    pick(1, "persistence", row("b", 0.1, 0.6, 0.5, 5)),
    pick(1, "highestFees", row("big", 0.6, 0.6, 0.5)),
    pick(2, "persistence", row("big", 0.7, 0.7, null)),
    pick(2, "highestFees", row("big", 0.7, 0.7, null)),
    pick(3, "persistence", null),
    pick(3, "highestFees", row("big", 0.9, 0.9, 0.8)),
  ];
  const [model, fees] = summarizeRules(picks, 10000);
  assert.deepEqual(
    [model.rule, model.picks, model.scored, model.matched, model.informative],
    ["persistence", 4, 3, 2, 1],
  );
  close(model.mean.closing, 1.55);
  close(model.mean.sampled, 0.8);
  close(model.mean.counter, 0.45);
  close(model.informativeMean.counter, 0.4);
  assert.equal(fees.matched, 3);

  const pairs = summarizePairs(picks, [["persistence", "highestFees"]]);
  assert.deepEqual(
    pairs.map((p) => [p.measure, p.matched, p.samePool, p.wins, p.losses]),
    [
      ["closing", 3, 1, 1, 1],
      ["sampled", 3, 1, 1, 0],
      ["counter", 2, 0, 0, 0],
    ],
  );
  const closing = pairs[0];
  close(closing.meanDifference, (2.5 - 0.5 + 0) / 3);
  close(closing.withoutBest, -0.25);
  close(closing.withoutWorst, 1.25);
  assert.equal(pairs[1].ties, 1);
  assert.equal(pairs[2].ties, 2);
});
