import type {
  Evaluation,
  Forecast,
  Maybe,
  Snapshot,
  Token,
} from "../shared/types.js";
import { evaluateForecast } from "./forecast.js";
import type { FeeTapeLookup } from "./fee-window.js";
import { HORIZON, incentives, median } from "./math.js";

// Offline measurement audit. The published outcome applies the staked share at
// the closing observation to all 48 hours of gross fees. This rescoring keeps
// the published incentives, competing power and fee timing, and replaces only
// the fee measure: with the staked share sampled through the hold, with the
// protocol's own per-power fee counter, and with the growth in the voter fees
// a concentrated pool holds pending. "best" names the one to read for a hold.
// Nothing here feeds Performance or changes a saved result.
export const AUDIT_MEASURES = [
  "closing",
  "sampled",
  "counter",
  "accrued",
  "best",
] as const;
export type AuditMeasure = (typeof AUDIT_MEASURES)[number];
export const BEST_BASES = ["counter", "accrued", "closing"] as const;
export type BestBasis = (typeof BEST_BASES)[number];
// The counter credits whatever power was voting at each checkpoint, and samples
// only bracket that power. The measure is withheld when the two brackets leave a
// hold's counted fees further apart than this fraction of the larger. The accrued
// measure leans on the same credit where fees are handed over, under the same limit.
export const COUNTER_TOLERANCE = 0.1;
// The counter settles fees only when a vote changes. Where it advanced in at least
// half of a hold's 96 half hours it tracks what accrued, and is read. Elsewhere it
// can settle earlier fees or leave late ones waiting, and the accrued measure is read.
export const COUNTER_MOVES = 48;
// How far before a hold the accrued measure reads, to learn what was already credited.
export const ACCRUED_WARMUP = HORIZON;

export interface OutcomeAudit {
  forecastId: string;
  poolId: string;
  madeAt: number;
  dueAt: number;
  status: Evaluation["status"];
  reason: string;
  // Published earnings for 1,000 added power, and whether the two parts below rebuild it.
  published: Maybe;
  reconciled: boolean;
  incentives: Maybe;
  // Fee part under each measure, for 1,000 added power.
  closingFees: Maybe;
  sampledFees: Maybe;
  counterFees: Maybe;
  // Fees the counter credited to 1,000 existing power, before any dilution.
  counterPer1000: Maybe;
  counterNote: string | null;
  // Intervals in which either token counter advanced. Few moves mean lumpy checkpoints.
  counterMoves: number | null;
  // Voter fees that accrued in the pool during the hold. Concentrated pools only.
  accruedFees: Maybe;
  accruedNote: string | null;
  // The counter where it advanced often, else accrued, else the published fees.
  bestFees: Maybe;
  bestBasis: BestBasis | null;
  grossFees: Maybe;
  closingShare: Maybe;
  meanShare: Maybe;
  meanCompetingPower: Maybe;
  intervals: number;
}

const blank = (f: Forecast, e: Evaluation): OutcomeAudit => ({
  forecastId: f.id,
  poolId: f.poolId,
  madeAt: f.madeAt,
  dueAt: f.dueAt,
  status: e.status,
  reason: e.reason,
  published: e.observedReturnProxy,
  reconciled: false,
  incentives: null,
  closingFees: null,
  sampledFees: null,
  counterFees: null,
  counterPer1000: null,
  counterNote: null,
  counterMoves: null,
  accruedFees: null,
  accruedNote: null,
  bestFees: null,
  bestBasis: null,
  grossFees: null,
  closingShare: null,
  meanShare: null,
  meanCompetingPower: null,
  intervals: 0,
});

const units = (raw: unknown, decimals: number): Maybe =>
  typeof raw === "string" && /^\d+$/.test(raw)
    ? Number(raw) / 10 ** decimals
    : null;

// Voter fees that accrued in each sampled interval of a concentrated pool, in dollars.
// The pool holds them as a pending balance that grows with every swap, so between two
// readings the growth is the accrual. A hand-over to the rewards contract empties the
// balance. The counter then says what was credited, and adding back what an earlier
// checkpoint had already credited gives what the balance reached before it emptied.
// "doubt" is how far that figure moves if the credit went to the power sampled after
// the interval instead of before it.
function accruals(
  rows: Snapshot[],
  price: (token: Token) => number | undefined,
): ({ usd: number; doubt: number } | null)[] {
  // Per token: how much of the pending balance a checkpoint has already credited, and fees
  // handed over while nobody was voting, which the rewards contract holds for a later credit.
  // Before the first reading nothing is taken as credited, which is exact after a hand-over.
  let known = [0, 0],
    waiting = [0, 0];
  return rows.map((b, i) => {
    if (!i) return null;
    const a = rows[i - 1],
      tokens = [a.token0, a.token1],
      before = [a.raw.token0Fees, a.raw.token1Fees],
      after = [b.raw.token0Fees, b.raw.token1Fees],
      counters = [
        [a.feeAccumulator0, b.feeAccumulator0],
        [a.feeAccumulator1, b.feeAccumulator1],
      ];
    const reads = tokens.flatMap((token, j) => {
      const was = units(before[j], token.decimals),
        is = units(after[j], token.decimals),
        [from, to] = counters[j];
      if (was === null || is === null || from === null || to === null)
        return [];
      const counted = Number(BigInt(to) - BigInt(from)) / 10 ** token.decimals;
      // What the counter newly credited to power of this size, past what had been waiting.
      const credit = (power: number) =>
        Math.max(1e-6 * counted * power - waiting[j], 0);
      return counted < 0
        ? []
        : [{ was, is, counted, credit, usd: price(token) }];
    });
    if (a.allocation === null || b.allocation === null || reads.length < 2) {
      known = [0, 0];
      waiting = [0, 0];
      return null;
    }
    const from = a.allocation,
      to = b.allocation,
      steady = Math.abs(to - from) <= 0.02 * Math.max(from, to, 1e-9);
    // A balance that fell was handed over. So was one that grew by less than the counter
    // credited, where power held still enough to say what the counter credited.
    const handed = reads.some(
      (r, j) =>
        r.is < r.was - 1e-12 ||
        (steady &&
          r.credit(from) > 1.02 * Math.max(r.is - known[j], 0) + 1e-9 &&
          r.credit(from) * (r.usd ?? 0) > 0.01),
    );
    const silent = reads.every((r) => r.counted === 0);
    let usd = 0,
      doubt = 0,
      unpriced = false;
    reads.forEach((r, j) => {
      const grew = r.is >= r.was ? r.is - r.was : r.is;
      const reached = (credit: number) =>
        Math.max(credit - (r.was - known[j]) + r.is, grew, 0);
      // The credit went to the power voting before the change that caused it.
      const accrued = handed
        ? reached(r.credit(from))
        : Math.max(r.is - r.was, 0);
      if (accrued > 0 && r.usd === undefined) unpriced = true;
      usd += accrued * (r.usd ?? 0);
      if (handed)
        doubt += Math.abs(reached(r.credit(to)) - accrued) * (r.usd ?? 0);
      const moved = r.credit(from);
      if (r.counted > 0) waiting[j] = 0;
      else if (handed && silent) waiting[j] += Math.max(r.was - known[j], 0);
      // A checkpoint moves the bookmark up to the balance it found. A hand-over clears it.
      if (handed) known[j] = 0;
      else if (r.counted > 0)
        known[j] = Math.min(Math.max(known[j] + moved, r.was), r.is);
    });
    if (unpriced) return null;
    // A gauge with a zero emission cap reports no pending fees, so voters are credited nothing.
    return String(b.raw.emissionsCap) === "0"
      ? { usd: 0, doubt: 0 }
      : { usd, doubt };
  });
}

export function auditOutcome(
  f: Forecast,
  history: Snapshot[],
  now: number,
  feeTape?: FeeTapeLookup,
): OutcomeAudit {
  const e = evaluateForecast(f, history, now, feeTape);
  const result = blank(f, e);
  if (
    e.status !== "proxy" ||
    e.observedReturnProxy === null ||
    e.observedRevenueProxy === null
  )
    return result;
  // Rebuild the exact observations the published outcome integrated over.
  const pool = history
    .filter(
      (s) =>
        s.id === f.poolId &&
        s.mode === f.mode &&
        s.observedAt <= Math.min(now, f.dueAt + 45 * 60),
    )
    .sort((a, b) => a.observedAt - b.observedAt);
  const rows = pool.filter((s) => s.observedAt >= f.madeAt - 45 * 60);
  const end = rows.find((s) => s.observedAt >= f.dueAt)!;
  const anchor = rows.filter((s) => s.observedAt <= f.madeAt).at(-1)!;
  const cover = rows.filter(
    (s) => s.observedAt >= anchor.observedAt && s.observedAt <= end.observedAt,
  );
  const paid = incentives(end.programs, f.madeAt, f.dueAt)!;
  const eligible = e.observedRevenueProxy - paid;
  const share = end.stakedFraction;
  // A counter-reconstructed window carries no gross total, so recover it from the closing share.
  const gross =
    !e.feeWindowEvidence && end.grossFees48hUsd !== null
      ? end.grossFees48hUsd
      : share !== null && share > 0
        ? eligible / share
        : null;
  result.grossFees = gross;
  result.closingShare = share;

  // Value counted fees as the published outcome values its fee total: at the close.
  const price = (token: Snapshot["token0"]) =>
    end.prices[token.address]?.usd ?? f.input.prices[token.address]?.usd;
  let held = 0,
    closing = 0,
    incentive = 0,
    previousIncentives = 0,
    powerTime = 0;
  let sampled: Maybe = gross === null ? null : 0,
    shareTime: Maybe = 0,
    counter: Maybe = 0,
    floor = 0,
    ceiling = 0,
    credited = 0,
    moves = 0;
  // Earlier readings, where the caller supplies them, show what was credited before the hold.
  const series = pool.filter(
    (s) =>
      s.observedAt >= f.madeAt - ACCRUED_WARMUP - 45 * 60 &&
      s.observedAt <= end.observedAt,
  );
  const accrual = f.input.poolType > 0 ? accruals(series, price) : null;
  const lead = series.length - cover.length;
  let accrued: Maybe = accrual ? 0 : null,
    doubt = 0;
  if (!accrual)
    result.accruedNote = "The accrued measure covers concentrated pools only.";
  for (let i = 1; i < cover.length; i++) {
    const a = cover[i - 1],
      b = cover[i],
      left = Math.max(a.observedAt, f.madeAt),
      right = Math.min(b.observedAt, f.dueAt);
    if (right <= left) continue;
    const seconds = right - left,
      span = b.observedAt - a.observedAt,
      elapsed = ((left + right) / 2 - a.observedAt) / span;
    const competitors =
      a.allocation! + (b.allocation! - a.allocation!) * elapsed;
    const mine = 1000 / (competitors + 1000);
    const cumulative = incentives(end.programs, f.madeAt, right)!;
    incentive += mine * (cumulative - previousIncentives);
    previousIncentives = cumulative;
    closing += (mine * eligible * seconds) / HORIZON;
    held += seconds;
    powerTime += competitors * seconds;
    result.intervals++;

    if (a.stakedFraction === null || b.stakedFraction === null)
      sampled = shareTime = null;
    else if (shareTime !== null) {
      const staked =
        a.stakedFraction + (b.stakedFraction - a.stakedFraction) * elapsed;
      shareTime += staked * seconds;
      if (sampled !== null)
        sampled += (mine * gross! * staked * seconds) / HORIZON;
    }

    if (accrued !== null) {
      const part = accrual![lead + i];
      if (!part) {
        accrued = null;
        result.accruedNote =
          "A pending fee, counter or price reading is missing during the hold.";
      } else {
        // The part of the interval inside the hold, and of that, what 1,000 more power takes.
        const taken = (seconds / span) * mine;
        accrued += part.usd * taken;
        doubt += part.doubt * taken;
      }
    }

    if (counter === null) continue;
    const reads = [
      a.feeAccumulator0,
      a.feeAccumulator1,
      b.feeAccumulator0,
      b.feeAccumulator1,
    ];
    if (reads.some((n) => n === null)) {
      counter = null;
      result.counterNote = "A fee counter reading is missing during the hold.";
      continue;
    }
    const d0 = BigInt(reads[2]!) - BigInt(reads[0]!),
      d1 = BigInt(reads[3]!) - BigInt(reads[1]!);
    if (d0 < 0n || d1 < 0n) {
      counter = null;
      result.counterNote = "A fee counter decreased during the hold.";
      continue;
    }
    const p0 = price(a.token0),
      p1 = price(a.token1);
    if ((d0 > 0n && p0 === undefined) || (d1 > 0n && p1 === undefined)) {
      counter = null;
      result.counterNote = "A token with counted fees has no price.";
      continue;
    }
    if (d0 > 0n || d1 > 0n) moves++;
    // The contract scales fees per unit of voting power by 1e24, and power by 1e18.
    const perPower =
      1e-6 *
      ((Number(d0) / 10 ** a.token0.decimals) * (p0 ?? 0) +
        (Number(d1) / 10 ** a.token1.decimals) * (p1 ?? 0)) *
      (seconds / span);
    credited += 1000 * perPower;
    // Existing power was credited perPower each; 1,000 more would take its share of that total.
    const taken = (power: number) => (perPower * power * 1000) / (power + 1000);
    counter += taken(competitors);
    floor += taken(Math.min(a.allocation!, b.allocation!));
    ceiling += taken(Math.max(a.allocation!, b.allocation!));
  }
  if (counter !== null && ceiling - floor > COUNTER_TOLERANCE * ceiling) {
    counter = null;
    result.counterNote =
      "Competing power moved where the fee counter advanced, so samples cannot say what it credited.";
  }
  if (accrued !== null && doubt > COUNTER_TOLERANCE * accrued) {
    accrued = null;
    result.accruedNote =
      "Competing power moved where fees were handed over, so samples cannot say how much had accrued.";
  }
  const busy = counter !== null && moves >= COUNTER_MOVES;
  result.incentives = incentive;
  result.closingFees = closing;
  result.sampledFees = sampled;
  result.counterFees = counter;
  result.counterPer1000 = counter === null ? null : credited;
  result.counterMoves = counter === null ? null : moves;
  result.accruedFees = accrued;
  result.bestFees = busy ? counter : (accrued ?? closing);
  result.bestBasis = busy
    ? "counter"
    : accrued !== null
      ? "accrued"
      : "closing";
  result.meanShare = shareTime === null || !held ? null : shareTime / held;
  result.meanCompetingPower = held ? powerTime / held : null;
  result.reconciled =
    Math.abs(closing + incentive - e.observedReturnProxy) <=
    1e-9 * Math.max(1, Math.abs(e.observedReturnProxy));
  return result;
}

export const auditTotal = (a: OutcomeAudit, measure: AuditMeasure): Maybe => {
  const fees = a[`${measure}Fees`];
  return fees === null || a.incentives === null ? null : fees + a.incentives;
};

export interface AuditPick {
  source: "trial" | "rolling";
  // Trial slot number or the rolling decision's saved time.
  decision: number;
  at: number;
  rule: string;
  label: string | null;
  audit: OutcomeAudit | null;
}

export interface RuleSummary {
  source: AuditPick["source"];
  rule: string;
  picks: number;
  scored: number;
  // Picks with every measure, so the means describe the same holds. Basic pools
  // have no accrued measure and are left out.
  matched: number;
  mean: Record<AuditMeasure, Maybe>;
  median: Record<AuditMeasure, Maybe>;
  // The same, limited to pools with enough competing power for the counter to speak.
  informative: number;
  informativeMean: Record<AuditMeasure, Maybe>;
  // The best measure over every scored pick, and how many picks rest on each basis.
  best: Maybe;
  bestMedian: Maybe;
  basis: Record<BestBasis, number>;
  // Share of the published result that came from incentives, over scored picks.
  incentiveShare: Maybe;
}

export interface PairSummary {
  source: AuditPick["source"];
  left: string;
  right: string;
  measure: AuditMeasure;
  matched: number;
  samePool: number;
  wins: number;
  ties: number;
  losses: number;
  meanDifference: Maybe;
  // Mean difference with the largest gain and, separately, the largest loss removed.
  withoutBest: Maybe;
  withoutWorst: Maybe;
}

const mean = (values: number[]): Maybe =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const perMeasure = (rows: OutcomeAudit[], f: (v: number[]) => Maybe) =>
  Object.fromEntries(
    AUDIT_MEASURES.map((m) => [m, f(rows.map((a) => auditTotal(a, m)!))]),
  ) as Record<AuditMeasure, Maybe>;

export function summarizeRules(
  picks: AuditPick[],
  minimumPower: number,
): RuleSummary[] {
  const groups = new Map<string, AuditPick[]>();
  for (const p of picks) {
    const key = `${p.source}\n${p.rule}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return [...groups.values()].map((group) => {
    const scored = group.flatMap((p) =>
      p.audit?.status === "proxy" && p.audit.published !== null
        ? [p.audit]
        : [],
    );
    const matched = scored.filter((a) =>
      AUDIT_MEASURES.every((m) => auditTotal(a, m) !== null),
    );
    const informative = matched.filter(
      (a) => (a.meanCompetingPower ?? 0) >= minimumPower,
    );
    const published = scored.reduce((sum, a) => sum + a.published!, 0);
    const best = scored.flatMap((a) => auditTotal(a, "best") ?? []);
    return {
      source: group[0].source,
      rule: group[0].rule,
      picks: group.length,
      scored: scored.length,
      matched: matched.length,
      mean: perMeasure(matched, mean),
      median: perMeasure(matched, median),
      informative: informative.length,
      informativeMean: perMeasure(informative, mean),
      best: mean(best),
      bestMedian: median(best),
      basis: Object.fromEntries(
        BEST_BASES.map((b) => [
          b,
          scored.filter((a) => a.bestBasis === b).length,
        ]),
      ) as Record<BestBasis, number>,
      incentiveShare:
        published > 0
          ? scored.reduce((sum, a) => sum + (a.incentives ?? 0), 0) / published
          : null,
    };
  });
}

export function summarizePairs(
  picks: AuditPick[],
  pairs: [string, string][],
): PairSummary[] {
  const decisions = new Map<string, Map<string, AuditPick>>();
  for (const p of picks) {
    const key = `${p.source}\n${p.decision}`;
    if (!decisions.has(key)) decisions.set(key, new Map());
    decisions.get(key)!.set(p.rule, p);
  }
  const out: PairSummary[] = [];
  for (const source of ["trial", "rolling"] as const)
    for (const [left, right] of pairs)
      for (const measure of AUDIT_MEASURES) {
        const differences: number[] = [];
        let samePool = 0,
          wins = 0,
          ties = 0,
          losses = 0;
        for (const [key, rules] of decisions) {
          if (!key.startsWith(source)) continue;
          const a = rules.get(left)?.audit,
            b = rules.get(right)?.audit;
          if (!a || !b) continue;
          const x = auditTotal(a, measure),
            y = auditTotal(b, measure);
          if (x === null || y === null) continue;
          differences.push(x - y);
          if (a.poolId === b.poolId) samePool++;
          else if (
            Math.abs(x - y) <=
            1e-12 * Math.max(1, Math.abs(x), Math.abs(y))
          )
            ties++;
          else if (x > y) wins++;
          else losses++;
        }
        if (!differences.length) continue;
        const total = differences.reduce((a, b) => a + b, 0);
        const without = (extreme: number) =>
          differences.length > 1
            ? (total - extreme) / (differences.length - 1)
            : null;
        out.push({
          source,
          left,
          right,
          measure,
          matched: differences.length,
          samePool,
          wins,
          ties,
          losses,
          meanDifference: total / differences.length,
          withoutBest: without(Math.max(...differences)),
          withoutWorst: without(Math.min(...differences)),
        });
      }
  return out;
}
