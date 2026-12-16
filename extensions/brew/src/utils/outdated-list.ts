/**
 * One outdated list for the menu bar and Show Upgrades.
 *
 * LocalStorage, not Cache. A Cache loads its journal once per process, so
 * the menu cannot see a list the other command wrote. `getItem` reads the
 * database on every call.
 *
 * `refreshOutdatedList` is the only full sequence: skip-update fetch, then
 * `brew update`, then skip-update again. The first success is published as
 * `outdated` so both sides can paint while the update is still running. The
 * second success is published as `ready` and replaces that paint, including
 * when only versions changed. A failure keeps the previous results.
 *
 * A fetch heartbeat younger than `LIVE_HEARTBEAT_MS` means a sequence is
 * already running in some process. The next caller returns that record and
 * does not start brew.
 */

import { environment, LocalStorage } from "@raycast/api";
import { brewFetchOutdated, brewUpdate } from "./brew/fetch";
import { normalizeOutdatedResults } from "./brew/helpers";
import { BrewLockError, ensureError, getErrorMessage, isBrewLockError } from "./errors";
import { brewLogger } from "./logger";
import { relaunchServicesMenu } from "./relaunch-menu";
import type { OutdatedResults } from "./types";
import { LIVE_HEARTBEAT_MS, type UpgradeRunRecord } from "./upgrade-run";

export const OUTDATED_LIST_KEY = "brew-outdated-list";

const HEARTBEAT_MS = 1000;

export type OutdatedListPhase = "outdated" | "ready";

export interface OutdatedListFailure {
  lock: boolean;
  message: string;
}

export interface OutdatedListRecord {
  /** Greedy Upgrades value used for this fetch. A mismatch is withheld. */
  greedy: boolean;
  results?: OutdatedResults;
  /** Clock before the fetch that produced `results`. Removals compare against it. */
  startedAt?: number;
  phase?: OutdatedListPhase;
  /** Set while a sequence is in progress. Cleared on `ready` or on failure. */
  fetchId?: string;
  heartbeatAt?: number;
  /** Last sequence error. Previous `results` stay. */
  failure?: OutdatedListFailure;
}

export interface RefreshOutdatedListOptions {
  greedy: boolean;
  signal?: AbortSignal;
  /** Clock for the single-flight check. Defaults to `Date.now()`. */
  now?: number;
  /** Called after each successful publish, before the menu relaunch. */
  onPublish?: (record: OutdatedListRecord) => void;
}

export function failureToError(failure: OutdatedListFailure): Error {
  return failure.lock ? new BrewLockError(failure.message) : new Error(failure.message);
}

/** A record fetched under the other Greedy Upgrades value is not this count. */
export function outdatedListForGreedy(
  record: OutdatedListRecord | undefined,
  greedy: boolean,
): OutdatedListRecord | undefined {
  if (!record || record.greedy !== greedy) return undefined;
  return record;
}

/** True while some process is inside the sequence and its heartbeat is fresh. */
export function outdatedFetchInFlight(record: OutdatedListRecord | undefined, now = Date.now()): boolean {
  if (!record?.fetchId || record.heartbeatAt === undefined) return false;
  const age = now - record.heartbeatAt;
  return age >= 0 && age < LIVE_HEARTBEAT_MS;
}

export async function readOutdatedList(): Promise<OutdatedListRecord | undefined> {
  try {
    const raw = await LocalStorage.getItem<string>(OUTDATED_LIST_KEY);
    if (typeof raw !== "string" || raw.length === 0) return undefined;
    return parseList(raw);
  } catch (err) {
    brewLogger.warn("Could not read the outdated list", err);
    return undefined;
  }
}

/**
 * Rows for a live run when the shared list has nothing to paint. Both
 * surfaces use this so an empty cache still shows the packages in the run.
 */
export function outdatedFromRun(run: UpgradeRunRecord): OutdatedResults {
  const formulae: OutdatedResults["formulae"] = [];
  const casks: OutdatedResults["casks"] = [];
  for (const pkg of run.packages) {
    const row = {
      name: pkg.name,
      current_version: pkg.to ?? "",
      installed_versions: pkg.from ? [pkg.from] : [],
      pinned: pkg.pinned === true,
    };
    if (pkg.isCask) casks.push({ ...row, token: pkg.name });
    else formulae.push(row);
  }
  return { formulae, casks };
}

/** Rows for every live run when the shared list has nothing to paint. The first run to name a package wins. */
export function outdatedFromRuns(runs: readonly UpgradeRunRecord[]): OutdatedResults {
  const formulae: OutdatedResults["formulae"] = [];
  const casks: OutdatedResults["casks"] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    const rows = outdatedFromRun(run);
    for (const formula of rows.formulae) {
      const key = `formula:${formula.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      formulae.push(formula);
    }
    for (const cask of rows.casks) {
      const key = `cask:${cask.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      casks.push(cask);
    }
  }
  return { formulae, casks };
}

/**
 * Skip-update fetch used by Upgrade All and Show Vulnerabilities.
 *
 * Publishes `phase: "outdated"` only. A `ready` record is returned as-is:
 * a skip-update result must not replace the post-update list. An in-flight
 * sequence is left alone for the same reason.
 */
export async function loadOutdatedSnapshot(options: {
  greedy: boolean;
  signal?: AbortSignal;
}): Promise<OutdatedListRecord | undefined> {
  const existing = await readOutdatedList();
  if (existing && (outdatedFetchInFlight(existing) || isReadyFor(existing, options.greedy))) {
    return existing;
  }
  if (options.signal?.aborted) return existing;

  const startedAt = Date.now();
  let results: OutdatedResults;
  try {
    results = normalizeOutdatedResults(await brewFetchOutdated(options.greedy, options.signal, true));
  } catch (err) {
    if (isAbort(err, options.signal)) return existing;
    const error = ensureError(err);
    brewLogger.warn("Outdated snapshot failed", { message: error.message });
    const failure = storedFailure(error);
    const kept = existing?.greedy === options.greedy ? existing : undefined;
    const record = withFailure(kept, options.greedy, failure);
    await writeList(record);
    return record;
  }

  if (options.signal?.aborted) return existing;
  const latest = await readOutdatedList();
  if (latest && (outdatedFetchInFlight(latest) || isReadyFor(latest, options.greedy))) {
    return latest;
  }

  const record: OutdatedListRecord = {
    greedy: options.greedy,
    results,
    startedAt,
    phase: "outdated",
  };
  await writeList(record);
  await relaunchUnlessThisIsTheMenu();
  return record;
}

/** The full check. See the module comment for the two publishes. */
export async function refreshOutdatedList(options: RefreshOutdatedListOptions): Promise<OutdatedListRecord> {
  const now = options.now ?? Date.now();
  const existing = await readOutdatedList();
  if (existing && existing.greedy === options.greedy && outdatedFetchInFlight(existing, now)) {
    return existing;
  }

  const fetchId = `${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const claimed = claimRecord(options.greedy, existing, fetchId, now);
  await writeList(claimed);
  const readBack = await readOutdatedList();
  if (!readBack || readBack.fetchId !== fetchId) {
    return (readBack?.greedy === options.greedy ? readBack : existing) ?? claimed;
  }

  let chain: Promise<void> = Promise.resolve();
  const mutate = (build: (current: OutdatedListRecord) => OutdatedListRecord | undefined) => {
    chain = chain.then(async () => {
      const current = await readOutdatedList();
      if (!current || current.fetchId !== fetchId) return;
      const next = build(current);
      if (next) await writeList(next);
    });
    return chain;
  };

  const timer = setInterval(() => {
    void mutate((current) => ({ ...current, heartbeatAt: Date.now() }));
  }, HEARTBEAT_MS);

  const publish = async (record: OutdatedListRecord, keepFetch: boolean): Promise<boolean> => {
    let wrote = false;
    await mutate(() => {
      wrote = true;
      const next = { ...record };
      delete next.failure;
      if (!keepFetch) {
        delete next.fetchId;
        delete next.heartbeatAt;
      }
      return next;
    });
    if (!wrote) return false;
    options.onPublish?.(record);
    await relaunchUnlessThisIsTheMenu();
    return true;
  };

  try {
    if (options.signal?.aborted) {
      await clearFetch(mutate);
      return (await readOutdatedList()) ?? claimed;
    }

    const startedAt = Date.now();
    const first = normalizeOutdatedResults(await brewFetchOutdated(options.greedy, options.signal, true));
    const outdated: OutdatedListRecord = {
      greedy: options.greedy,
      results: first,
      startedAt,
      phase: "outdated",
      fetchId,
      heartbeatAt: Date.now(),
    };
    if (!(await publish(outdated, true))) {
      return (await readOutdatedList()) ?? outdated;
    }
    if (options.signal?.aborted) {
      await clearFetch(mutate);
      return (await readOutdatedList()) ?? outdated;
    }

    await brewUpdate(options.signal);
    if (options.signal?.aborted) {
      await clearFetch(mutate);
      return (await readOutdatedList()) ?? outdated;
    }

    const secondStartedAt = Date.now();
    const second = normalizeOutdatedResults(await brewFetchOutdated(options.greedy, options.signal, true));
    const ready: OutdatedListRecord = {
      greedy: options.greedy,
      results: second,
      startedAt: secondStartedAt,
      phase: "ready",
      heartbeatAt: Date.now(),
    };
    await publish(ready, false);
    const published = await readOutdatedList();
    return published?.phase === "ready" ? published : ready;
  } catch (err) {
    if (isAbort(err, options.signal)) {
      await clearFetch(mutate);
      return (await readOutdatedList()) ?? claimed;
    }
    const error = ensureError(err);
    brewLogger.warn("Outdated list refresh failed", { message: error.message });
    const failure = storedFailure(error);
    await mutate((current) => {
      const next = { ...current, failure };
      delete next.fetchId;
      delete next.heartbeatAt;
      return next;
    });
    return (await readOutdatedList()) ?? { ...claimed, failure, fetchId: undefined, heartbeatAt: undefined };
  } finally {
    clearInterval(timer);
    await chain;
  }
}

function claimRecord(
  greedy: boolean,
  existing: OutdatedListRecord | undefined,
  fetchId: string,
  now: number,
): OutdatedListRecord {
  const same = existing?.greedy === greedy ? existing : undefined;
  const record: OutdatedListRecord = {
    greedy,
    fetchId,
    heartbeatAt: now,
    failure: same?.failure,
  };
  if (same?.results && same.phase && same.startedAt !== undefined) {
    record.results = same.results;
    record.phase = same.phase;
    record.startedAt = same.startedAt;
  }
  return record;
}

async function clearFetch(
  mutate: (build: (current: OutdatedListRecord) => OutdatedListRecord | undefined) => Promise<void>,
): Promise<void> {
  await mutate((current) => {
    const next = { ...current };
    delete next.fetchId;
    delete next.heartbeatAt;
    return next;
  });
}

function isReadyFor(record: OutdatedListRecord, greedy: boolean): boolean {
  return record.greedy === greedy && record.phase === "ready" && record.results !== undefined;
}

async function relaunchUnlessThisIsTheMenu(): Promise<void> {
  // This process is the menu bar. Relaunching it would replace the command
  // that is still inside `brew update`. It paints the title itself.
  if (environment.entryPointName === "services-menu") return;
  await relaunchServicesMenu();
}

function storedFailure(error: Error): OutdatedListFailure {
  return { lock: isBrewLockError(error), message: getErrorMessage(error) };
}

function withFailure(
  kept: OutdatedListRecord | undefined,
  greedy: boolean,
  failure: OutdatedListFailure,
): OutdatedListRecord {
  if (kept?.results && kept.phase && kept.startedAt !== undefined) {
    return {
      greedy,
      results: kept.results,
      startedAt: kept.startedAt,
      phase: kept.phase,
      failure,
    };
  }
  return { greedy, failure };
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && err.name === "AbortError";
}

async function writeList(record: OutdatedListRecord): Promise<void> {
  await LocalStorage.setItem(OUTDATED_LIST_KEY, JSON.stringify(record));
}

function parseList(raw: string): OutdatedListRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Partial<OutdatedListRecord>;
    if (typeof record.greedy !== "boolean") return undefined;

    const failure = record.failure === undefined ? undefined : readFailure(record.failure);
    if (record.failure !== undefined && !failure) return undefined;

    const fetchId = record.fetchId;
    if (fetchId !== undefined && (typeof fetchId !== "string" || fetchId.length === 0)) return undefined;
    const heartbeatAt = record.heartbeatAt;
    if (heartbeatAt !== undefined && (typeof heartbeatAt !== "number" || !Number.isFinite(heartbeatAt))) {
      return undefined;
    }
    if (fetchId && heartbeatAt === undefined) return undefined;

    if (record.results !== undefined) {
      if (!isOutdatedResults(record.results)) return undefined;
      if (record.phase !== "outdated" && record.phase !== "ready") return undefined;
      if (typeof record.startedAt !== "number" || !Number.isFinite(record.startedAt)) return undefined;
      return {
        greedy: record.greedy,
        results: normalizeOutdatedResults(record.results),
        startedAt: record.startedAt,
        phase: record.phase,
        fetchId,
        heartbeatAt,
        failure,
      };
    }

    if (record.phase !== undefined || record.startedAt !== undefined) return undefined;
    if (!fetchId && !failure) return undefined;
    return { greedy: record.greedy, fetchId, heartbeatAt, failure };
  } catch (err) {
    brewLogger.warn("Could not read the outdated list", err);
    return undefined;
  }
}

function readFailure(value: unknown): OutdatedListFailure | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { lock, message } = value as Partial<OutdatedListFailure>;
  if (typeof lock !== "boolean" || typeof message !== "string") return undefined;
  return { lock, message };
}

function isOutdatedResults(value: unknown): value is OutdatedResults {
  if (!value || typeof value !== "object") return false;
  const { formulae, casks } = value as Partial<OutdatedResults>;
  return Array.isArray(formulae) && Array.isArray(casks);
}
