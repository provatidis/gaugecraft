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

// A quiet concentrated pool: $0.90 of voter fees accrues each half hour and waits in the pool.
const ACCRUAL = 900000;
const pending = (
  at: number,
  balance: number,
  counted = 0,
  power = 9000,
): Snapshot => ({
  ...sample(at, 0.5, counted),
  allocation: power,
  raw: { token0Fees: "0", token1Fees: String(balance), emissionsCap: "1" },
});
// Crediting n half hours of accrual to 9,000 power advances the counter by n * 1e8.
const CREDIT = 1e8;
const audited = (history: Snapshot[], from = 0) =>
  auditOutcome(
    forecast(history[from], [history[from]]),
    history,
    history[from].observedAt + HORIZON,
  );

test("fees left pending in a quiet pool are read from its balance, not the counter", () => {
  const a = audited(
    Array.from({ length: 97 }, (_, i) => pending(t + i * 1800, i * ACCRUAL)),
  );
  close(a.accruedFees, 8.64);
  assert.equal(a.accruedNote, null);
  // Nobody changed a vote, so the counter credited nothing and the published share is a guess.
  close(a.counterFees, 0);
  assert.equal(a.counterMoves, 0);
  close(a.closingFees, 10);
  close(a.bestFees, 8.64);
  assert.equal(a.bestBasis, "accrued");
  close(auditTotal(a, "accrued"), 8.64);
  close(auditTotal(a, "best"), 8.64);
});

test("a hand-over is rebuilt from what the counter credited", () => {
  // Midway through the 41st half hour the balance is handed over and credited in full.
  const handed = (power = 9000) =>
    Array.from({ length: 97 }, (_, i) =>
      i <= 40
        ? pending(t + i * 1800, i * ACCRUAL)
        : pending(t + i * 1800, (i - 40.5) * ACCRUAL, 40.5 * CREDIT, power),
    );
  const a = audited(handed());
  close(a.accruedFees, 8.64);
  close(a.counterFees, 3.645);
  assert.equal(a.counterMoves, 1);
  assert.equal(a.bestBasis, "accrued");

  // Power that doubles in the same half hour leaves the size of the credit unknown.
  const b = audited(handed(18000));
  assert.equal(a.accruedNote, null);
  assert.equal(b.accruedFees, null);
  assert.match(b.accruedNote!, /power moved/);
  assert.equal(b.bestBasis, "closing");
  assert.equal(b.bestFees, b.closingFees);
});

test("readings before the hold show what an earlier checkpoint had credited", () => {
  // Ten half hours of balance precede the hold, and a checkpoint credited 4.5 of them.
  const history = Array.from({ length: 107 }, (_, n) => {
    const i = n - 10,
      before = i <= 40;
    return pending(
      t + i * 1800,
      (before ? i + 10 : i - 40.5) * ACCRUAL,
      (i < -5 ? 0 : before ? 4.5 : 50.5) * CREDIT,
    );
  });
  close(audited(history, 10).accruedFees, 8.64);
  // Without them nothing is taken as credited, and the hand-over shows only what came after it.
  close(audited(history.slice(10)).accruedFees, 8.64 - 0.5 * 0.09);
});

test("fees handed over while nobody votes are not counted again when credited", () => {
  // A balance from before the hold leaves the pool with no credit, and is credited 15 hours on.
  const a = audited(
    Array.from({ length: 97 }, (_, i) => ({
      ...pending(t + i * 1800, i < 30 ? 5 * ACCRUAL : 0, 0, 1e-18),
      // 4.5 USDC to the one unit of dust that votes: 4.5 * 1e6 * 1e6 * 1e18 on the counter.
      feeAccumulator1: i < 60 ? "0" : (45n * 10n ** 29n).toString(),
    })),
  );
  close(a.counterFees, 4.5);
  close(a.accruedFees, 0);
  assert.equal(a.accruedNote, null);
  assert.equal(a.bestBasis, "accrued");
});

test("a zero emission cap credits voters nothing while it lasts", () => {
  const capped = Array.from({ length: 97 }, (_, i) => {
    const s = pending(t + i * 1800, i * ACCRUAL);
    return i < 48 ? s : { ...s, raw: { ...s.raw, emissionsCap: "0" } };
  });
  close(audited(capped).accruedFees, 47 * 0.09);
});

test("the best measure reads the counter where it advanced often, and says which it read", () => {
  const busy = auditOutcome(
    forecast(hold()[0], [hold()[0]]),
    hold(),
    t + HORIZON,
  );
  assert.equal(busy.accruedFees, null);
  assert.match(busy.accruedNote!, /missing/);
  assert.equal(busy.bestBasis, "counter");
  close(busy.bestFees, 10);

  // A Basic pool has no accrued measure, so a quiet one falls back to the published fees.
  const basic = audited(
    Array.from({ length: 97 }, (_, i) => ({
      ...pending(t + i * 1800, i * ACCRUAL),
      poolType: 0,
    })),
  );
  assert.equal(basic.accruedFees, null);
  assert.match(basic.accruedNote!, /concentrated pools only/);
  assert.equal(basic.bestBasis, "closing");
  close(basic.bestFees, 10);
  assert.equal(auditTotal(basic, "accrued"), null);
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
    accrued: number | null = closing,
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
    accruedFees: accrued,
    accruedNote: null,
    bestFees: counter ?? accrued ?? closing,
    bestBasis:
      counter !== null ? "counter" : accrued !== null ? "accrued" : "closing",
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
    // A Basic pool has no accrued measure, so it is scored but not matched.
    pick(4, "highestFees", row("basic", 0.2, 0.2, null, 50000, null)),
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
  close(model.mean.accrued, 1.55);
  close(model.mean.best, 0.45);
  // Every scored pick counts toward the best measure, on whichever basis it has.
  close(model.best, (0.4 + 0.5 + 0.7) / 3);
  close(model.bestMedian, 0.5);
  assert.deepEqual(model.basis, { counter: 2, accrued: 1, closing: 0 });
  assert.deepEqual([fees.scored, fees.matched], [5, 3]);
  assert.deepEqual(fees.basis, { counter: 3, accrued: 1, closing: 1 });
  close(fees.best, (0.4 + 0.5 + 0.7 + 0.8 + 0.2) / 5);

  const pairs = summarizePairs(picks, [["persistence", "highestFees"]]);
  assert.deepEqual(
    pairs.map((p) => [p.measure, p.matched, p.samePool, p.wins, p.losses]),
    [
      ["closing", 3, 1, 1, 1],
      ["sampled", 3, 1, 1, 0],
      ["counter", 2, 0, 0, 0],
      ["accrued", 3, 1, 1, 1],
      ["best", 3, 1, 0, 0],
    ],
  );
  const closing = pairs[0];
  close(closing.meanDifference, (2.5 - 0.5 + 0) / 3);
  close(closing.withoutBest, -0.25);
  close(closing.withoutWorst, 1.25);
  assert.equal(pairs[1].ties, 1);
  assert.equal(pairs[2].ties, 2);
});
