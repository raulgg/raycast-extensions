/**
 * Menu-bar upgrade list.
 *
 * Paints the shared outdated record. A one-minute launch re-reads that
 * record, the pin directories, and removals. Brew runs only when the record
 * is missing, its Greedy Upgrades flag does not match, or Refresh is used.
 * A live run holds Homebrew's lock, so a tick during a run does not fetch.
 *
 * No toast and no HUD: a background launch throws on toast.
 */

import { useCallback, useEffect, useState } from "react";
import { withCurrentPins } from "../utils/menu-bar-upgrades";
import {
  failureToError,
  outdatedFetchInFlight,
  outdatedFromRun,
  outdatedListForGreedy,
  readOutdatedList,
  refreshOutdatedList,
  type OutdatedListRecord,
} from "../utils/outdated-list";
import { readRemoved, subscribeRemoved, subtractRemoved } from "../utils/outdated-removed";
import { clearFinishedRun, readLiveRun, readUpgradeRun, type UpgradeRunRecord } from "../utils/upgrade-run";
import { wait } from "../utils/async";
import type { OutdatedResults } from "../utils/types";

interface MenuBarUpgradesState {
  isLoading: boolean;
  data?: OutdatedResults;
  error?: Error;
  /** Fetch start of `data`, so a later removal can be compared without refetching. */
  startedAt?: number;
  liveRun?: UpgradeRunRecord;
}

export function useMenuBarUpgrades(enabled: boolean, greedy: boolean) {
  const [state, setState] = useState<MenuBarUpgradesState>(() =>
    enabled ? { isLoading: true } : { isLoading: false },
  );

  useEffect(() => {
    if (!enabled) {
      setState({ isLoading: false });
      return;
    }
    let cancelled = false;
    void (async () => {
      const live = await readLiveRun();
      if (cancelled) return;
      if (!live) {
        const stored = await readUpgradeRun();
        if (stored && stored.phase !== "queued" && stored.phase !== "running") await clearFinishedRun();
      }
      if (cancelled) return;

      let record = await readOutdatedList();
      if (cancelled) return;
      // A live run holds the lock. Paint what is already published.
      if (!live && !paintable(record, greedy)) {
        if (record && outdatedFetchInFlight(record)) {
          record = await waitForSharedFetch(greedy, () => cancelled);
        }
        if (cancelled) return;
        if (!paintable(record, greedy)) {
          record = await refreshOutdatedList({ greedy });
          if (record && outdatedFetchInFlight(record)) {
            record = (await waitForSharedFetch(greedy, () => cancelled)) ?? record;
          }
        }
      }
      if (cancelled) return;
      const removed = await readRemoved();
      if (cancelled) return;
      setState(toState(record, greedy, removed, live));
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, greedy]);

  // A removal written in this process (the click is still this command, until
  // the worker owns brew) drops that package without another `brew outdated`.
  useEffect(() => {
    return subscribeRemoved(() => {
      void readRemoved().then((removed) => {
        setState((current) => {
          if (!current.data || current.startedAt === undefined) return current;
          return { ...current, data: subtractRemoved(current.data, removed, current.startedAt) };
        });
      });
    });
  }, []);

  const refresh = useCallback(() => {
    setState((current) => ({ ...current, isLoading: true }));
    return refreshOutdatedList({ greedy }).then(async (record) => {
      let settled = record;
      if (outdatedFetchInFlight(settled)) {
        settled = (await waitForSharedFetch(greedy, () => false)) ?? settled;
      }
      const removed = await readRemoved();
      const live = await readLiveRun();
      setState(toState(settled, greedy, removed, live));
    });
  }, [greedy]);

  // After a pin or unpin from the menu: the pin directories changed, the
  // outdated list did not, so re-read pins instead of running `brew outdated`.
  const rereadPins = useCallback(() => {
    setState((current) => (current.data ? { ...current, data: withCurrentPins(current.data) } : current));
  }, []);

  return { ...state, refresh, rereadPins };
}

function paintable(record: OutdatedListRecord | undefined, greedy: boolean): boolean {
  const match = outdatedListForGreedy(record, greedy);
  return Boolean(match?.results && match.phase && match.startedAt !== undefined);
}

/**
 * Another process owns the sequence. Wait until this greedy value has rows,
 * or until the heartbeat is gone, and do not start brew.
 */
async function waitForSharedFetch(greedy: boolean, cancelled: () => boolean): Promise<OutdatedListRecord | undefined> {
  let record = await readOutdatedList();
  while (!cancelled() && record && outdatedFetchInFlight(record)) {
    if (paintable(record, greedy)) return record;
    await wait(400);
    record = await readOutdatedList();
  }
  return record;
}

function toState(
  record: OutdatedListRecord | undefined,
  greedy: boolean,
  removed: Map<string, number>,
  live: UpgradeRunRecord | undefined,
): MenuBarUpgradesState {
  const match = outdatedListForGreedy(record, greedy);
  const error = match?.failure ? failureToError(match.failure) : undefined;
  if (match?.results && match.startedAt !== undefined) {
    const pinned = withCurrentPins(match.results);
    return {
      isLoading: false,
      data: subtractRemoved(pinned, removed, match.startedAt),
      error,
      startedAt: match.startedAt,
      liveRun: live,
    };
  }
  if (live) {
    const pinned = withCurrentPins(outdatedFromRun(live));
    return {
      isLoading: false,
      data: subtractRemoved(pinned, removed, live.queuedAt),
      startedAt: live.queuedAt,
      liveRun: live,
    };
  }
  return { isLoading: false, error, liveRun: live };
}
