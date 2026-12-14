import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoSnapshot } from "../server/demo.js";
import { Store } from "../server/store.js";
import {
  PROSPECTIVE_HOLD as hold,
  PROSPECTIVE_START as start,
} from "../src/shared/prospective.js";

test("the audit command rescores a restored copy without writing to it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gc-audit-"));
  const file = join(dir, "copy.sqlite"),
    out = join(dir, "report.json"),
    csv = join(dir, "picks.csv");
  const store = new Store(file);
  try {
    // Two days of history, the first trial hold, and the 45 minutes it needs to settle.
    for (let at = start - hold; at <= start + hold + 3600; at += 1800) {
      store.ingest(
        [0, 1].map((index) => ({
          ...demoSnapshot(at, index, start),
          mode: "live" as const,
          programs: [],
          feeAccumulator0: "0",
          feeAccumulator1: String(Math.floor((at - start + hold) / 1800) * 1e9),
          // The pending voter fee balance the accrued measure reads from raw evidence.
          raw: {
            token0Fees: "0",
            token1Fees: String(Math.floor((at - start + hold) / 1800) * 1e10),
            emissionsCap: "1",
          },
        })),
      );
      store.saveDecision("live", at + 10);
    }
  } finally {
    store.close();
  }
  try {
    const before = await readFile(file);
    const printed = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "server/outcome-audit-cli.ts",
        "--db",
        file,
        "--out",
        out,
        "--csv",
        csv,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    assert.deepEqual(await readFile(file), before);
    assert.match(printed, /Paired differences/);
    const report = JSON.parse(await readFile(out, "utf8"));
    assert.equal(report.asOf, start + hold + 3600);
    assert.equal(report.counts.unreconciled, 0);
    assert.equal(report.counts.counterWithheld, 0);
    const trial = report.picks.filter((p: any) => p.source === "trial");
    assert.equal(trial.length, 5);
    const fees = trial.find((p: any) => p.rule === "highestFees");
    assert.equal(fees.audit.status, "proxy");
    assert.equal(fees.audit.reconciled, true);
    assert.equal(fees.audit.counterMoves, 96);
    assert.ok(fees.audit.counterFees > 0 && fees.audit.sampledFees > 0);
    assert.equal(report.counts.accruedWithheld, 0);
    assert.ok(fees.audit.accruedFees > 0);
    assert.equal(fees.audit.bestBasis, "counter");
    assert.equal(fees.audit.bestFees, fees.audit.counterFees);
    // Rolling decisions that matured inside the copy are scored as well.
    assert.ok(report.picks.some((p: any) => p.source === "rolling"));
    assert.ok(
      report.rules.some(
        (r: any) => r.source === "trial" && r.rule === "highestFees",
      ),
    );
    const lines = (await readFile(csv, "utf8")).trim().split("\n");
    assert.equal(lines.length, report.picks.length + 1);
    assert.match(lines[0], /^source,decision,at,rule,label/);
    assert.match(lines[0], /,counter,accrued,best,bestBasis,/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
