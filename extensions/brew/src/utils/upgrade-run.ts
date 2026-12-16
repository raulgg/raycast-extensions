/**
 * Upgrade runs shared by the menu bar, Show Upgrades, and Upgrade All.
 *
 * Each run is its own LocalStorage key. A second upgrade must not overwrite
 * the first, and a heartbeat of one must not drop the other. Cache is not
 * used: it loads its journal once per process, so a view that already
 * constructed it cannot see a worker's later writes, and a `get` from that
 * process can write the stale journal back. `getItem` reads the database
 * on every call.
 *
 * A live run is not a lock. Another upgrade may start beside it. Cancel is
 * a second key per id, so a heartbeat rewrite cannot drop a cancel the view
 * stored a moment earlier.
 *
 * `UPGRADE_RUN_KEY` is the previous single-record key. It is still read, and
 * the next write of that id moves it to its own key.
 */

import { LocalStorage } from "@raycast/api";
import type { UpgradePackage, UpgradePackageStatus } from "./brew/upgrade";
import { uiLogger } from "./logger";

export const UPGRADE_RUN_KEY = "brew-upgrade-run";
const RUN_PREFIX = "brew-upgrade-run:";
const CANCEL_PREFIX = "brew-upgrade-run-cancel:";

/**
 * A queued or running record whose heartbeat is this old is not live. The
 * worker rewrites the heartbeat about once a second; twenty seconds is long
 * enough to miss a few writes and short enough that a killed worker does not
 * block the next upgrade.
 */
export const LIVE_HEARTBEAT_MS = 20_000;

export type UpgradeRunPhase = "queued" | "running" | "done" | "failed" | "canceled";
export type UpgradeRunScope = "one" | "all";

export interface UpgradeRunPackage {
  name: string;
  isCask: boolean;
  from?: string;
  to?: string;
  pinned?: boolean;
  status?: UpgradePackageStatus;
}

export interface UpgradeRunRecord {
  id: string;
  phase: UpgradeRunPhase;
  scope: UpgradeRunScope;
  /** Packages the click asked to upgrade. The worker does not re-read the menu. */
  selection: UpgradePackage[];
  /** Full rows, so a view with an empty fetch cache can still paint the run. */
  packages: UpgradeRunPackage[];
  queuedAt: number;
  heartbeatAt: number;
  owner?: string;
  error?: string;
}

const PHASES: readonly UpgradeRunPhase[] = ["queued", "running", "done", "failed", "canceled"];
const SCOPES: readonly UpgradeRunScope[] = ["one", "all"];
const STATUSES: readonly UpgradePackageStatus[] = ["upgrading", "upgraded", "failed", "skipped"];

export function cancelKey(id: string): string {
  return `${CANCEL_PREFIX}${id}`;
}

export function runRecordKey(id: string): string {
  return `${RUN_PREFIX}${id}`;
}

/**
 * Every stored run. A per-id key wins over the legacy single record when
 * both name the same id. Damaged JSON is skipped: a record this process
 * cannot trust must not block upgrades.
 */
export async function readUpgradeRuns(): Promise<UpgradeRunRecord[]> {
  try {
    const items = await LocalStorage.allItems();
    const runs: UpgradeRunRecord[] = [];
    const seen = new Set<string>();
    for (const [key, value] of Object.entries(items)) {
      if (!key.startsWith(RUN_PREFIX) || typeof value !== "string") continue;
      const run = parseRun(value);
      if (!run || seen.has(run.id)) continue;
      seen.add(run.id);
      runs.push(run);
    }
    const legacyRaw = items[UPGRADE_RUN_KEY];
    if (typeof legacyRaw === "string") {
      const legacy = parseRun(legacyRaw);
      if (legacy && !seen.has(legacy.id)) runs.push(legacy);
    }
    return runs;
  } catch (err) {
    uiLogger.warn("Could not read the upgrade runs", err);
    return [];
  }
}

/**
 * One run. With an id, that run. Without one, the only stored run, so a
 * caller that still expects a single record keeps working until a second
 * upgrade exists.
 */
export async function readUpgradeRun(id?: string): Promise<UpgradeRunRecord | undefined> {
  if (id) {
    try {
      const raw = await LocalStorage.getItem<string>(runRecordKey(id));
      if (typeof raw === "string" && raw.length > 0) {
        const run = parseRun(raw);
        if (run) return run;
      }
    } catch (err) {
      uiLogger.warn("Could not read the upgrade run", err);
      return undefined;
    }
    const legacy = await readLegacyRun();
    return legacy?.id === id ? legacy : undefined;
  }
  const runs = await readUpgradeRuns();
  return runs.length === 1 ? runs[0] : undefined;
}

/**
 * `queued` or `running`, and only while the heartbeat is younger than
 * {@link LIVE_HEARTBEAT_MS}. A finished phase is never live, however fresh.
 * Oldest first. This is not a lock: another upgrade may be queued beside these.
 */
export async function readLiveRuns(now = Date.now()): Promise<UpgradeRunRecord[]> {
  const runs = await readUpgradeRuns();
  return runs
    .filter((run) => isLive(run, now))
    .sort((a, b) => a.queuedAt - b.queuedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The oldest live run, or nothing. Presence means an upgrade is in progress, not that another must wait. */
export async function readLiveRun(now = Date.now()): Promise<UpgradeRunRecord | undefined> {
  const live = await readLiveRuns(now);
  return live[0];
}

/**
 * The live run still working on this package, preferring the newest.
 * A missing status counts: the click writes the row before brew reports one.
 * A finished status does not, so that package can be started again.
 */
export function runUpgradingPackage(
  runs: readonly UpgradeRunRecord[],
  name: string,
  isCask: boolean,
): UpgradeRunRecord | undefined {
  let match: UpgradeRunRecord | undefined;
  for (const run of runs) {
    if (run.phase !== "queued" && run.phase !== "running") continue;
    const pkg = run.packages.find((row) => row.name === name && row.isCask === isCask);
    if (!pkg || (pkg.status !== undefined && pkg.status !== "upgrading")) continue;
    if (!match || run.queuedAt >= match.queuedAt) match = run;
  }
  return match;
}

export async function writeUpgradeRun(run: UpgradeRunRecord): Promise<void> {
  await LocalStorage.setItem(runRecordKey(run.id), JSON.stringify(run));
  const legacy = await readLegacyRun();
  if (legacy?.id === run.id) await LocalStorage.removeItem(UPGRADE_RUN_KEY);
}

export async function queueRun(input: {
  id?: string;
  scope: UpgradeRunScope;
  selection: UpgradePackage[];
  packages: UpgradeRunPackage[];
  now?: number;
}): Promise<UpgradeRunRecord> {
  const now = input.now ?? Date.now();
  const run: UpgradeRunRecord = {
    id: input.id ?? `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    phase: "queued",
    scope: input.scope,
    selection: input.selection,
    packages: input.packages,
    queuedAt: now,
    heartbeatAt: now,
  };
  await writeUpgradeRun(run);
  return run;
}

/**
 * Take a queued run. The owner is written and then read back: a mismatched
 * owner means another worker stored its own claim in between, and this one
 * must not start brew.
 */
export async function claimRun(id: string, owner: string, now = Date.now()): Promise<UpgradeRunRecord | undefined> {
  const current = await readUpgradeRun(id);
  if (!current || current.phase !== "queued") return undefined;
  const claimed: UpgradeRunRecord = { ...current, phase: "running", owner, heartbeatAt: now };
  await writeUpgradeRun(claimed);
  const readBack = await readUpgradeRun(id);
  if (!readBack || readBack.owner !== owner || readBack.phase !== "running") {
    return undefined;
  }
  return readBack;
}

export async function requestCancel(id: string): Promise<void> {
  await LocalStorage.setItem(cancelKey(id), "1");
}

export async function isCancelRequested(id: string): Promise<boolean> {
  const value = await LocalStorage.getItem(cancelKey(id));
  return value === "1" || value === 1 || value === true;
}

/** Drop one run. A failed launch uses this while that record is still queued. */
export async function deleteUpgradeRun(id?: string): Promise<void> {
  const target = id ?? (await readUpgradeRun())?.id;
  if (!target) {
    await LocalStorage.removeItem(UPGRADE_RUN_KEY);
    return;
  }
  await LocalStorage.removeItem(runRecordKey(target));
  await LocalStorage.removeItem(cancelKey(target));
  const legacy = await readLegacyRun();
  if (legacy?.id === target) await LocalStorage.removeItem(UPGRADE_RUN_KEY);
}

/**
 * Drop finished runs. A live record stays, so a slow paint cannot delete a
 * worker's claim, and one finished run does not take the others with it.
 */
export async function clearFinishedRun(): Promise<void> {
  const runs = await readUpgradeRuns();
  for (const run of runs) {
    if (run.phase === "queued" || run.phase === "running") continue;
    await LocalStorage.removeItem(runRecordKey(run.id));
    await LocalStorage.removeItem(cancelKey(run.id));
  }
  const legacy = await readLegacyRun();
  if (legacy && legacy.phase !== "queued" && legacy.phase !== "running") {
    await LocalStorage.removeItem(cancelKey(legacy.id));
    await LocalStorage.removeItem(UPGRADE_RUN_KEY);
  }
}

function isLive(run: UpgradeRunRecord, now: number): boolean {
  if (run.phase !== "queued" && run.phase !== "running") return false;
  return now - run.heartbeatAt < LIVE_HEARTBEAT_MS;
}

async function readLegacyRun(): Promise<UpgradeRunRecord | undefined> {
  try {
    const raw = await LocalStorage.getItem<string>(UPGRADE_RUN_KEY);
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    return parseRun(raw);
  } catch (err) {
    uiLogger.warn("Could not read the upgrade run", err);
    return undefined;
  }
}

function parseRun(raw: string): UpgradeRunRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<UpgradeRunRecord>;
    if (typeof record.id !== "string" || record.id.length === 0) return undefined;
    if (!isPhase(record.phase) || !isScope(record.scope)) return undefined;
    if (typeof record.queuedAt !== "number" || !Number.isFinite(record.queuedAt)) return undefined;
    if (typeof record.heartbeatAt !== "number" || !Number.isFinite(record.heartbeatAt)) return undefined;
    const selection = parsePackages(record.selection);
    const packages = parseRunPackages(record.packages);
    if (!selection || !packages) return undefined;
    if (record.owner !== undefined && typeof record.owner !== "string") return undefined;
    if (record.error !== undefined && typeof record.error !== "string") return undefined;
    return {
      id: record.id,
      phase: record.phase,
      scope: record.scope,
      selection,
      packages,
      queuedAt: record.queuedAt,
      heartbeatAt: record.heartbeatAt,
      owner: record.owner,
      error: record.error,
    };
  } catch (err) {
    uiLogger.warn("Could not read the upgrade run", err);
    return undefined;
  }
}

function parsePackages(value: unknown): UpgradePackage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const packages: UpgradePackage[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    const { name, isCask } = item as Partial<UpgradePackage>;
    if (typeof name !== "string" || typeof isCask !== "boolean") return undefined;
    packages.push({ name, isCask });
  }
  return packages;
}

function parseRunPackages(value: unknown): UpgradeRunPackage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const packages: UpgradeRunPackage[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    const row = item as Partial<UpgradeRunPackage>;
    if (typeof row.name !== "string" || typeof row.isCask !== "boolean") return undefined;
    if (row.from !== undefined && typeof row.from !== "string") return undefined;
    if (row.to !== undefined && typeof row.to !== "string") return undefined;
    if (row.pinned !== undefined && typeof row.pinned !== "boolean") return undefined;
    if (row.status !== undefined && !isStatus(row.status)) return undefined;
    packages.push({
      name: row.name,
      isCask: row.isCask,
      from: row.from,
      to: row.to,
      pinned: row.pinned,
      status: row.status,
    });
  }
  return packages;
}

function isPhase(value: unknown): value is UpgradeRunPhase {
  return typeof value === "string" && PHASES.includes(value as UpgradeRunPhase);
}

function isScope(value: unknown): value is UpgradeRunScope {
  return typeof value === "string" && SCOPES.includes(value as UpgradeRunScope);
}

function isStatus(value: unknown): value is UpgradePackageStatus {
  return typeof value === "string" && STATUSES.includes(value as UpgradePackageStatus);
}
