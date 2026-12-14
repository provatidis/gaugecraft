import { checkHealth } from "../../../scripts/check-health.js";

// Alert rules for the production health checks. The Worker in index.ts runs
// this every five minutes. It reuses the probes from scripts/check-health.ts,
// so the Worker and the GitHub workflow always agree on what healthy means.

// One bad run can be a restart or a network blip. Two in a row is a problem,
// and two good runs in a row end it.
export const CONFIRM_RUNS = 2;
export const REMIND_AFTER = 6 * 3600;

export interface Finding {
  path: string;
  error: string;
}
export interface AlertMessage {
  subject: string;
  text: string;
}
export interface AlertState {
  // When the current run of failures began, and how many runs it has lasted.
  since: number | null;
  failures: number;
  // Passing runs in a row since the owner was told about a problem.
  recoveries: number;
  // Set once the owner has been told. Cleared after recovery.
  notified: { at: number; paths: string[] } | null;
}
export interface AlertStore {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export const idle: AlertState = {
  since: null,
  failures: 0,
  recoveries: 0,
  notified: null,
};

const utc = (seconds: number) =>
  new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") +
  " UTC";
const names = (paths: string[]) =>
  paths.map((path) => path.replace("/health/", "")).join(", ");
const list = (findings: Finding[]) =>
  findings.map(({ path, error }) => `${path}: ${error}`).join("\n");

export function decide(
  previous: AlertState,
  findings: Finding[],
  now: number,
  origin: string,
): { state: AlertState; message: AlertMessage | null } {
  if (!findings.length) {
    if (!previous.notified) return { state: idle, message: null };
    const recoveries = previous.recoveries + 1;
    if (recoveries < CONFIRM_RUNS)
      return { state: { ...previous, recoveries }, message: null };
    return {
      state: idle,
      message: {
        subject: "Gaugecraft health recovered",
        text: `All production health checks at ${origin} have passed on ${CONFIRM_RUNS} runs in a row.\n\nThey had been failing since ${utc(previous.since ?? now)}. Checked at ${utc(now)}.`,
      },
    };
  }
  const paths = findings.map((finding) => finding.path).sort();
  const since = previous.since ?? now;
  // Stop counting once confirmed, so a long outage does not rewrite the state every run.
  const failures = Math.min(previous.failures + 1, CONFIRM_RUNS);
  const state = { since, failures, recoveries: 0, notified: previous.notified };
  const detail = `${list(findings)}\n\nFailing since ${utc(since)}. Checked ${origin} at ${utc(now)}.\nA reminder follows every ${REMIND_AFTER / 3600} hours until the checks pass ${CONFIRM_RUNS} runs in a row.`;
  const tell = (subject: string, opening: string) => ({
    state: { ...state, notified: { at: now, paths } },
    message: {
      subject: `${subject}: ${names(paths)}`,
      text: `${opening}\n\n${detail}`,
    },
  });
  if (!previous.notified)
    return failures < CONFIRM_RUNS
      ? { state, message: null }
      : tell(
          "Gaugecraft health alert",
          `Production health checks have failed on ${CONFIRM_RUNS} runs in a row.`,
        );
  if (previous.notified.paths.join() !== paths.join())
    return tell(
      "Gaugecraft health alert changed",
      "A different set of production health checks is failing now.",
    );
  if (now - previous.notified.at >= REMIND_AFTER)
    return tell(
      "Gaugecraft health alert continues",
      "Production health checks are still failing.",
    );
  return { state, message: null };
}

const parse = (saved: string | null): AlertState => {
  try {
    const state = JSON.parse(saved ?? "null");
    return state &&
      Number.isSafeInteger(state.failures) &&
      Number.isSafeInteger(state.recoveries)
      ? state
      : idle;
  } catch {
    return idle;
  }
};

export async function runMonitor(options: {
  origin: string;
  store: AlertStore;
  notify(message: AlertMessage): Promise<void>;
  request?: typeof fetch;
  retryMs?: number;
  clock?: () => number;
}) {
  const { origin, store, notify } = options;
  const results = await checkHealth(origin, options.request, options.retryMs);
  const findings = results.flatMap(({ path, error }) =>
    error ? [{ path, error }] : [],
  );
  const now = (options.clock ?? (() => Math.floor(Date.now() / 1000)))();
  const saved = await store.read("state");
  const previous = parse(saved);
  const { state, message } = decide(previous, findings, now, origin);
  // Send before saving. If delivery fails, the next run decides the same way and tries again.
  if (message) await notify(message);
  const next = JSON.stringify(state);
  if (next !== JSON.stringify(previous)) await store.write("state", next);
  // Writing any value under "test" asks the next run to prove delivery end to end.
  const test = (await store.read("test")) !== null;
  if (test) {
    await notify({
      subject: "Gaugecraft health alert test",
      text: `This is a test of the Gaugecraft health alerts. No action is needed.\n\n${
        findings.length
          ? `Checks failing right now:\n${list(findings)}`
          : `All ${results.length} production checks at ${origin} passed at ${utc(now)}.`
      }`,
    });
    await store.remove("test");
  }
  return { failing: findings, sent: message?.subject ?? null, test };
}
