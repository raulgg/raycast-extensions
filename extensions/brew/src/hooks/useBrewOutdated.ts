/**
 * Shared outdated list for Show Upgrades, Upgrade All, and Show Vulnerabilities.
 *
 * Show Upgrades (`backgroundRefresh` on) runs the full sequence when the
 * visit has not yet seen a live upgrade: skip-update, `brew update`,
 * skip-update. The other callers paint the shared record. They may publish
 * a skip-update snapshot into an empty record, and they do not replace a
 * `ready` record.
 *
 * The one-second poll reads the list and the run, so an already-open window
 * paints a list or a run the menu published. State updates only when that
 * signature changes.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { showToast, Toast } from "@raycast/api";
import { isBrewLockError, getErrorMessage, outdatedFetchFailureCopy } from "../utils/errors";
import { brewLogger } from "../utils/logger";
import { preferences } from "../utils/preferences";
import { copyLogsAction } from "../utils/toast";
import { withCurrentPins } from "../utils/menu-bar-upgrades";
import {
  failureToError,
  loadOutdatedSnapshot,
  outdatedFetchInFlight,
  outdatedListForGreedy,
  readOutdatedList,
  refreshOutdatedList,
  type OutdatedListRecord,
} from "../utils/outdated-list";
import { readRemoved, subscribeRemoved, subtractRemoved } from "../utils/outdated-removed";
import { clearFinishedRun, readLiveRuns, readUpgradeRuns, type UpgradeRunRecord } from "../utils/upgrade-run";
import { wait } from "../utils/async";

interface Snapshot {
  ready: boolean;
  liveRuns: UpgradeRunRecord[];
  list?: OutdatedListRecord;
  removed?: Map<string, number>;
  signature: string;
}

export function useBrewOutdated(options?: { backgroundRefresh?: boolean }) {
  const backgroundRefresh = options?.backgroundRefresh ?? true;
  const greedy = preferences.greedyUpgrades;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const epoch = useRef(0);
  const refreshGen = useRef(0);
  const [snapshot, setSnapshot] = useState<Snapshot>({ ready: false, liveRuns: [], signature: "" });
  // "pending" until the first read. "on" fetches. "off" after a live run, so
  // the run ending does not start another `brew outdated`.
  const [fetchMode, setFetchMode] = useState<"pending" | "on" | "off">("pending");

  const applyList = useCallback((list: OutdatedListRecord | undefined) => {
    epoch.current += 1;
    setSnapshot((current) => ({
      ...current,
      ready: true,
      list,
      signature: signatureFor(current.liveRuns, current.removed, list),
    }));
  }, []);

  useEffect(() => {
    if (!snapshot.ready) return;
    setFetchMode((mode) => {
      if (snapshot.liveRuns.length > 0) return "off";
      if (mode === "pending") return "on";
      return mode;
    });
  }, [snapshot.ready, snapshot.liveRuns]);

  // One poll for the run record, the shared list, and the removal keys.
  // setState only when the text changed, so a quiet second does not re-render.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      const seen = epoch.current;
      const [runs, liveRuns, removedNow, list] = await Promise.all([
        readUpgradeRuns(),
        readLiveRuns(),
        readRemoved(),
        readOutdatedList(),
      ]);
      if (cancelled) return;
      if (runs.some((run) => run.phase !== "queued" && run.phase !== "running")) await clearFinishedRun();
      if (cancelled) return;
      const listChangedElsewhere = epoch.current !== seen;
      setSnapshot((current) => {
        const nextList = listChangedElsewhere ? current.list : list;
        const signature = signatureFor(liveRuns, removedNow, nextList);
        if (current.ready && current.signature === signature) return current;
        return { ready: true, liveRuns, list: nextList, removed: removedNow, signature };
      });
    };
    void tick();
    const timer = setInterval(() => void tick(), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    return subscribeRemoved(() => {
      void readRemoved().then((removedNow) => {
        setSnapshot((current) => {
          if (current.removed && removedSignature(current.removed) === removedSignature(removedNow)) return current;
          return {
            ...current,
            removed: removedNow,
            signature: signatureFor(current.liveRuns, removedNow, current.list),
          };
        });
      });
    });
  }, []);

  const runSequence = useCallback(
    async (signal: AbortSignal, full: boolean) => {
      const generation = ++refreshGen.current;
      if (!full) {
        let next = await loadOutdatedSnapshot({ greedy, signal });
        if (signal.aborted) return;
        if (next && outdatedFetchInFlight(next)) {
          const settled = await waitForSharedFetch(greedy, signal);
          if (signal.aborted) return;
          if (settled) next = settled;
        }
        // A finished list for the other Greedy Upgrades value is withheld.
        // Publish a skip-update snapshot for this value once that sequence
        // is done. A ready list for this value was already returned as-is.
        if (next && next.greedy !== greedy && !outdatedFetchInFlight(next) && !signal.aborted) {
          next = await loadOutdatedSnapshot({ greedy, signal });
        }
        if (signal.aborted || !next) return;
        applyList(next);
        if (next.failure && next.results) await toastFailure(next, () => void runSequence(signal, full));
        return;
      }

      if (refreshGen.current === generation) setIsRefreshing(true);
      try {
        let next = await refreshOutdatedList({
          greedy,
          signal,
          onPublish: (record) => {
            if (!signal.aborted) applyList(record);
          },
        });
        if (next.fetchId && outdatedFetchInFlight(next) && !signal.aborted) {
          const settled = await waitForSharedFetch(greedy, signal);
          if (settled) next = settled;
        }
        if (!signal.aborted) applyList(next);
        if (!signal.aborted && next.failure && next.results) {
          await toastFailure(next, () => void runSequence(signal, true));
        }
      } finally {
        if (full && refreshGen.current === generation) setIsRefreshing(false);
      }
    },
    [applyList, greedy],
  );

  useEffect(() => {
    if (fetchMode !== "on") return;
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const run = runSequence(controller.signal, backgroundRefresh);
    refreshPromiseRef.current = run;
    return () => {
      controller.abort();
    };
  }, [fetchMode, backgroundRefresh, runSequence]);

  const cancelRefresh = useCallback(async () => {
    refreshAbortRef.current?.abort();
    await refreshPromiseRef.current;
  }, []);

  // A run that starts while `brew update` is in flight has to take the lock.
  useEffect(() => {
    if (snapshot.liveRuns.length > 0) void cancelRefresh();
  }, [snapshot.liveRuns, cancelRefresh]);

  const revalidate = useCallback(() => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const run = runSequence(controller.signal, backgroundRefresh);
    refreshPromiseRef.current = run;
    return run;
  }, [backgroundRefresh, runSequence]);

  const removedReady = snapshot.removed !== undefined;
  const match = outdatedListForGreedy(snapshot.list, greedy);
  const error = match?.failure ? failureToError(match.failure) : undefined;
  const data =
    removedReady && match?.results && match.startedAt !== undefined
      ? subtractRemoved(withCurrentPins(match.results), snapshot.removed ?? new Map(), match.startedAt)
      : undefined;
  const hasAnswer = data !== undefined || error !== undefined;
  const isLoading = !removedReady || !snapshot.ready || (!hasAnswer && fetchMode !== "off");

  return {
    isLoading,
    isRefreshing,
    data: removedReady ? data : undefined,
    error,
    revalidate,
    cancelRefresh,
    liveRuns: snapshot.liveRuns,
  };
}

async function toastFailure(record: OutdatedListRecord, retry: () => void): Promise<void> {
  const results = record.results;
  if (!results || (results.formulae.length === 0 && results.casks.length === 0) || !record.failure) return;
  const error = failureToError(record.failure);
  brewLogger.error("Failed to fetch outdated packages", {
    errorType: error.name,
    message: error.message,
    isLockError: isBrewLockError(error),
  });
  const copy = outdatedFetchFailureCopy(error);
  await showToast({
    style: Toast.Style.Failure,
    title: copy.title,
    message: copy.message,
    primaryAction: {
      title: "Retry",
      onAction: (toast) => {
        toast.hide();
        retry();
      },
    },
    secondaryAction: copyLogsAction(getErrorMessage(error), { hideToast: true }),
  });
}

async function waitForSharedFetch(greedy: boolean, signal: AbortSignal): Promise<OutdatedListRecord | undefined> {
  let record = await readOutdatedList();
  while (!signal.aborted && record && outdatedFetchInFlight(record)) {
    if (record.greedy === greedy && record.phase === "ready" && record.results) return record;
    await wait(400);
    record = await readOutdatedList();
  }
  return record;
}

function signatureFor(
  liveRuns: readonly UpgradeRunRecord[],
  removed: Map<string, number> | undefined,
  list: OutdatedListRecord | undefined,
): string {
  const live = [...liveRuns].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return `${JSON.stringify(live)}\n${removed ? removedSignature(removed) : ""}\n${list ? JSON.stringify(list) : ""}`;
}

function removedSignature(removed: Map<string, number>): string {
  return [...removed.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, at]) => `${key}=${at}`)
    .join("|");
}
