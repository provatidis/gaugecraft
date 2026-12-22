# Aero research sources

Investigated 2026-10-22 UTC. This is MetaDEX03 research, not legacy weekly Aerodrome voting. Findings and implementation status are updated below as reads are verified.

| Source                                                                                                 | Use                          | Reliability and limitations                                                                                                                              |
| ------------------------------------------------------------------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| https://aero.xyz/articles/aero-launches-today/                                                         | Launch                       | Official article dated October 21, 2026.                                                                                                                 |
| https://app.aero.xyz/docs/                                                                             | Architecture                 | Official docs: Base root, local pool/gauge/reward deployments on each chain.                                                                             |
| https://app.aero.xyz/docs/features/predictive-allocation/                                              | Pro-rata allocation          | Current docs specify 47-hour cooldown. Marketing page still says 48 hours.                                                                               |
| https://app.aero.xyz/docs/guides/staking-and-allocating/                                               | Stake power and cooldown     | Cooldown per stake per network; perpetual power is constant, fixed power decays.                                                                         |
| https://app.aero.xyz/docs/products/markets/                                                            | Display metric formulas      | Stake APR and estimated rewards are calculated estimates, not stored contract values. Eligible portion of trading fees plus future incentives.           |
| https://app.aero.xyz/docs/features/incentive-programs/                                                 | Program schedule             | Immutable token, budget, start and end. Continuous rate; zero-allocation intervals recoverable by creator.                                               |
| https://github.com/dromos-labs/metadex-public/tree/8b506b450aaa9d4a9f1a77e264f2d9dd508e9ddf            | Contracts/deployments        | Pinned first-party source. Deployments alone do not prove runtime identity.                                                                              |
| https://github.com/dromos-labs/metadex-slipstream-public/tree/f99f2095918cab69eafeffa2c3d0a8762de737b7 | CL pool implementation       | Pinned first-party source, fee and activity tapes.                                                                                                       |
| https://app.aero.xyz/assets/execution.worker-D_OV4Mdl.js                                               | Sugar addresses and read ABI | Public app v0.0.1+8e0f27. App-used, undocumented interface, can change. Extracted data/ABI only; third-party JavaScript is never executed by Gaugecraft. |
| https://app.aero.xyz/assets/figures-C6zk037s.js                                                        | App formula cross-check      | VotingRewardsManager.totalSupply is the reward denominator; gauge raw allocations are not interchangeable.                                               |
| https://app.aero.xyz/assets/pool-BtdNeCDX.js                                                           | USD activity conventions     | Volume divides each token-side amount by two to avoid double counting; missing prices must remain unavailable in Gaugecraft.                             |

## Validated contract semantics

`V3/src/rewards/VotingCheckpoints.sol`: totalSupply() computes current decayed reward power; supplyAt(timestamp) and globalRewardPointHistory(index) expose checkpoints.

`FeeDistribution.sol` and `VotingRewardsManager.sol`: token0/token1 fee accumulators distribute eligible gauge fees at checkpoints, with buffering, integer rounding and pending fees. earnedFees(tokenId,maxCheckpoints) is position-specific and intentionally not called because no wallet or stake ID is needed.

`IncentiveStreaming.sol`: incentiveCount(), incentive(id), incentives(ids); rate is token base units/second scaled by 1e18. `IIncentiveStreaming` describes prefix integrals of inverse supply. IDs begin at 1. Claims/remaining balances are not remaining undistributed future budget.

`ILeafVoter`: allocationCooldown() is configurable; gaugeStates(gauge) has separate emissions state. Gauge caps constrain LP emissions, not a guarantee of higher staking income.

`V3/src/libraries/LeafAllocationLibrary.sol`: an ordinary new vote is booked only for a registered, activated gauge whose emissionCap(gauge) is above zero. A zero cap routes whitelisted token IDs only, and `CLGauge` reports no pending fees to the rewards manager while the cap is zero. Gaugecraft therefore marks a pool active only when Sugar's `gaugeAlive` is true and `emissionsCap` is above zero. An independent onchain check on December 14, 2026 found Sugar's `emissionsCap` equal to the registry's cap for all 36 trial forecasts it examined.

## Formulas

- Stream USD over [t,t+48h] = rate/1e18/10^decimals × max(0,min(end,t+48h)-max(start,t)) × token USD price.
- App-style eligible fees = historical total trading fees × current gaugeLiquidity/liquidity. This eligibility approximation is labelled separately from observed gross fees.
- Display-style rewards = eligible fee approximation + scheduled incentives; no renewal assumed.
- Market power APR (%) = rewards48h/(current reward power × AERO price) × 182.5 × 100. Null for unknown price or zero denominator.
- Personal expected earnings = integral myPower(t)/(otherPower(t)+myPower(t)) × distributableRevenueRate(t) dt. Model adds own power once, subtracting any current allocation already included. Scenarios stress other power only.
- Personal capital APR (%) = earnings48h/stakeValueUSD × 182.5 × 100; USD stake value is an explicit optional local input.

## Public interfaces and implementation

No documented general-purpose Aero history REST API or versioned research SDK was verified in this investigation. The public app exposes a read-only Sugar contract ABI and deployment configuration. Gaugecraft reads these contracts through ordinary public JSON-RPC; it does not depend on app authentication, copy embedded provider credentials, or execute the downloaded app bundle. `config/provenance.json` records the bundle URL, version and SHA-256. This app-used interface is less stable than a documented API, so decoding failures stop the affected collection rather than inventing data.

| Required information              | Read interface                                             | Interpretation / limitation                                                                                                                                          |
| --------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pool universe and identities      | Sugar `count()` and paginated `all(limit,offset,172800,0)` | Pool address and chain ID are the identity. Only pools with nonzero gauge and reward-manager addresses enter allocator research. Registry size includes other pools. |
| Tokens and decimals               | Sugar `tokens(limit,offset,0,addresses)`                   | Symbols are labels, never identities or proof of a dollar peg. Unsupported decimals/metadata leave the affected pool unavailable.                                    |
| Current allocation power          | Pool reward manager `totalSupply()`                        | Current decayed voting reward supply, divided by 1e18. Not the gauge's raw allocation counter.                                                                       |
| Fees and volume                   | Sugar `windowFee0/1`, `windowVolume0/1`, `windowStart/End` | Actual token quantities over the returned interval. At launch this interval is often much shorter than the requested 48 hours.                                       |
| Liquidity and current eligibility | Sugar reserves, `liquidity`, `gaugeLiquidity`              | Current TVL and staked share. Current share approximates eligibility for historical fees; it cannot reconstruct past liquidity ownership.                            |
| Incentives and expiry             | Reward manager `incentiveCount()`, `incentives(ids)`       | All programs, including ended and future programs, are retained; IDs start at 1. Unknown schedule or active token price blocks the reward total.                     |
| Reward accounting check           | `feeRewardPerVotingPower()`                                | Token0/1 fee accumulators retained as raw integer strings. Contract scale is 1e24. Deltas can provide an additional per-power fee check, with limitations below.     |
| Cooldown                          | LeafVoter `allocationCooldown()`                           | Live configuration in seconds. All seven verified networks returned 47 hours. Does not determine a particular stake's eligibility.                                   |
| Historical changes                | Genuine SQLite observations, every 30 minutes              | Changes include decay and new allocation. They are not a count of incoming allocator transactions. No synthetic backfill.                                            |
| Stake APR / rewards               | Local calculation from the above inputs                    | Aero-style reconstruction with Gaugecraft prices; not an official API quote or onchain scalar.                                                                       |

### Networks verified on 2026-10-22

The full addresses, token anchors and public RPC URLs are in `config/chains.json`. Each run checks chain ID, code at the app's Sugar address, a block within 15 minutes of UTC time, and consistent block hash before/after collection. Every state read in a chain run uses the same block number. These checks establish live interface functionality; they are **not** a bytecode-equivalence audit of every deployment.

| Network         | Chain ID | Sugar address                                | Allocator pools in first complete run |
| --------------- | -------- | -------------------------------------------- | ------------------------------------: |
| Base            | 8453     | `0xb2a7bdb79fbe254ddaeb151c9ff7649bddad48e5` |                                   270 |
| OP Mainnet      | 10       | `0x25ec650f0b213300d9576923f1cd2c06428d322e` |                                    30 |
| Arbitrum One    | 42161    | `0xee717411f6e44f9fee011835c8e6faac5deff166` |                                    30 |
| Ethereum        | 1        | `0xa916a76b052acd3b0ff6cc76b55602fba456a85c` |                                    56 |
| Ink             | 57073    | `0xd87ae3ec91d0eb8a98a5fff27c28209dc9233260` |                                    13 |
| Robinhood Chain | 4663     | `0x471c34138d06001aee399af9ebebbdf680b966b3` |                                    68 |
| Arc             | 5042     | `0xc1994f463859f1884e93145608f82f323fe60fae` |                                     7 |

The verified app configuration uses LeafVoter `0x382409fad8503fbcdbb27a4211551fa03e884078` on these networks. Multicall3 at `0xca11bde05977b3631167028862be2a173976ca11` batches ordinary read calls. Source pools preserve their gauge and reward-manager addresses in every snapshot, so they are not guessed from legacy deployments.

The first complete dataset contained 474 allocator pools (473 active). 275 active pools had complete USD reward estimates and 221 had complete USD TVL estimates under the conservative pricing rules. This is a dated validation result, not a promise about ongoing coverage. The genuine database is local and Git-ignored; clones start empty.

## Pricing and metric provenance

USD is not an onchain measurement. The configured stable address is assumed to equal $1: USDC on Base, OP, Arbitrum, Ethereum, Ink and Arc; **USDG on Robinhood**. Token metadata was checked against those exact addresses. The program does not infer a dollar peg from a ticker. There is no depeg detection or external oracle.

Other tokens use up to two hops of price discovery through observed pools. CL price ratio is `(sqrtPriceX96 / 2^96)^2 × 10^(decimals0-decimals1)`; volatile Basic pools use reserve1/reserve0 after decimal conversion. Stable-invariant pools are excluded from price discovery. At least $1,000 of the known-price side's reserve is required. Select the deepest candidate; withhold a price if another candidate with at least 10% of that depth disagrees by more than 33%. These are explicit guardrails, not empirical confidence bounds. Reserve depth does not prove active CL liquidity or manipulation resistance.

Different chains are priced independently; bridged AERO or assets are not automatically assigned another network's price. This causes missing APRs outside Base when a reliable local AERO path is unavailable. Prices can differ from Aero's frontend. Raw token amounts, source windows, price paths and raw pool fields are retained so calculations can be revisited.

- **Observed:** contract addresses, activity token quantities, reward supply, reserve balances, program rate/start/end, source block/hash/time.
- **Derived estimates:** USD volume/TVL, historical eligible fees, next-window incentives, market Stake APR and display-style pool reward total.
- **Forecast assumptions:** future fee level, future competing supply, stress scenarios and personal return estimates.

Volume USD uses `(volume0 × price0 + volume1 × price1) / 2` following the app's convention. Gross fees use the sum of the two token fee amounts. `0` is allowed for an observed zero token amount without requiring a token price; nonzero unpriced quantities remain unavailable. An incomplete priced total is never the sum of only the known components. Aggregate dashboard cards state how many active pools are priced.

The field names `*48h*` refer to the requested window. Actual `windowStart/End` are authoritative. Short launch fee windows are **not scaled up**. Their fee totals can contribute to the explicitly labelled baseline, but a complete 48-hour fee history is not claimed. This can materially understate the fee component of the launch baseline. Market APR still annualizes the display-style total over a nominal 48 hours; it is particularly approximate during this phase.

## Time-weighted allocation model

The share model is grounded in [VotingCheckpoints.sol](https://github.com/dromos-labs/metadex-public/blob/8b506b450aaa9d4a9f1a77e264f2d9dd508e9ddf/V3/src/rewards/VotingCheckpoints.sol), [FeeDistribution.sol](https://github.com/dromos-labs/metadex-public/blob/8b506b450aaa9d4a9f1a77e264f2d9dd508e9ddf/V3/src/rewards/FeeDistribution.sol) and [IncentiveStreaming.sol](https://github.com/dromos-labs/metadex-public/blob/8b506b450aaa9d4a9f1a77e264f2d9dd508e9ddf/V3/src/rewards/IncentiveStreaming.sol). The contract integrates rewards against time-varying voting power. Therefore `myPower / currentPower × revenue` is insufficient unless the denominator includes the new allocation and power remains constant.

Simulator competing power = `(observed total supply − my existing pool power) × (1 + competition shock)`. New intended power is then added once. Reducing an existing allocation is supported. With a fixed stake, own power decays linearly over remaining duration; other power is held constant after the shock. An optional activation delay gives no earnings before activation. Fifteen-minute midpoint integration is split at activation, expiry and every incentive boundary; numerical output is a display estimate, not a claimable integer balance.

The baseline assumes fees arrive uniformly. The revenue-decline scenario halves **all USD revenue**, including incentive-token value; it does not claim the onchain token stream itself changes. Competition scenarios are +0%, +25%, +50% and +100%. Own power is never multiplied by the competing-allocation shock. Unknown principal leaves personal capital APR blank. No compounding, transaction costs, price path, future liquidity change or automatic allocation is modelled.

The 47-hour cooldown and cross-chain propagation constrain actual decisions. Enter an appropriate activation delay if known; the app neither reads a wallet nor determines whether your intended transaction is eligible. A new allocation cannot earn rewards for periods before it becomes effective.

## Persistence heuristic, version `transparent-v1.1`

Forecasts freeze their inputs, creation/maturity times, model version and coverage. Creation time is no earlier than retrieval completion. The model excludes later observations, other pools and the other source namespace. Saved forecasts are never recomputed using future inputs.

The history gate requires at least 47.5 hours of span in the preceding 48 hours, at least 80 priced fee observations, no adjacent observation gap over 75 minutes, and a current source fee window of 47–49 hours. The shortlist also requires a priced current eligible-fee total and positive modeled earnings. These are operational completeness rules for a half-hour collector, **not** enough evidence of predictive skill. Both the source block and the retrieval must be within the last 75 minutes for live opportunity lists.

| Signal                         | Rule and effect                                                                                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fee consistency                | Show coefficient of variation of overlapping trailing fee observations. Forecast fee level is `min(current, median of latest 6h)` once the gate passes. This prevents an upward fee spike receiving immediate growth credit. |
| Allocation pressure            | Positive change over the latest 6h is extended linearly for 48h and capped at +100%; no return boost for outflows. Apply the increase immediately as a conservative timing assumption.                                       |
| Incentive runway               | Integrate fixed programs only across their actual start/end times. No renewal, top-up or invented expiry. Direct effect on revenue.                                                                                          |
| Recurring fee share            | Show fees / total forecast revenue. Descriptive only; no arbitrary score penalty.                                                                                                                                            |
| APR variability                | Coefficient of variation, labelled descriptive. Overlapping observations are correlated. No confidence percentage.                                                                                                           |
| Volume anomaly                 | Compare trailing windows separated by about 48h; both windows and price observations must be available. Descriptive only.                                                                                                    |
| Allocator reaction to high APR | Explicitly “Not calibrated.” A launch dataset cannot establish a reliable elasticity.                                                                                                                                        |

There are no hidden signal weights. Rank eligible candidates by expected USD earnings for 1,000 added power under a declared **50% fee decline plus 50% additional competition** stress, on top of the conservative inflow forecast. Scheduled incentives retain their known timing. This is an illustrative stress, not a percentile, probability or worst-case guarantee. When the selected network has no positively earning, history-qualified candidates, the standard ranking shows positive full-window baselines by expected earnings.

## Forecast evaluation and benchmarks

After 48 hours, select the first observation at/after maturity within 45 minutes. Allocation error can be reported independently. A return proxy also requires at least 80 observations across the window, a genuine pre-origin anchor within 45 minutes, no supply gaps over 75 minutes, complete schedules and prices, and a measured fee window. The usual protocol fee total must have boundaries within 45 minutes of the forecast interval.

Use the endpoint’s trailing eligible fee approximation once when it qualifies. For mature saved selections in the Base WETH/USDC CL50 pool (`0x4a7af46bc8abc00048c6c7920a1488daf568366c`), a missing or misaligned fee window can be reconstructed from the pool’s cumulative trading-fee counters. The opening observation is the frozen input. The closing observation is the last collected at or before maturity. Both counter blocks must precede their respective boundaries by at most three minutes. The separate post-maturity sample and the usual supply, pricing and schedule checks still have to pass.

The service reads both token counters at each recorded canonical block hash and checks its number, timestamp, chain, pool factory, active tape, hook, authorized writer and token order. Gross fees are the integer differences in the two fee counters. MEV fees are already included. The closing valuation uses the original post-maturity sample’s token prices and staked-liquidity fraction. A decreasing counter, changed source, missing price for a positive amount or unsupported instrument leaves the outcome incomplete. This measures protocol-recorded fees between nearby blocks. Fee eligibility, intra-window timing, token prices and the hypothetical allocator’s share remain estimates. The API identifies reconstructed windows with their tape, block hashes, times and raw token fee differences. [Pool tape contract](https://github.com/dromos-labs/metadex-public/blob/8b506b450aaa9d4a9f1a77e264f2d9dd508e9ddf/V3/src/pools/tape/CLPoolTape.sol) · [Historical comparison](https://github.com/provatidis/gaugecraft/blob/main/validation/2026-11-17-fee-windows.json)

Verified block readings are stored once per pool and block in the collector database. The background worker scans the latest 100 mature decisions, bounds reads per pass, and yields for collection and backups. Performance requests reuse stored evidence. Saved forecasts and decisions keep their original inputs.

Assume uniform fee timing, difference cumulative scheduled token awards at each boundary using endpoint prices, and interpolate competing supply to the midpoint of the part of each interval actually held. This preserves token-unit rounding for small awards. Newly created programs can appear in the realized proxy even though they were unknowable at prediction time. Their absence from the frozen prediction is part of the error. This is intentionally labelled “observed-data proxy,” not actual realized rewards.

Absolute error is `abs(prediction − observed proxy)`; percentage error divides that by the absolute observed value and is unavailable when that value is zero. Allocation, revenue and return errors are separate. Token fee accumulator deltas are also saved/evaluated where supported: `1,000 × 1e18 / 1e24 × Σ(deltaAccumulatorToken / 10^tokenDecimals × originPriceToken)`. This supplementary non-diluted per-power check can include checkpoint buffering and endpoint timing error; it is not used to claim exact personal realization.

### Offline measurement audit

The published outcome multiplies 48 hours of gross fees by the staked-liquidity share at one closing observation. That share can move sharply between readings, so the same hold can score very differently depending on the moment it closes. `pnpm audit:outcomes --db RESTORED_COPY --out report.json --csv picks.csv` rescores every matured trial pick and rolling benchmark decision under five fee measures and leaves the published ledger untouched:

| Measure   | Fee part                                                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `closing` | The published one. It must rebuild the saved outcome exactly; the report counts any hold where it does not.                         |
| `sampled` | Gross fees times the staked share interpolated through each sampled interval of the hold.                                           |
| `counter` | Fees the protocol credited per unit of voting power in each interval, times sampled competing power, diluted by 1,000 added power.  |
| `accrued` | Growth in the voter fees a concentrated pool holds pending, with hand-overs rebuilt from the counter, diluted by 1,000 added power. |
| `best`    | The one to read for a hold: `counter` where it advanced in at least 48 sampled intervals, else `accrued`, else `closing`.           |

Incentives, competing power, prices and uniform fee timing are held as published, so only the fee measure differs. The counter is valued at closing prices like the published fee total. It reflects checkpoint timing: a checkpoint can settle fees collected before the hold began, and fees collected late in a hold can wait for a checkpoint after it. It cannot speak for a pool whose competing power is far below 1,000: almost nothing is credited there until someone votes. The counter credits whatever power was voting at the instant of each checkpoint, and half-hourly samples only bracket that power. When a pool's first votes arrive in the same half hour as a checkpoint, the counter's jump belongs to the near-empty pool, not to the power sampled afterwards. The audit therefore rebuilds the counter measure with the lower and with the higher sampled power around every checkpoint and withholds it, with a note, when the two totals differ by more than a tenth. The report repeats each mean for holds whose average competing power is at least `--min-power` (default 10,000) and records how many intervals moved the counter. Paired comparisons give wins, losses and the mean difference with the largest gain and the largest loss removed in turn.

A concentrated pool sets aside the voters’ part of each swap fee as it trades and holds it as a pending balance. Sugar reports that balance as `token0Fees` and `token1Fees`, and the collector keeps it in raw evidence. Between two observations its growth is what accrued to voters, whether or not anyone changed a vote. When the balance is handed over to the rewards contract it drops, and the counter’s advance in the same interval says how much was credited. Adding back what an earlier checkpoint had already credited gives what the balance reached before it emptied. The audit reads 48 hours before each hold to learn that earlier credit and takes nothing as credited before then. Fees handed over while nobody is voting wait in the rewards contract, so a later credit is first set against them and is not counted as new fees. A hand-over in a half hour where competing power also moved leaves the size of the credit uncertain. The measure is rebuilt with the power sampled before and after, and withheld, with a note, when the two totals differ by more than a tenth. An interval whose closing observation shows a zero emission cap counts as nothing, because the gauge reports no pending fees while its cap is zero. Basic pools have no accrued measure, because their pending balance did not track voter fees on the one hold checked. The measure counts fees that accrue during the hold. It leaves out a balance that built up in an empty pool beforehand, which the first voter to arrive would also be credited.

`best` exists because the two protocol measures fail in opposite places. The counter settles fees only when a vote changes, so in a quiet pool it can credit a hold with earlier fees or leave late ones waiting. The accrued measure does not wait for a vote, but it rebuilds every hand-over from a credit. `best` reads the counter where it advanced in at least 48 sampled intervals of the hold, the accrued measure elsewhere, and the published fees where neither is available. Every pick records which basis it used, and the report gives each rule’s mean under `best` over all of its scored holds.

An independent replay rebuilt the completed trial holds from onchain checkpoints, credit by credit, on December 14, 2026. A database copy of December 13 held 27 of those holds, 23 of them worth more than $0.05 per 1,000 added power. Against the replay, the published measure came within 5% on 8 of the 23. The counter stayed within 1.1% on all 11 holds where it advanced at least 48 times, and missed by up to 368% where it advanced fewer than ten times. The accrued measure came within 5% on 19 of its 20, with a worst miss of 5.7%. `best` came within 5% on 22 of the 23. Its worst miss was 17% on a Basic pool, where it falls back to the published measure.

Run it on a restored backup, never on the volume the collector writes to. The command opens the database read-only and treats the copy’s newest live observation as the present, so repeating it on the same copy gives the same report. None of these measures is a realized wallet claim.

### Registered comparison: a simple diluted rule

Written on December 14, 2026, before the decisions it covers. The default rule ranks pools with a forecast and a stress case. This comparison asks whether those steps earn more than plain dilution of current rewards does. The simple rule is fixed here and will be scored once, offline, after the 30-hold trial ends in January 2027.

- **Decisions.** Trial entries made after December 14, 2026, which are slots 14 to 29. Separately, every half-hourly decision saved after that date. Those overlap, so they amount to about one independent hold per 48 hours.
- **Candidates.** The pools the default rule ranks at that decision. They are each pool’s newest observation retrieved by the decision time, kept if it is active and fresh, has a frozen forecast made no later than the decision, and passes the default rule’s gate: a history-based forecast, a fee window of 47 to 49 hours, non-negative eligible fees, allocation, projected allocation, projected fees and projected incentives, and a positive stress score. The set is rebuilt from stored observations and forecasts. A rebuild counts only if it reproduces the saved default pick at every decision it is used for.
- **Score.** `rewards48hUsd × 1,000 / (allocation + 1,000)` from the candidate’s observation. The highest score wins, and a tie goes to the lower pool ID.
- **Outcome.** The picked pool’s frozen forecast at that decision, scored by `pnpm audit:outcomes` like any other pick and read under `best`.
- **Comparison.** Default rule minus simple rule, and each minus highest eligible fees, on decisions where both sides have an outcome. Report the mean, median, wins and losses, with decisions where both picked the same pool shown apart.

Sixteen trial entries cannot settle the question. The result will be reported whichever way it falls. A change to this definition needs a dated note here.

Benchmark selections are frozen after each successful collection cohort: persistence stress ranking, highest current Stake APR, highest estimated pool rewards, and highest eligible fee estimate. For new decisions, the persistence choice uses the same standard-stress ranking as Opportunities at 1,000 additional power, including its positive, priced, active and freshness requirements. Earlier frozen picks retain their original selection rules. Performance also compares mean forecast and observed earnings for the same top picks. Performance pairs the shortlist with each benchmark at the same saved decision time. Each pool’s 48-hour forecast starts at its own observation, so the two start times can differ. Each side must have a selected forecast and a complete, finite observed return proxy. The displayed means and their difference use only those matched windows and the original 1,000 additional reference power. Selecting the same pool is a valid match. Each benchmark can have a different sample. The expandable four-way comparison requires all four selections to have complete proxies in the same window. The 48-hour windows overlap, so they cannot be compounded or counted as independent trades.

## Freshness, reliability and remaining work

JSON-RPC reads are sequential/rate-limited with three attempts, exponential backoff and jitter. Pool pages contain 15 entries and read batches contain up to 60 calls. Per-chain failures preserve earlier data and appear in the run log. Successful individual reads with missing reward supply or schedules produce partial observations. Both source block time and retrieval completion time are stored in UTC. Each source/chain/pool half-hour bucket is immutable after its first successful insert.

Block hashes are checked within collection, but later reorgs are not continuously revalidated. The SQLite lease prevents simultaneous collectors on one local database; this is not a distributed deployment design. Program enumeration can become expensive as contract history grows. No externally hosted service, archive-node requirement or event indexer is introduced.

An exact realized-return research engine would need checkpoint/event reconstruction, token price observations through time, validation of counterfactual supply changes, and settlement/rounding treatment. The published contracts expose checkpoint histories and reward accounting that make further investigation possible; the MVP records snapshots and accumulators instead of claiming that work is complete. More history is also required before testing allocator response or selecting empirically justified stress parameters.

Validation includes live reads across all seven configured networks, 22 offline financial/ingestion tests, TypeScript checking, lint, production build, and browser inspection of live and isolated fixture flows. See README.md for reproducible commands. No synthetic observation was inserted into the live namespace.

## GitHub Pages publication

The hosted build reads static JSON exports from this collector, not a new Aero API. GitHub Actions is scheduled twice per hour, with actual source-block and retrieval timestamps retained. [Pages custom workflows](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages) provide the deployment mechanism. [Scheduled workflow limits](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) allow delays and inactivity-based disablement; the UI never equates scheduled time with a successful observation.

SQLite history and frozen forecasts persist in the repository's `collector-state` prerelease. Uploads use unique names, size/digest checks and three retained complete copies; a failed restore stops publication. The one-time launch seed contains only genuine public observations from this collector, with a SHA-256 and coverage summary in `config/launch-history.json`. Static charts and CSV are limited to 30 days; full history remains in the database. Synthetic fixtures are stored and published under their separate `demo` namespace. Personal simulator inputs never leave browser storage.

## Allocation-size comparisons in Markets

Markets defaults to modeled earnings at the user's intended total power, or **1,000 additional reference power** when no size is entered. Previously frozen forecasts and benchmark choices retain their original model and 1,000-power reference. Personal power is never sent to the server or saved in a forecast.

For current pool allocation `A`, saved existing personal allocation `E`, intended total `P` and forecast allocation `F`:

```text
growth = max(1, F / A) when A > 0, otherwise 1
other = (A - E) × growth
earnings = P / (other + P) × (forecast fees + scheduled incentives)
stress = P / (1.5 × other + P) × (0.5 × forecast fees + scheduled incentives)
```

The forecast extends the pool’s latest six-hour rise over 48 hours. A vote the user placed in those six hours is part of that rise but is not competition. When the rise is at least 90% of the entered existing power, only the rise beyond that existing power is extended, with the same multiplier and +100% cap. Observations cannot date a personal vote. An older stake beside an equally large new arrival is treated as the user’s own vote, which understates competition. A recent top-up smaller than 90% of the total stake still counts as competing growth. Frozen forecasts, the default ranking and every registered trial use no existing power and are unaffected.

**If allocators return** is an optional scenario on Opportunities and Simulator. It uses the standard 50% fee cut and tests competing power at the greater of `1.5 × other` and `48h median allocation − existing personal power`. The user’s current existing power is assumed to have been present in the median. This scenario requires at least 80 valid allocation observations spanning 47½ hours before the cutoff, without an allocation gap over 75 minutes. It is unavailable for baseline or legacy forecasts without a recorded median. It cannot predict the timing of returning capital or first-time inflows. The default shortlist and frozen Performance choices use standard stress.

This compares immediate, constant-power allocations. Scheduled incentives already stop at their actual expiry in the frozen forecast. No new program or USD incentive renewal is assumed. The stress case holds incentive USD value unchanged and is not a confidence interval. Simulator models timing and decay from the same forecast cutoff. Its Markets estimate and Markets stress cases use the same projected other allocation as these comparisons. Current competition is an explicitly selected alternative; additional competition shocks multiply the selected other-power assumption. The starting case with immediate, constant own power matches the corresponding Markets figure. Partial, stale or incomplete inputs do not produce comparable simulated earnings.

Only active, fresh pools with complete nonnegative inputs and a 47–49-hour source fee window receive comparable earnings. Short windows are not extrapolated. History-based estimates and full-window baselines are sorted within separate evidence groups, with missing or partial estimates following unranked. Evidence groups are not a claim that every history-based candidate is better than every baseline. Existing power is browser-local and keyed by source mode, chain and pool; legacy shared existing-power inputs cannot be safely assigned and must be re-entered. Blank intended power ignores personal existing allocations and restores the reference scenario.

The two-pool comparison evaluates each single-pool alternative at the full intended power and each split leg at its assigned share of that same power. Each leg uses the existing allocation for its own pool, the selected starting scenario, activation delay and stake decay. For each of the estimate and stress scenarios, the displayed split difference is the combined earnings minus the larger of the two single-pool earnings evaluated under that same scenario. The combined figure requires two different pools from the same network and source mode with identical forecast start and due times and complete inputs in both legs. The app reports a mixed evidence basis when one forecast is a baseline. Gas, future price changes and stake-specific eligibility remain outside the model. Aero documents weighted manual allocations in its [staking and allocation guide](https://app.aero.xyz/docs/guides/staking-and-allocating/).

## Storage and hosting transition

Storage v5 losslessly compresses records against per-pool dictionaries, deduplicates raw evidence by SHA-256 and references each frozen forecast's exact original snapshot. It does not change formulas, timestamps, prices, outputs or evaluation gates. Online repacking checks each rewritten record byte for byte and resumes from committed batches. Offline migration compares logical fingerprints on a separate SQLite copy. Old input mismatches abort migration. Streaming backups avoid database-sized memory buffers.

[DEPLOYMENT.md](DEPLOYMENT.md) documents measured storage savings, growth estimates, remaining raw-history retention, separate R2 backups, provider limits, health checks and the controlled handover. Configuration is not evidence that deployment, alert delivery or a 48-hour observation period has succeeded. The GitHub collector stays active until its hosting variable is explicitly changed.

## Forecast-readiness diagnostics (October 25, 2026)

Pool analysis now exposes the same rolling 48-hour gates used by `transparent-v1`: at least 80 observations, a span of at least 47.5 hours, no adjacent source-block gap over 75 minutes, at least 80 observations with a known eligible-fee estimate, and a latest protocol fee window of at least 47 hours. Zero observed fees count as priced; missing values do not. Pool identity, source mode, observation time and retrieval cutoff isolate the inputs. The panel is independent of the chart range and reports actual UTC gap boundaries, not an invented backfill or a forecast-accuracy percentage.

Diagnostics are computed for the current market view. Stored forecast bodies, their immutable input records, financial formulas and evaluation gates are unchanged. A compatibility hash over pre-change forecast outputs and regression tests guard that boundary. Passing the history gate does not establish complete current reward inputs or guarantee a future return.

## Five-pool onchain spot check (October 25, 2026)

[Validation record](https://github.com/provatidis/gaugecraft/blob/main/validation/2026-10-25.json) contains five published snapshots independently re-read through ordinary public JSON-RPC at each original block number and hash. All 60 recorded comparisons matched within `1e-8 × max(1, abs(published), abs(recalculated))` for numeric display values; addresses and incentive schedules matched exactly. Cases cover Base WETH/USDC, a Basic pool, scheduled incentives, incentive expiry within 48 hours, and an OP pool with unavailable Stake APR pricing.

The check verifies pool/reward-manager identity, current decayed reward supply, source fee-window boundaries, the 47-hour cooldown, current liquidity eligibility, exact incentive token/rate/start/end records, and independent fee/reward/APR arithmetic. Raw supply, liquidity, fee amounts and program schedules are retained in the report. It never opens or writes the collector database.

USD arithmetic reuses the snapshot’s retained prices. This does **not** independently validate the spot-price discovery path, establish an oracle value, reconcile a same-block official frontend USD quote, audit every contract, or demonstrate predictive accuracy. No numeric discrepancy was observed within this sample. The official [Markets documentation](https://app.aero.xyz/docs/products/markets/), re-read on October 25, continues to describe shared next-48-hour estimated rewards and a variable annualized Stake APR. The fee-eligibility approximation and price differences described above remain limitations.

Repeat the read-only check with `node scripts/validate-protocol.mjs validation/new-check.json` using a new output filename; existing reports are never overwritten. Public RPCs must serve the published blocks; unavailable reads are recorded honestly and cause a nonzero exit rather than a success claim.

## Base liquidity pilot

The live **Provide liquidity** screen studies four concentrated-liquidity pools. For WETH/USDC and cbBTC/USDC it compares the CL50 and CL100 pools on Base. A decision covers one pair at a time. Daily, weekly and less frequent check-ins test widths of 4%/8%, 8%/16% and 16%/32% respectively. Each side uses the same log-price distance from spot and rounds outward to valid ticks. Every modeled position stays fixed for seven days.

The replays use 29 block-pinned observations six hours apart. Base Sugar verifies pool identity and token order. The CL pool supplies price, liquidity, settled AERO growth and fee growth per unit of liquidity. USDC is valued at $1. AERO is priced from the Base AERO/USDC CL200 pool. The estimator moves the prior week's log-price path to today's opening price, values the ending position using concentrated-liquidity token amounts, and compares it with leaving its exact original token quantities untouched. Six-hour changes in growth are weighted by estimated time inside the range under log-linear travel between the sampled prices. Intraperiod paths, trading activity and time in range can differ materially. For the forward scenario AERO holds its decision price. For scoring it uses the closing AERO mark. Settled growth excludes rewards pending gauge settlement at the endpoints.

Unstaked positions receive swap fees. Staked positions receive AERO, with published referral and early-withdrawal terms applied. Both pay a combined $1 gas allowance and 10 basis points of capital for entry and exit friction. Holding costs zero. Inputs start in the required token mix. The model excludes deposits above 1% of opening active liquidity for the selected mode and treats smaller deposits as marginal. It does not simulate swaps, future liquidity dilution, wallet tax or rebalancing.

Daily decisions are frozen before outcomes and kept for 28 UTC decision dates. The final picks mature a week later. Each pair and frequency has a frozen $1,000 pick and headline-APR benchmark. Holding is selected when the best eligible LP has no positive surplus over its own hold. The benchmark compares both APR columns of both pilot pools using Aero's 48-hour list formulas, the CL50/CL100 reference factors of 300/500 basis points, and Gaugecraft prices. We compare displayed precision up to the 9,000% display cap. Address, then reward mode, break ties. The benchmark uses the narrower range of the chosen frequency. An incomplete APR universe leaves the benchmark unavailable. These are reconstructions and can differ from Aero's pricing or screen time.

Forward scores value the hypothetical position and its frozen original token quantities at the closing onchain price. Fee and AERO income use differences of range-specific growth when both boundary clocks prove continuity and the deltas fit global growth. Otherwise, the distinct six-hour estimate is identified beside the score. A missing six-hour observation makes sampled earnings unavailable. Verified range counters and closing token values can still support a score. Results overlap and cannot be compounded. The service archives the decision, source block, opening state, range counters and outcome in a small independent R2 history.

[Official Aero pool list](https://app.aero.xyz/pools) · [Aero liquidity guide](https://app.aero.xyz/docs/products/liquidity/) · [List formulas used for the November 2026 pilot](https://app.aero.xyz/assets/pool-CZeiTMFz.js) · [Verified CL implementation](https://github.com/dromos-labs/metadex-slipstream-public/tree/f99f2095918cab69eafeffa2c3d0a8762de737b7)
