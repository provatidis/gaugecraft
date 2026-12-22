# Persistent hosting and storage

On November 15, 2026 the public Pages frontend was using the Railway API, which reported a persistent collector across seven networks and an enabled, current external backup. The daily GitHub release backup workflow applies to GitHub-hosted collection. Check the public [data health](https://gaugecraft-production.up.railway.app/health/data) and [storage health](https://gaugecraft-production.up.railway.app/health/storage) for the latest status.

## Storage contract

Storage v5 keeps the complete observation and forecast ledgers. Repeated fields are compressed against a small immutable example for each pool and record type in the same database. Snapshot metrics, raw evidence and forecast outputs stay individually readable, even when adjacent rows use different encodings. Each forecast still references its exact original observation by content hash. Readers also accept v3 gzip and v4 table-wide dictionaries.

The first v5 writer on v3 or v4 records the historical upper row IDs and upgrades the metadata in a transaction. Use one writer and stop older versions first. After successful collection, the service scans up to 12,288 historical rows in batches of 128, stopping between batches after one minute at most or before the next half hour. It replaces a body only when smaller and byte-identical after decoding. Batches restore original row IDs and save progress in the same transaction. Work yields between batches and pauses for backups, shutdown or an accumulating WAL. `REPACK_ROWS_PER_COLLECTION=0` disables the historical pass. New writes still use v5.

Three indexes that repeated other keys are removed when a writer opens the database. No record changes, and the freed pages are reused by later writes. On a December 13 copy with 1,286,479 observations this freed 225 MB in under a second. The copies made by `storage:v4-copy` and `storage:v3-copy` contain them again, because older versions query through them.

Repacking makes SQLite pages reusable for subsequent writes. The on-disk file can stay the same size. Read `reusablePageBytes` and `databaseBytes` together in [storage health](https://gaugecraft-production.up.railway.app/health/storage). The explicit migration command below creates a physically smaller, verified copy on storage with space for a second database and SQLite’s temporary vacuum files.

Raw evidence is retained in the database in this release. Daily external backups additionally publish a compressed JSONL evidence archive for the preceding 24 hours, with source blocks, timestamps and hashes. That convenience archive is not a complete independent history if a backup day was missed; full database backups retain the complete raw history. There is **no automatic history deletion or cold-storage eviction**. Implement and test retrieval from archives before ever introducing such a policy.

## Local migration and recovery

Run commands with Node 24 and the locked dependencies. Stop every process using the destination before selecting a new database. The source may be live: SQLite's backup API creates a consistent copy. Migration and restore refuse existing destinations.

```sh
pnpm storage:report data/gaugecraft.sqlite
pnpm storage:migrate data/gaugecraft.sqlite data/gaugecraft-v5.sqlite
pnpm storage:backup data/gaugecraft-v5.sqlite data/gaugecraft-v5.sqlite.gz
pnpm storage:restore data/gaugecraft-v5.sqlite.gz data/restore-test.sqlite
node --import tsx server/storage-cli.ts verify data/restore-test.sqlite
```

Keep the `.gz.json` checksum manifest with its `.gz`. Backups use the SQLite online backup API followed by streamed gzip; restoration streams into a new file and checks checksum, compressed and expanded sizes, SQLite integrity and references. No database-sized Buffer is used. Migration needs temporary disk headroom for the old and compacted copies and SQLite's VACUUM work.

To switch to a physically compacted copy, stop the writer before the final copy, verify its report, then set `GAUGECRAFT_DB` to the verified destination. Keep the original for recovery.

**Rollback after upgrade** — An older binary cannot open v5. Keep the current tools, stop the writer and run `pnpm storage:v4-copy SOURCE NEW_DESTINATION` on separate storage with room for an expanded copy and vacuum work. Use `storage:v3-copy` for a v3 reader. These commands preserve observations written since the upgrade and compare logical fingerprints before installation. Only point an older application at the converted copy. Recover a differential backup with the v5 restore tool before converting it.

**Rollback across the index removal** — A v5 version from before this change opens the database but needs `forecast_pool` to find each pool's latest forecast in reasonable time. Stop the writer and run this on the database first; it takes free space again:

```sql
CREATE INDEX IF NOT EXISTS snapshot_history ON snapshots(mode,pool_id,at);
CREATE INDEX IF NOT EXISTS forecast_pool ON forecasts(mode,pool_id,made_at);
CREATE INDEX IF NOT EXISTS forecast_due ON forecasts(mode,due_at,made_at);
```

For an explicit bounded pass on older history, `pnpm storage:repack SOURCE 1024` uses the same saved progress as the service. The GitHub static-mode migration path preserves a pre-upgrade release asset outside rolling retention.

## Capacity evidence

In a December 13 offline replay of 46 October half-hours (474 live pools each), all six groups of logical fingerprints matched between v4 and v5. The first six slots included initial dictionary costs. Across the next 40, additional storage fell from 44,072,960 to 32,620,544 bytes (26%). Across all 46 the reduction was 19%. A separate online pass on 32,832 historical rows made 6,451,200 bytes reusable without vacuuming. These results depend on the data mix. Measure actual daily growth as the change in `databaseBytes - reusablePageBytes`, and check filesystem free space separately. Growth continues as history accumulates.

On November 15 the production volume reported a 2.36 GB database and 1.41 GB of filesystem space free before v4. The online upgrade fits this layout without a second full database. Use separate scratch storage for an offline migration, compact copy or v3 rollback.

On the 53,030,912-byte historical v3 sample described below, a full online pass produced 23,642,112 bytes of reusable SQLite pages. A separate compacted v4 copy occupied 28,786,688 bytes (45.7% smaller), and its compressed backup occupied 16,382,203 bytes. The logical fingerprints matched through migration and restore. Production savings depend on its mix of historical records and new writes.

A consistent local copy measured on October 22, 2026 contained 10,070 live observations and forecasts, 1,685 fixture observations and forecasts, 164 collection runs and 359 decisions. Migration reduced its physical database from **118,562,816 to 53,030,912 bytes (55.27%)**. All logical record fingerprints were identical before migration, after migration and after backup restoration. The compressed backup was 27,212,287 bytes. This copy is a measurement sample, not the authoritative public history for cutover.

For that October v3 sample at 474 pools and 48 observations per pool per day, the measured blended physical size implies approximately **103 MB/day, 3.1 GB/30 days, 9.2 GB/90 days and 37.5 GB/year**. These are linear planning estimates using that sample’s live/fixture mix, including forecasts and indexes. They exclude WAL, temporary files, backups, additional pools and future schema changes. Compression is lossless and does not make growth stop. Run `storage:report` again after a week and before resizing.

A separate synthetic stress test backed up and restored a **2,216,857,600-byte database**, crossing the previous 2 GiB whole-buffer boundary. It completed with a 128 MiB Node heap limit and approximately **139 MiB peak process memory**, and verified restored row counts, payload sizes and SQLite integrity. Its zero-filled payload is deliberately highly compressible; this tests memory behavior and recovery, not realistic backup sizes. Synthetic records were never added to research history. Automated object-storage tests use an in-memory test double. A real R2 recovery was subsequently verified on October 24; see the verified recovery record below. Repeat the drill against the selected handover generation before migration.

Size the persistent volume using recent observed growth and reusable pages, with headroom for WAL and bursts in pool discovery. Keep backup scratch space off the persistent database volume. Budget two database sizes plus headroom for scheduled full copies and three plus headroom for differentials (snapshot, expanded base and compressed changes). When scratch is tight, the scheduler falls back to a full copy. Enable disk alerts before reaching 80% use. Reassess retention and archival retrieval well before a year. [Railway volume limits](https://docs.railway.com/volumes/reference).

## Railway service

Use this repository's Dockerfile and railway.json, one replica, one persistent volume mounted at `/data`. The container runs the normal Node application and its in-process collector. Do not deploy a separate writer against the same SQLite file. Railway volumes do not support replicas and cause brief deployment downtime; this is not a high-availability arrangement. [Railway volumes](https://docs.railway.com/volumes/reference), [health checks](https://docs.railway.com/deployments/healthchecks).

| Setting               | Value / purpose                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GAUGECRAFT_DB`       | `/data/gaugecraft.sqlite` (container default)                                                                        |
| `REQUIRE_EXISTING_DB` | `1` (container default); prevent an empty replacement database                                                       |
| `HOST`                | `0.0.0.0` (container default)                                                                                        |
| `PORT`                | Railway-provided port, otherwise 4317                                                                                |
| `COLLECT`             | `0` during import and verification; remove or set `1` only at handover                                               |
| `ALLOWED_HOSTS`       | Comma-separated custom hostnames, without scheme or port; Railway's generated public domain is allowed automatically |
| `CORS_ORIGINS`        | `https://gaugecraft.sh` for the Pages frontend; explicit origins only                                                |
| `BACKUP_ENABLED`      | `1` after R2 configuration; default disabled                                                                         |
| `BACKUP_FULL_ONLY`    | `1` forces every scheduled backup to be standalone                                                                   |
| `BACKUP_TEMP_DIR`     | Optional directory with sufficient temporary capacity; defaults to OS temp                                           |
| `BOOTSTRAP_R2_BACKUP` | Exact verified `backups/<generation>` or `backup-bases/<generation>` key for first import only; remove after success |

Bootstrap only runs if the configured database is missing. It verifies the backup before creating the file. Without a database or explicit bootstrap generation the hosted container refuses to start. Never leave an old bootstrap key configured as an automatic disaster-recovery policy.

The code has a 25-second graceful-shutdown deadline. Configure Railway's deployment draining period to at least 30 seconds. The collector waits for its current run on shutdown; a forced interruption remains visible as an interrupted run on recovery. Scheduling resumes at the next UTC half-hour boundary without fabricating missed history.

The public API accepts GET and HEAD. The dashboard requests `/api/state?mode=live&view=overview`, which returns one copy of each observation and its current forecast. Pool analysis retrieves rolling coverage for the selected observation through `/api/coverage?mode=live&pool=<pool-id>&at=<observedAt>`. The full `/api/state` response still includes all coverage and forecast inputs.

The API builds an overview again when observations, forecasts or recent collection status change. The overview's `now` is its generation time. The browser checks freshness against its current clock. Performance also updates as forecast and decision windows mature. Both views support gzip and ETag revalidation. History and streamed HTTP CSV cover up to 30 days. Command-line CSV can stream full retained history. Simulator inputs stay on the device.

## R2 backups while the collector remains on GitHub

In GitHub collector mode, the independent **Back up GitHub collector release to R2** workflow reads the latest complete `collector-state` release asset. It never substitutes the local measurement database, starts a collector, or creates empty history. The workflow uses the same concurrency lock as collection, checks GitHub's published SHA-256 and size, uploads a new private R2 generation, then downloads and restores it into a separate database. Success requires matching counts and canonical fingerprints for every observation, full frozen forecast, run and benchmark decision. A verified `recovery.json` receipt is uploaded only after that round trip succeeds.

Cloudflare setup:

1. Enable R2 if needed and create a **private Standard** bucket, for example `gaugecraft-backups`. Leave public access disabled; no public domain or CORS policy is needed.
2. Under **R2 → Manage API tokens**, create an S3 API token with **Object Read & Write**, restricted to that bucket. Use the generated Access Key ID and Secret Access Key, not the Cloudflare API token string.
3. Add four **repository secrets** under [Gaugecraft → Settings → Secrets and variables → Actions](https://github.com/provatidis/gaugecraft/settings/secrets/actions): `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`. The endpoint is the bucket's HTTPS S3 account endpoint, normally `https://<account-id>.r2.cloudflarestorage.com`. Never add these as frontend variables or paste the keys into chat.
4. Open [Back up Gaugecraft to R2](https://github.com/provatidis/gaugecraft/actions/workflows/backup.yml), select **Run workflow**, keep branch `main`, and run it. Missing credentials or an unavailable source cause a visible failed run, never a simulated success.
5. Check the job summary and download the `r2-recovery-report-…` artifact. Confirm `recordsMatch: true` and `restoredFromRemote: true`, with the expected source timestamps and counts. The private generation contains `database.sqlite.gz`, `evidence.ndjson.gz`, `manifest.json` and `recovery.json`.

The workflow is scheduled daily at **03:23 UTC**, with manual runs available, and also verifies a real backup after changes to the backup workflow or its implementation. GitHub can delay or skip scheduled runs; this is a best-effort daily backup, not a guaranteed 24-hour recovery point. Check successful runs and their source timestamps. GitHub failure notifications depend on the repository owner's notification settings. Backup verification does not establish fresh collection and does not repair missing observations.

The workflow only needs read access to repository contents. R2 credentials are supplied to the backup step, not the website build, and are never included in the report. No existing R2 generation is overwritten or automatically deleted. After the first real recovery succeeds, consider a 30-day lifecycle on `backups/`; account usage and any existing R2 storage share the free allowance. Configure billing notifications in Cloudflare and review actual usage before relying on a cost estimate. [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/), [pricing](https://developers.cloudflare.com/r2/pricing/), [GitHub repository secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets).

The same verified command can run locally with those environment settings:

```sh
GITHUB_REPOSITORY=provatidis/gaugecraft pnpm backup:github
```

### First verified R2 recovery

[Run 40094105394](https://github.com/provatidis/gaugecraft/actions/runs/40094105394) succeeded on **October 24, 2026 at 12:31:14 UTC**, using the authoritative `gaugecraft-40094105368-1.sqlite.gz` release asset. Its latest live source observation was **12:30:05 UTC**. The actual R2 download and separate database restoration matched all source fingerprints:

| Record group             |  Count |
| ------------------------ | -----: |
| Live observations        | 14,132 |
| Live frozen forecasts    | 14,132 |
| Fixture observations     |  1,685 |
| Fixture frozen forecasts |  1,685 |
| Collection runs          |    248 |
| Benchmark decisions      |    367 |

The R2 generation is `backups/2026-10-24T12-30-52.804Z-UlOfRq`; its `recovery.json` contains the full source and restored hashes. A [GitHub recovery report artifact](https://github.com/provatidis/gaugecraft/actions/runs/40094105394/artifacts/12559834037) provides the same verification evidence and expires after 30 days. This records one successful real recovery, not evidence that future schedules or collection are uninterrupted. The R2 setup does not require Railway or another application host.

## R2 and independent backups

Create a **private** R2 bucket dedicated to Gaugecraft. Keep database/archive objects private; no public bucket URL is needed. Supply a bucket-scoped access key in the deployment's secret store, never in Git, frontend build variables or chat text:

```text
R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
R2_BUCKET=<private-bucket-name>
R2_ACCESS_KEY_ID=<secret>
R2_SECRET_ACCESS_KEY=<secret>
```

The official S3 SDK uploads streams in bounded 8 MiB multipart chunks with concurrency two and retries. Each uploaded database and evidence archive is streamed back and checked against its local checksum before the complete manifest is published. The backup manifest contains no personal positions or credentials. [Cloudflare's S3 SDK configuration](https://developers.cloudflare.com/r2/examples/aws/aws-sdk-js-v3/).

```sh
GAUGECRAFT_DB=data/gaugecraft-v5.sqlite pnpm backup:r2 save
pnpm backup:r2 restore backups/<verified-generation> data/r2-restore-test.sqlite
node --import tsx server/storage-cli.ts verify data/r2-restore-test.sqlite
```

With `BACKUP_ENABLED=1`, a worker runs 24 hours after the last verified completion, retrying failures after an hour. A download that sends nothing for two minutes fails, and a worker still running after two hours is stopped, its temporary copies removed and the attempt reported as failed. It saves the verified generation key beside SQLite and logs byte counts, duration and sampled process memory. Health reports failures and backups overdue after 36 hours. A total volume loss can cost a day of collection or more during an outage.

- The first scheduled run and at least one per seven days publish an independent full under `backup-bases/` (manifest version 1). Manual saves, GitHub backups and older full copies under `backups/` remain supported.
- Other runs publish a differential under `backups/` (manifest version 2). Its manifest identifies exactly one weekly full and the checksums needed to restore with that day's `database.delta.gz`. No intervening day is required. Each compressed record contains a zero-based little-endian 32-bit index and 4,096 bytes. Missing, invalid or expired bases, unsuitable files and patches at least 80% of the compressed base size trigger a fresh full.
- Every run uses a consistent SQLite copy checked for integrity and foreign keys. Remote read-back verifies compressed sizes and SHA-256, then checks the exact expanded or reconstructed database against the snapshot before publishing the evidence and manifest. Recovery streams to a private file, checks SQLite again and refuses to replace an existing destination or its sidecars. Use the same restore command above with the exact generation key, including its prefix.
- In two small seven-day simulations using October records, one full plus six independent differentials reduced compressed database uploads by 68–69% compared with daily full copies. All 12 reconstructions matched. The comparison excludes evidence, transport, ongoing historical repacking and downloads of the full base. Check production byte counts and Railway usage over a complete week before estimating savings.

**Keep each weekly base longer than every dependent backup.** For example, pair a 30-day lifecycle on `backups/` with at least 40 days on `backup-bases/`, or leave bases unexpired. Check for shorter bucket-wide rules before relying on 30-day recovery. Losing a weekly base also loses recovery for its dependent days. Test restores of a full and a later differential on separate storage before applying any expiry. Keep the pre-migration copy separately. The application never deletes remote backups. Review incomplete multipart uploads, retained storage and lifecycle settings in Cloudflare. [R2 lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

## Health and acceptance

| Endpoint          | Purpose                                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/health/live`    | Railway deployment check; server running. Does not restart the app because an RPC provider is down.                                                       |
| `/health/data`    | External monitor; HTTP 503 if any configured network is stale/missing or its latest run reports an issue. Same 75-minute freshness rule as the dashboard. |
| `/health/storage` | External monitor; HTTP 503 if free persistent disk is below 15% or 1 GiB, or enabled backups have failed/become overdue. Reports if backups are disabled. |

For usage comparisons, `/health/collection-days` reports the last 21 complete UTC days from the live run ledger. Each network-day includes attempt outcomes, distinct half-hours with an attempt, and the pool count from the last successful run. A missing row means no recorded attempts. A null pool count means no successful run that day. Retries count as separate attempts and share a half-hour slot when started in the same interval. Compare these figures alongside Railway's production-service CPU, memory, public egress and attached-volume usage for the same UTC dates. The SQLite file size and reusable pages are operational measurements. Railway supplies the billable usage.

The [production health workflow](https://github.com/provatidis/gaugecraft/actions/workflows/health.yml) runs outside Railway on GitHub Actions. It uses the repository variables `COLLECTOR_HOSTING=railway` and `VITE_API_ORIGIN` on `main`. It requests all three endpoints independently on a five-minute schedule, retries each failing check once after ten seconds and fails the run on a persistent problem. It also checks the network count, observation ages and whether an external backup has been verified in the last 36 hours. A redirect, an HTML fallback or a disabled backup fails the check. Run it manually with **Run workflow** after a hosting change.

GitHub delivers scheduled run notifications to [the account that last changed the schedule](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule). Keep Actions failure notifications enabled and verify the inbox after a real alert. Scheduled jobs can be delayed or dropped, and GitHub can suspend them after 60 days without repository activity. Check the last scheduled run regularly. A green check confirms the three endpoints at probe time. It does not confirm delivery to a phone or the ability to restore a backup.

### Email alerts from a Cloudflare Worker

In the first 16 hours after the health workflow was added on December 13, 2026, GitHub started one scheduled run of about 200 that were due. The workflow therefore cannot be the only alert. `workers/health-alert` is a scheduled Cloudflare Worker that runs the same three checks, from the same `scripts/check-health.ts`, every five minutes and emails the owner.

| Event                                                     | Email                                              |
| --------------------------------------------------------- | -------------------------------------------------- |
| Any check fails on two runs in a row                      | One alert naming each failing check and its reason |
| A different set of checks is failing                      | One changed alert                                  |
| The same checks still fail six hours after the last email | One reminder                                       |
| Every check passes on two runs in a row                   | One recovery notice                                |

A single failed run, such as a restart during a deployment, sends nothing. A delivery that fails is retried on the next run. The Worker keeps one small record in a KV namespace and has no public address.

It needs three things in the Cloudflare account: a KV namespace bound as `STATE`, a domain with Email Routing enabled, and a verified destination address. The sender and recipient are the secrets `ALERT_FROM`, an address on that domain, and `ALERT_TO`, the verified address, so neither is committed. `pnpm alert:check` type-checks the Worker and `pnpm alert:deploy` publishes it with Wrangler.

To prove delivery end to end, write any value to the key `test` in the `STATE` namespace. The next run sends a test email with the live result of the three checks and removes the key. Nothing reports a Worker that has stopped running, so repeat that test after changing the Worker or the Cloudflare account.

On Railway startup the private service logs include **Volume inventory** and **Volume entry** records. They report the database directory's filesystem usage and metadata for up to 64 entries. Names are hashed. Hard links can share an inode, so count those bytes only once. The inventory never follows symlinks or classifies a file as safe to remove. Protect the active database, its journals, the pilot ledger and backup status. Verify any inactive copy on independent storage before relocating it. Use a separate filesystem for recovery drills and allow space for both compressed and expanded copies.

Acceptance requires all seven networks collecting for at least 48 hours, source timestamps advancing, restart and deployment survival, a real R2 restore into a separate environment with matching fingerprints, and confirmed alerts. Record actual gaps or missing inputs; infrastructure cannot recreate observations missed before migration. No claim of uninterrupted collection or completed migration should be made before this evidence exists.

## Controlled cutover from GitHub

1. Leave the existing collector active during code testing. Provision the new service with `COLLECT=0`. Connect R2 and verify account limits and a monthly budget before enabling paid resources.
2. Pause the GitHub workflow and let any active collection finish. Download the latest complete release asset and verify its digest. This is the authoritative public database; do not substitute the local measurement copy.
3. Migrate if needed, preserve a separate rollback copy, upload a verified R2 generation, and configure the Railway bootstrap key. Confirm fingerprints after import and remove the bootstrap setting.
4. Enable exactly one Railway collector. Verify fresh runs across all configured networks and start monitoring. Keep the old public frontend available during verification.
5. Set GitHub repository variables `COLLECTOR_HOSTING=railway` and `VITE_API_ORIGIN` to the verified Railway HTTPS origin. Re-enable the workflow and trigger it manually. This builds only the frontend, skips GitHub collection/storage and makes scheduled events no-ops. Confirm the published site reads the new API with CORS from `https://gaugecraft.sh`.
6. Observe 48 hours and perform the real restore drill. Do not delete old backups or declare completion early. If rolling back, stop the new writer and reconcile its newer observations before resuming the old collector; avoid two divergent histories.

No DNS migration is required for this first step. Passiko and the personal website remain independent.

## Preflight for a future collector move

The public frontend is `https://gaugecraft.sh`. For a replacement service, set its `CORS_ORIGINS` to that exact origin; the API hostname belongs in `ALLOWED_HOSTS`, not the frontend hostname. Keep the existing API origin until the replacement passes read-only, CORS and data checks.

Before handover, record the selected GitHub release asset, its published SHA-256, its latest live observation timestamp and the verified R2 generation. Restore that exact generation into a separate database and compare all record fingerprints with the release source. Keep `COLLECT=0` on the replacement service during these checks. The local `data/migration/compact.sqlite` is an old measurement copy and must never be used as the public handover database.

Confirm the production health workflow above targets the new origin and reaches the intended recipient. Provider spending and process resource alerts are separate from these HTTP probes.

Record a 48-hour observation log after cutover: per-network source timestamps and gaps, collector errors, backup success and restoration, restart/deployment survival, disk headroom and alert delivery. History gates remain unchanged and may require further collection even after the operational observation period.

## Base LP pilot on the existing service

The Base collector enables the four-week LP pilot on the same process and volume. Opening the LP page reads a saved decision from `/api/liquidity`. Collection uses read-only Base RPC. A decision is published once per UTC date and each frozen pick is scored after seven days. The LP job defers while the main backup runs. Its working file is `GAUGECRAFT_DB.lp-v1.json` beside the allocator database.

With external backups enabled, each changed LP ledger is written to a content-addressed generation and to `lp-pilot/base-v1/latest.json` in the configured private R2 bucket. Both objects are downloaded, parsed and compared byte for byte. If the local LP file is missing on startup, the service restores the latest generation before collecting. The API reports the last successful verification in `restoredAt`. The production log entry **Base LP pilot** reports actual RPC requests, batched contract reads, archive bytes, elapsed time and shared-process CPU during the run. Compare service-wide Railway memory, CPU and egress across daily backups against the $10 incremental monthly pilot budget.
