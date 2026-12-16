/**
 * Upgrade count for the services menu bar.
 *
 * The menu bar and Show Upgrades paint the shared list in `outdated-list.ts`.
 * This module still owns the title, the counts, and the pin overlay. The hour
 * snapshot below is no longer on that path; nothing in the commands writes it.
 *
 * This path never runs `brew update`. It calls `brewFetchOutdated` with
 * `skipUpdate`, which sets `HOMEBREW_NO_AUTO_UPDATE` so Homebrew does not
 * perform one on its own before the outdated read.
 *
 * The snapshot records whether it was fetched with Greedy Upgrades. Show
 * Upgrades uses that same preference, so a list cached under the other setting
 * is not the count the menu should show.
 *
 * Pins are read from Homebrew's pin directories each time the list is read,
 * not taken from the snapshot: a pin made from the CLI or another command
 * during the hour would otherwise leave the package counted as pending. The
 * pending count excludes pinned packages; the menu lists them under Pinned.
 */

import { Cache } from "@raycast/api";
import { BrewLockError, ensureError, getErrorMessage, isBrewLockError } from "./errors";
import type { UpgradeRunRecord } from "./upgrade-run";
import { brewFetchOutdated } from "./brew/fetch";
import { brewPinnedIdentifiersSync, isPinnedPackage, normalizeOutdatedResults } from "./brew/helpers";
import { brewLogger } from "./logger";
import { readRemoved, subtractRemoved } from "./outdated-removed";
import { formatCount } from "./text";
import type { OutdatedResults } from "./types";

/** Reuse a fetched list until it is this old. A forced refresh ignores it. */
const MAX_AGE_MS = 1 * 60 * 60 * 1000;

export const MENU_BAR_UPGRADES_CACHE_NAMESPACE = "services-menu";
export const MENU_BAR_UPGRADES_CACHE_KEY = "upgrades";

const cache = new Cache({ namespace: MENU_BAR_UPGRADES_CACHE_NAMESPACE });

interface StoredFailure {
  lock: boolean;
  message: string;
}

interface Snapshot {
  /** When the last check ran, whether it succeeded or not. */
  attemptedAt: number;
  /**
   * When the fetch that produced `results` started. A failed check keeps the
   * previous value: `attemptedAt` is rewritten on failure, so it is not the
   * fetch time a removal is compared against.
   */
  resultsStartedAt?: number;
  greedy: boolean;
  /** Absent when a check has never succeeded. Never an empty stand-in for a failure. */
  results?: OutdatedResults;
  failure?: StoredFailure;
}

export type MenuBarUpgradesLoad =
  | { status: "disabled" }
  | { status: "cached" | "fetched"; results: OutdatedResults; fetchedAt: number; startedAt?: number }
  | { status: "failed"; error: Error; results?: OutdatedResults; fetchedAt?: number; startedAt?: number };

export interface LoadMenuBarUpgradesOptions {
  /** Command preference. When false, nothing here runs `brew`. */
  enabled: boolean;
  /** Extension preference `greedyUpgrades`, the same one Show Upgrades reads. */
  greedy: boolean;
  /** "Refresh upgrades" — fetch even when the cached list is still fresh. */
  force?: boolean;
  /** Clock for tests. Defaults to `Date.now()`. */
  now?: number;
}

const inflight = new Map<string, Promise<MenuBarUpgradesLoad>>();

/**
 * The running-service count stays a plain number. The upgrade count is the one
 * with the arrow, and only when it is above zero: `2 ↑3`. At zero upgrades
 * the title is just the service count, and at zero services it stays empty —
 * unless upgrades are waiting, in which case the service count is shown as 0
 * so the arrow is never the only number.
 *
 * A live run changes the title for the same counts, so the closed bar shows
 * the upgrade in progress. The mark is not a contract.
 */
export function menuBarTitle(
  runningServices: number,
  upgradeCount: number | undefined,
  liveRun?: UpgradeRunRecord,
): string | undefined {
  const idle =
    upgradeCount !== undefined && upgradeCount > 0
      ? `${runningServices} \u2191${upgradeCount}`
      : runningServices > 0
        ? `${runningServices}`
        : undefined;
  if (!liveRun) return idle;
  return idle === undefined ? "\u21bb" : `${idle} \u21bb`;
}

/** "Homebrew Services" until there is an upgrade count to name. */
export function menuBarTooltip(runningServices: number, upgradeCount: number | undefined): string {
  if (upgradeCount === undefined || upgradeCount <= 0) {
    return "Homebrew Services";
  }
  return `${formatCount(runningServices, "service")} running \u00b7 ${formatCount(upgradeCount, "upgrade")}`;
}

/**
 * Upgrades section title. Always `Upgrades`: All Upgrades · N already shows
 * the total, and Formulae · N / Casks · M show each kind's unpinned count.
 * At zero the section is the same title and its only row is "Up to date".
 */
export function menuBarUpgradesSectionTitle(): string {
  return "Upgrades";
}

/**
 * Services status line. Running and error counts join with a middle dot
 * (`1 running · 2 errors`). With neither, the line is `Services`.
 */
export function menuBarServicesSectionTitle(runningServices: number, erroredServices: number): string {
  const statusSegments: string[] = [];

  if (runningServices > 0) {
    statusSegments.push(`${runningServices} running`);
  }
  if (erroredServices > 0) {
    statusSegments.push(formatCount(erroredServices, "error"));
  }
  return statusSegments.length > 0 ? statusSegments.join(" \u00b7 ") : "Services";
}

/** Packages an upgrade would act on. Pinned ones are counted by `menuBarPinnedCount`. */
export function menuBarUpgradeCount(results: OutdatedResults): number {
  return (
    results.formulae.filter((formula) => !formula.pinned).length + results.casks.filter((cask) => !cask.pinned).length
  );
}

export function menuBarPinnedCount(results: OutdatedResults): number {
  return (
    results.formulae.filter((formula) => formula.pinned).length + results.casks.filter((cask) => cask.pinned).length
  );
}

export function menuBarPinnedTitle(pinnedCount: number): string {
  return `Pinned \u00b7 ${pinnedCount}`;
}

/** Same shape as the Pinned submenu: the name, a middle dot, the count. */
export function menuBarAllUpgradesTitle(upgradeCount: number): string {
  return `All Upgrades \u00b7 ${upgradeCount}`;
}

/**
 * Kind submenus in the pending list. The count is unpinned packages of that
 * kind only. A zero count is not shown: the menu omits the submenu.
 */
export function menuBarFormulaeTitle(count: number): string {
  return `Formulae \u00b7 ${count}`;
}

export function menuBarCasksTitle(count: number): string {
  return `Casks \u00b7 ${count}`;
}

/** Copies of the rows with `pinned` taken from Homebrew's pin directories. */
export function applyPins(
  results: OutdatedResults,
  pins: { formulae: Set<string>; casks: Set<string> },
): OutdatedResults {
  return {
    ...results,
    formulae: results.formulae.map((formula) => withPinned(formula, isPinnedPackage(pins, formula.name, false))),
    casks: results.casks.map((cask) => withPinned(cask, isPinnedPackage(pins, cask.name, true))),
  };
}

function withPinned<T extends { pinned: boolean }>(item: T, pinned: boolean): T {
  return item.pinned === pinned ? item : { ...item, pinned };
}

/**
 * The list with today's pins. An unreadable pin directory keeps the flags brew
 * reported: this is display only, and the upgrade paths read pins themselves
 * and fail closed.
 */
export function withCurrentPins(results: OutdatedResults): OutdatedResults {
  try {
    return applyPins(results, brewPinnedIdentifiersSync());
  } catch (err) {
    brewLogger.warn("Menu bar could not read pins", { message: getErrorMessage(ensureError(err)) });
    return results;
  }
}

/** Drop the menu snapshot so the next check runs `brew outdated` instead of reusing it. */
export function invalidateMenuBarUpgrades(): void {
  cache.remove(MENU_BAR_UPGRADES_CACHE_KEY);
}

/**
 * What the menu can paint before the async fetch. A list fetched under a
 * different Greedy Upgrades setting is withheld — it is a different count.
 */
export function peekMenuBarUpgrades(
  greedy: boolean,
  now = Date.now(),
): { results?: OutdatedResults; fresh: boolean; error?: Error; startedAt?: number } {
  const snapshot = readSnapshot();
  if (!snapshot || snapshot.greedy !== greedy) {
    return { fresh: false };
  }
  return {
    results: snapshot.results && withCurrentPins(snapshot.results),
    fresh: isFresh(snapshot, now),
    startedAt: snapshot.resultsStartedAt,
    error: snapshot.failure ? failureError(snapshot.failure) : undefined,
  };
}

/**
 * The upgrade check already running for this Greedy Upgrades setting, if this
 * process started one. Callers join that promise. This never starts
 * `brew outdated`: a different process cannot see the map, and a miss here
 * means there is nothing to wait for.
 */
export function pendingMenuBarUpgrades(greedy: boolean): Promise<MenuBarUpgradesLoad> | undefined {
  return inflight.get(inflightKey(greedy));
}

export function loadMenuBarUpgrades(options: LoadMenuBarUpgradesOptions): Promise<MenuBarUpgradesLoad> {
  if (!options.enabled) {
    return Promise.resolve({ status: "disabled" });
  }
  // One brew outdated per Greedy Upgrades setting. A menu-bar launch, a
  // strict-mode remount, and Refresh share it. A second process is what the
  // cache writer must not start. A cache hit does not take the slot, so
  // Refresh can still fetch when nothing is running.
  const key = inflightKey(options.greedy);
  const existing = inflight.get(key);
  if (existing) {
    return existing;
  }

  const now = options.now ?? Date.now();
  const snapshot = readSnapshot();
  const matching = snapshot?.greedy === options.greedy ? snapshot : undefined;
  if (!options.force && matching && isFresh(matching, now)) {
    const remembered = rememberedLoad(matching);
    if (remembered) {
      return applyLocalState(remembered);
    }
  }

  const run = fetchMenuBarUpgrades(options, now, matching)
    .then(applyLocalState)
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, run);
  return run;
}

function inflightKey(greedy: boolean): string {
  return greedy ? "greedy" : "plain";
}

function rememberedLoad(matching: Snapshot): MenuBarUpgradesLoad | undefined {
  if (matching.failure) {
    return {
      status: "failed",
      error: failureError(matching.failure),
      results: matching.results,
      fetchedAt: matching.attemptedAt,
      startedAt: matching.resultsStartedAt,
    };
  }
  if (matching.results) {
    return {
      status: "cached",
      results: matching.results,
      fetchedAt: matching.attemptedAt,
      startedAt: matching.resultsStartedAt,
    };
  }
  return undefined;
}

async function fetchMenuBarUpgrades(
  options: LoadMenuBarUpgradesOptions,
  now: number,
  matching: Snapshot | undefined,
): Promise<MenuBarUpgradesLoad> {
  const startedAt = now;
  try {
    const results = await brewFetchOutdated(options.greedy, undefined, true);
    const fetched: Snapshot = { attemptedAt: now, resultsStartedAt: startedAt, greedy: options.greedy, results };
    cache.set(MENU_BAR_UPGRADES_CACHE_KEY, JSON.stringify(fetched));
    return { status: "fetched", results, fetchedAt: now, startedAt };
  } catch (err) {
    const error = ensureError(err);
    brewLogger.warn("Menu bar upgrade check failed", { message: error.message });
    // Remember the attempt, and keep the last matching list. An empty results
    // write would claim the machine is up to date. The attempt time stops the
    // one-minute relaunch from running brew again until the check is old.
    // The previous fetch start stays: this attempt did not produce a list.
    const failure: StoredFailure = { lock: isBrewLockError(error), message: getErrorMessage(error) };
    const remembered: Snapshot = {
      attemptedAt: now,
      resultsStartedAt: matching?.resultsStartedAt,
      greedy: options.greedy,
      results: matching?.results,
      failure,
    };
    cache.set(MENU_BAR_UPGRADES_CACHE_KEY, JSON.stringify(remembered));
    return {
      status: "failed",
      error,
      results: matching?.results,
      fetchedAt: matching?.attemptedAt,
      startedAt: matching?.resultsStartedAt,
    };
  }
}

/**
 * Hide packages that finished after this list was fetched, and mark today's
 * pins. The stored list stays intact.
 */
async function applyLocalState(load: MenuBarUpgradesLoad): Promise<MenuBarUpgradesLoad> {
  if (load.status === "disabled" || !load.results) return load;
  const results =
    load.startedAt === undefined ? load.results : subtractRemoved(load.results, await readRemoved(), load.startedAt);
  return { ...load, results: withCurrentPins(results) };
}

function failureError(failure: StoredFailure): Error {
  return failure.lock ? new BrewLockError(failure.message) : new Error(failure.message);
}

function readFailure(value: unknown): StoredFailure | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const { lock, message } = value as Partial<StoredFailure>;
  if (typeof lock !== "boolean" || typeof message !== "string") {
    return undefined;
  }
  return { lock, message };
}

function isFresh(snapshot: Snapshot, now: number): boolean {
  const age = now - snapshot.attemptedAt;
  return age >= 0 && age < MAX_AGE_MS;
}

function readSnapshot(): Snapshot | undefined {
  const raw = cache.get(MENU_BAR_UPGRADES_CACHE_KEY);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Snapshot>;
    if (!parsed || typeof parsed.attemptedAt !== "number" || !Number.isFinite(parsed.attemptedAt)) {
      return undefined;
    }
    if (typeof parsed.greedy !== "boolean") {
      return undefined;
    }
    const results =
      parsed.results === undefined ? undefined : isOutdatedResults(parsed.results) ? parsed.results : null;
    if (results === null) {
      return undefined;
    }
    if (
      parsed.resultsStartedAt !== undefined &&
      (typeof parsed.resultsStartedAt !== "number" || !Number.isFinite(parsed.resultsStartedAt))
    ) {
      return undefined;
    }
    const failure = parsed.failure === undefined ? undefined : readFailure(parsed.failure);
    if (parsed.failure !== undefined && !failure) {
      return undefined;
    }
    if (!results && !failure) {
      return undefined;
    }
    return {
      attemptedAt: parsed.attemptedAt,
      resultsStartedAt: parsed.resultsStartedAt,
      greedy: parsed.greedy,
      results: results ? normalizeOutdatedResults(results) : undefined,
      failure,
    };
  } catch {
    return undefined;
  }
}

function isOutdatedResults(value: unknown): value is OutdatedResults {
  if (!value || typeof value !== "object") {
    return false;
  }
  const { formulae, casks } = value as Partial<OutdatedResults>;
  return Array.isArray(formulae) && Array.isArray(casks);
}
