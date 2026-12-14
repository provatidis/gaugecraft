import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  AUDIT_MEASURES,
  auditOutcome,
  auditTotal,
  summarizePairs,
  summarizeRules,
  type AuditPick,
  type OutcomeAudit,
} from "../src/analysis/outcome-audit.js";
import {
  PROSPECTIVE_CLOSE,
  prospectiveRules,
} from "../src/shared/prospective.js";
import { feeTapeReader } from "./fee-tape-evidence.js";
import { prospectiveEntries } from "./prospective-store.js";
import { Store } from "./store.js";

// Rescores matured picks under three fee measures. Read-only: point it at a
// restored copy of the database, never at the volume the collector is writing.
const { values } = parseArgs({
  options: {
    db: { type: "string" },
    out: { type: "string" },
    csv: { type: "string" },
    rolling: { type: "string", default: "all" },
    "min-power": { type: "string", default: "10000" },
    now: { type: "string" },
  },
});
if (!values.db)
  throw new Error(
    "Usage: outcome-audit-cli.ts --db RESTORED_COPY [--out report.json] [--csv picks.csv] [--rolling all|COUNT] [--min-power 10000] [--now UNIX_SECONDS]",
  );
const rolling =
  values.rolling === "all"
    ? -1
    : Math.max(0, Math.floor(Number(values.rolling)));
const minimumPower = Number(values["min-power"]);
if (!Number.isFinite(rolling) || !(minimumPower >= 0))
  throw new Error("--rolling and --min-power must be numbers");

const store = new Store(values.db, { readOnly: true });
try {
  // A restored copy is static, so its newest observation is the reproducible present.
  const now = values.now
    ? Number(values.now)
    : Number(
        store.db
          .prepare("SELECT MAX(at) AS at FROM snapshots WHERE mode='live'")
          .get()!.at ?? 0,
      );
  if (!Number.isSafeInteger(now) || now <= 0)
    throw new Error("The database has no live observations to audit");
  const tape = feeTapeReader(store.db);
  const cache = new Map<
    string,
    { label: string | null; audit: OutcomeAudit | null }
  >();
  const audit = (id: string | null) => {
    if (!id) return { label: null, audit: null };
    const known = cache.get(id);
    if (known) return known;
    const f = store.forecastById("live", id, false);
    const value = f
      ? {
          label: `${f.input.token0.symbol}/${f.input.token1.symbol} · ${f.input.chain} · ${f.input.poolType > 0 ? `CL${f.input.poolType}` : "Basic"}`,
          audit: auditOutcome(
            f,
            store.history(
              "live",
              f.poolId,
              f.madeAt - PROSPECTIVE_CLOSE,
              f.dueAt + PROSPECTIVE_CLOSE,
              false,
            ),
            now,
            tape,
          ),
        }
      : { label: null, audit: null };
    cache.set(id, value);
    if (cache.size % 250 === 0)
      console.error(`Audited ${cache.size} distinct forecasts`);
    return value;
  };

  const picks: AuditPick[] = [];
  for (const entry of prospectiveEntries(store.db)) {
    if (entry.dueAt + PROSPECTIVE_CLOSE > now) continue;
    for (const rule of prospectiveRules)
      picks.push({
        source: "trial",
        decision: entry.slot,
        at: entry.at,
        rule,
        ...audit(entry.choices[rule]),
      });
  }
  const hasDecisions = store.db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='decisions'",
    )
    .get();
  if (hasDecisions && rolling !== 0)
    for (const row of store.db
      .prepare(
        "SELECT at,body FROM decisions WHERE mode='live' AND at<=? ORDER BY at DESC LIMIT ?",
      )
      .all(now - 48 * 3600 - PROSPECTIVE_CLOSE, rolling)) {
      const choices = JSON.parse(String(row.body)) as Record<
        string,
        string | null
      >;
      for (const [rule, id] of Object.entries(choices))
        picks.push({
          source: "rolling",
          decision: Number(row.at),
          at: Number(row.at),
          rule,
          ...audit(id),
        });
    }

  const rules = summarizeRules(picks, minimumPower);
  const pairs = summarizePairs(picks, [
    ["persistence", "highestFees"],
    ["returning", "highestFees"],
    ["returning", "persistence"],
    ["persistence", "highestRewards"],
    ["persistence", "highestApr"],
  ]);
  const scored = picks.filter((p) => p.audit?.status === "proxy");
  const report = {
    asOf: now,
    minimumPower,
    measures: {
      closing:
        "Published outcome: gross fees times the staked share at the closing observation.",
      sampled:
        "Gross fees times the staked share interpolated through each sampled interval.",
      counter:
        "Fees credited by the protocol's per-power counter, diluted by 1,000 added power. Withheld where competing power moved at a checkpoint; not informative where competing power is far below 1,000.",
    },
    counts: {
      picks: picks.length,
      scored: scored.length,
      unreconciled: scored.filter((p) => !p.audit!.reconciled).length,
      distinctForecasts: cache.size,
      counterWithheld: scored.filter((p) => p.audit!.counterFees === null)
        .length,
    },
    rules,
    pairs,
    picks,
  };
  if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2));
  if (values.csv) {
    const cell = (v: unknown) =>
      v === null || v === undefined
        ? ""
        : /[",\n]/.test(String(v))
          ? `"${String(v).replaceAll('"', '""')}"`
          : String(v);
    const header = [
      "source",
      "decision",
      "at",
      "rule",
      "label",
      "poolId",
      "forecastId",
      "status",
      ...AUDIT_MEASURES,
      "incentives",
      "counterPer1000",
      "counterMoves",
      "grossFees",
      "closingShare",
      "meanShare",
      "meanCompetingPower",
      "note",
    ];
    const lines = picks.map((p) => {
      const a = p.audit;
      return [
        p.source,
        p.decision,
        new Date(p.at * 1000).toISOString(),
        p.rule,
        p.label,
        a?.poolId,
        a?.forecastId,
        a?.status ?? "missing",
        ...AUDIT_MEASURES.map((m) => (a ? auditTotal(a, m) : null)),
        a?.incentives,
        a?.counterPer1000,
        a?.counterMoves,
        a?.grossFees,
        a?.closingShare,
        a?.meanShare,
        a?.meanCompetingPower,
        a?.status === "proxy" ? a.counterNote : a?.reason,
      ]
        .map(cell)
        .join(",");
    });
    await writeFile(values.csv, [header.join(","), ...lines, ""].join("\n"));
  }

  const usd = (v: number | null) =>
    v === null ? "     –" : v.toFixed(3).padStart(6);
  console.log(
    `As of ${new Date(now * 1000).toISOString()}: ${picks.length} picks, ${scored.length} scored, ${report.counts.unreconciled} not rebuilt exactly, ${report.counts.counterWithheld} without a counter measure.`,
  );
  console.log(
    "\nMean earnings per 1,000 added power per hold, on holds with all three measures",
  );
  for (const r of rules)
    console.log(
      `${r.source.padEnd(7)} ${r.rule.padEnd(14)} holds ${String(r.matched).padStart(4)}  closing ${usd(r.mean.closing)}  sampled ${usd(r.mean.sampled)}  counter ${usd(r.mean.counter)}  |  competing power ≥ ${minimumPower}: holds ${String(r.informative).padStart(4)}  closing ${usd(r.informativeMean.closing)}  sampled ${usd(r.informativeMean.sampled)}  counter ${usd(r.informativeMean.counter)}`,
    );
  console.log("\nPaired differences (left minus right)");
  for (const p of pairs)
    console.log(
      `${p.source.padEnd(7)} ${`${p.left} − ${p.right}`.padEnd(30)} ${p.measure.padEnd(8)} holds ${String(p.matched).padStart(4)}  same pool ${String(p.samePool).padStart(4)}  won ${String(p.wins).padStart(4)}  lost ${String(p.losses).padStart(4)}  mean ${usd(p.meanDifference)}  without best ${usd(p.withoutBest)}  without worst ${usd(p.withoutWorst)}`,
    );
} finally {
  store.close();
}
