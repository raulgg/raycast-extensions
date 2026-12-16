/**
 * Show Upgrades: review the outdated packages, choose which to include, and
 * run the upgrade.
 *
 * The list opens with everything not pinned selected — exactly what a plain
 * `brew upgrade` would do — so running immediately is equivalent to Upgrade
 * All. A pin is a lock, matching brew's own behavior: a pinned package cannot
 * be selected, and upgrading one means unpinning it first, which selects it.
 * Formulae and casks behave identically here.
 * Upgrades are reported via the toast/HUD, with the icon of each item
 * reflecting its selection and upgrade status.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Action,
  ActionPanel,
  Icon,
  Keyboard,
  launchCommand,
  LaunchProps,
  LaunchType,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import {
  brewName,
  ensureError,
  showBrewFailureToast,
  upgradeKey,
  type OutdatedCask,
  type OutdatedFormula,
  type OutdatedResults,
  type PinKind,
  type UpgradePackage,
  type UpgradePackageStatus,
} from "./utils";
import {
  applyPinChange,
  applyPinOverrides,
  confirmedPinOverrides,
  mergeSelectionState,
  selectedPackages,
  selectionKey,
  setAllSelection,
  shownPackages,
  toggleSelection,
  type SelectablePackage,
  type SelectionState,
} from "./utils/upgrade-selection";
import { useBrewOutdated } from "./hooks/useBrewOutdated";
import { useBrewUpgrade } from "./hooks/useBrewUpgrade";
import { InstallableFilterDropdown, InstallableFilterType } from "./components/filter";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { OutdatedActionSections, OutdatedUpgradeAction, UpgradingActionPanel } from "./components/actionPanels";
import { pin, unpin } from "./components/actions";
import { readLiveRuns, requestCancel, runUpgradingPackage } from "./utils/upgrade-run";
import { outdatedFromRuns } from "./utils/outdated-list";
import { menuBarUpgradeCount, withCurrentPins } from "./utils/menu-bar-upgrades";
import { runTrackedOutdatedUpgrade } from "./utils/tracked-upgrade";
import { OutdatedList, statusIcon } from "./components/outdatedList";
import { UpgradePreview } from "./components/installPreview";
import { ensureTrusted } from "./components/trust";
import { STATUS_COLOR } from "./components/palette";

// Blue, not green: green CheckCircle is the engine's "upgraded" outcome icon,
// and a selection that shares it makes the post-run list (kept open unless
// the closeAfterAction preference is set) unreadable — "chosen for the next
// run" and "done in the last run" must not look identical.
// Included and excluded are two states of one control, so they share a tint and
// differ only in glyph — two different greys read as two unrelated things.
// Blue means "in progress" in the icon vocabulary (see palette.ts), so the
// neutral primary tint is what is left for a selection.
const SELECTION_TINT = STATUS_COLOR.attention;
const INCLUDED_ICON = { source: Icon.CheckCircle, tintColor: SELECTION_TINT };
const EXCLUDED_ICON = { source: Icon.CircleDisabled, tintColor: STATUS_COLOR.muted };
// A pinned row is excluded too — the pin accessory is what says why.
const PINNED_ICON = EXCLUDED_ICON;

function ShowUpgradesContent() {
  const [filter, setFilter] = useState(InstallableFilterType.all);
  const [searchText, setSearchText] = useState("");
  const { isLoading, isRefreshing, data, error, revalidate, cancelRefresh, liveRuns } = useBrewOutdated();
  const upgrade = useBrewUpgrade();

  // The user's last full selection map; the review selection shown is this
  // merged with the freshest package list (new packages get the default,
  // vanished ones are dropped, pinned ones are forced out).
  const [selection, setSelection] = useState<SelectionState>(new Map());
  // Locally made pin changes that must win over a stale in-flight fetch
  // until brew's own data catches up.
  const [pinOverrides, setPinOverrides] = useState<ReadonlyMap<string, boolean>>(new Map());

  // The list on screen is the cached fetch, minus packages that finished
  // after that fetch started. A run does not replace it: re-fetching would
  // drop packages the run did not upgrade and add ones its `brew update`
  // discovered. The run's own snapshot is only the fallback when the cache
  // is empty.
  const reviewSource = data ?? (liveRuns.length > 0 ? withCurrentPins(outdatedFromRuns(liveRuns)) : upgrade.outdated);
  const listSource = applyPinOverridesToResults(reviewSource, pinOverrides);

  useEffect(() => {
    for (const run of liveRuns) {
      for (const pkg of run.packages) {
        if (!pkg.status) continue;
        upgrade.setPackageState({ name: pkg.name, isCask: pkg.isCask }, { status: pkg.status });
      }
    }
  }, [liveRuns, upgrade]);

  const reviewPackages = useMemo<SelectablePackage[]>(() => {
    const fetched: SelectablePackage[] = [
      ...(reviewSource?.formulae ?? []).map((f) => ({
        kind: "formula" as const,
        name: f.name,
        pinned: f.pinned,
      })),
      ...(reviewSource?.casks ?? []).map((c) => ({
        kind: "cask" as const,
        name: c.name,
        pinned: c.pinned,
      })),
    ];
    return applyPinOverrides(fetched, pinOverrides);
  }, [reviewSource, pinOverrides]);

  // Retire overrides once a fetch agrees with them (or their package left)
  useEffect(() => {
    if (!data) return;
    setPinOverrides((previous) => {
      if (previous.size === 0) return previous;
      // Both kinds, or confirmedPinOverrides reads every cask as "no longer
      // outdated" and retires its override on the next fetch — handing authority
      // back to a possibly stale `pinned` and undoing the race protection the
      // overrides exist to provide.
      const fetched = [
        ...data.formulae.map((f) => ({ kind: "formula" as const, name: f.name, pinned: f.pinned })),
        ...data.casks.map((c) => ({ kind: "cask" as const, name: c.name, pinned: c.pinned })),
      ];
      const retired = confirmedPinOverrides(fetched, previous);
      if (retired.length === 0) return previous;
      const next = new Map(previous);
      for (const key of retired) next.delete(key);
      return next;
    });
  }, [data]);

  const reviewSelection = useMemo(() => mergeSelectionState(selection, reviewPackages), [selection, reviewPackages]);

  const lockedKeys = useMemo(
    () => new Set(reviewPackages.filter((p) => p.pinned === true).map((p) => selectionKey(p.kind, p.name))),
    [reviewPackages],
  );
  const upgradableCount = listSource ? menuBarUpgradeCount(listSource) : 0;
  // The run, Select All and Deselect All cover the rows the list shows: a
  // package the kind filter or the search hides stays as it is, so Upgrade All
  // never upgrades a package the user filtered away.
  const shown = useMemo(
    () =>
      shownPackages(
        reviewPackages,
        filter === InstallableFilterType.all ? undefined : filter === InstallableFilterType.casks ? "cask" : "formula",
        searchText,
      ),
    [reviewPackages, filter, searchText],
  );
  const runPackages = useMemo(() => selectedPackages(shown, reviewSelection), [shown, reviewSelection]);
  const shownUpgradableCount = shown.filter((p) => p.pinned !== true).length;
  const allSelected = runPackages.length === shownUpgradableCount && shownUpgradableCount > 0;
  const runTitle = runPackages.length === upgradableCount ? "Upgrade All" : `Upgrade ${runPackages.length} Selected`;
  // The packages of the run under way, kept from its start: the filter may
  // change mid-run, and a row outside the run must not read "Pending".
  const [runKeys, setRunKeys] = useState<ReadonlySet<string>>(new Set());
  const startingRef = useRef(false);

  const refreshList = useCallback(() => {
    upgrade.reset();
    return revalidate();
  }, [upgrade, revalidate]);

  // An upgrade result does not refetch. The removal record is what drops the
  // packages that finished; resetting here only clears the row status.
  const finishUpgradeAction = useCallback(() => {
    upgrade.reset();
  }, [upgrade]);

  const startUpgrade = useCallback(async () => {
    // This window's own batch has one controller. A package that is not in
    // it can still be upgraded from its row, and a run started elsewhere
    // does not close that row's actions.
    if (upgrade.isUpgrading) return;
    // A package the last run already upgraded stays visible with its status,
    // but launching another run for it would only no-op after a pointless
    // brew update — the engine's own reconciliation would drop it anyway.
    const packages: UpgradePackage[] = runPackages
      .map((p) => ({ name: p.name, isCask: p.kind === "cask" }))
      .filter((pkg) => upgrade.states.get(upgradeKey(pkg))?.status !== "upgraded");
    if (packages.length === 0) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Nothing Selected",
        message: "Select at least one package to upgrade",
      });
      return;
    }
    // `isUpgrading` stays false while the refresh below is cancelled, so a
    // second start in that window (say, after switching the filter) would
    // replace this run's keys though the hook rejects its run. Held until the
    // run ends, this makes the first start the only one.
    if (startingRef.current) return;
    startingRef.current = true;
    try {
      // The run issues its own `brew update`, and Homebrew refuses concurrent
      // updates — abort the hook's background refresh and wait for its process
      // to release the update lock before the run starts.
      await cancelRefresh();
      if (upgrade.states.size > 0) upgrade.reset();
      setRunKeys(new Set(packages.map((pkg) => selectionKey(pkg.isCask ? "cask" : "formula", pkg.name))));
      await upgrade.upgradeAll(packages);
    } finally {
      startingRef.current = false;
    }
  }, [upgrade, cancelRefresh, runPackages]);

  const toggle = useCallback((key: string) => setSelection(toggleSelection(reviewSelection, key)), [reviewSelection]);

  const toggleAll = useCallback(
    () =>
      setSelection(
        setAllSelection(
          reviewSelection,
          !allSelected,
          lockedKeys,
          new Set(shown.map((p) => selectionKey(p.kind, p.name))),
        ),
      ),
    [reviewSelection, allSelected, lockedKeys, shown],
  );

  const handlePinChange = useCallback(
    async (item: OutdatedCask | OutdatedFormula, kind: PinKind, pinned: boolean) => {
      const ok = pinned ? await pin(item, kind) : await unpin(item, kind);
      if (!ok) return;
      const key = selectionKey(kind, item.name);
      setPinOverrides((previous) => new Map(previous).set(key, pinned));
      setSelection(applyPinChange(reviewSelection, key, pinned));
      revalidate();
    },
    [reviewSelection, revalidate],
  );

  const icon = useCallback(
    (item: OutdatedCask | OutdatedFormula, isCask: boolean) => {
      const state = upgrade.states.get(upgradeKey({ name: item.name, isCask }));
      const active = runUpgradingPackage(liveRuns, item.name, isCask);
      // Same half-circle Show Upgrades already uses for a row that is upgrading.
      if (active || state?.status === "upgrading") return statusIcon({ status: "upgrading" });
      if (state) return statusIcon(state);
      const key = selectionKey(isCask ? "cask" : "formula", item.name);
      const pinned = pinOverrides.get(key) ?? item.pinned;
      if (pinned) return { value: PINNED_ICON, tooltip: "Pinned — unpin to include" };
      if (upgrade.isUpgrading && runKeys.has(key)) return statusIcon({ status: "upgrading" });
      if (upgrade.isUpgrading ? !runKeys.has(key) : reviewSelection.get(key) !== true) {
        return {
          value: EXCLUDED_ICON,
          tooltip: upgrade.isUpgrading ? "Not in this upgrade" : "Excluded from upgrade",
        };
      }
      return upgrade.isUpgrading ? statusIcon(undefined) : { value: INCLUDED_ICON, tooltip: "Included in upgrade" };
    },
    [upgrade.states, upgrade.isUpgrading, liveRuns, pinOverrides, reviewSelection, runKeys],
  );

  // The list partitions rows into Pinned sections and draws the tack from each
  // item's own `pinned`, so it needs the same effective state the icons and
  // actions use — otherwise a just-pinned package sits in the wrong section,
  // with the wrong accessory, until a refetch lands (or forever, if it fails).
  // It is also what tells the whole-machine preview which of its rows are
  // casks: brew's upgrade table does not say.
  const actions = useCallback(
    (item: OutdatedCask | OutdatedFormula, isCask: boolean) => {
      const key = selectionKey(isCask ? "cask" : "formula", item.name);
      const active = runUpgradingPackage(liveRuns, item.name, isCask);
      const state = upgrade.states.get(upgradeKey({ name: item.name, isCask }));
      const inThisBatch =
        upgrade.isUpgrading &&
        runKeys.has(key) &&
        state?.status !== "upgraded" &&
        state?.status !== "failed" &&
        state?.status !== "skipped";
      // Only the package that is actually upgrading loses its actions. The
      // others keep Upgrade, so a second package can start.
      if (active || state?.status === "upgrading" || inThisBatch) {
        return (
          <UpgradingActionPanel
            outdated={item}
            pinned={(pinOverrides.get(key) ?? item.pinned) === true}
            onCancel={() => {
              // Abort reaches a batch this window started. The cancel key is
              // what that run's owner watches, including one the poll has
              // not painted yet.
              if (inThisBatch) upgrade.cancel();
              if (active) return requestCancel(active.id);
              return readLiveRuns().then((runs) => {
                const run = runUpgradingPackage(runs, item.name, isCask);
                return run ? requestCancel(run.id) : undefined;
              });
            }}
          />
        );
      }
      return (
        <ReviewActionPanel
          outdated={item}
          results={listSource}
          isCask={isCask}
          pinned={(pinOverrides.get(key) ?? item.pinned) === true}
          included={reviewSelection.get(key) === true}
          runTitle={runPackages.length > 0 ? runTitle : undefined}
          allSelected={allSelected}
          onToggle={() => toggle(key)}
          onToggleAll={toggleAll}
          onStart={startUpgrade}
          onPinChange={(pinned) => handlePinChange(item, isCask ? "cask" : "formula", pinned)}
          onUpgrade={(status) => upgrade.setPackageState({ name: item.name, isCask }, { status })}
          onUpgraded={finishUpgradeAction}
          onUpgradeAll={(selection) => {
            void upgrade.upgradeAll(selection);
          }}
          onAction={refreshList}
        />
      );
    },
    [
      liveRuns,
      runKeys,
      upgrade,
      listSource,
      pinOverrides,
      reviewSelection,
      runTitle,
      runPackages.length,
      allSelected,
      toggle,
      toggleAll,
      startUpgrade,
      handlePinChange,
      refreshList,
      finishUpgradeAction,
    ],
  );

  return (
    <OutdatedList
      outdated={listSource}
      isLoading={isLoading || isRefreshing || upgrade.isUpgrading}
      filterType={filter}
      searchBarPlaceholder={upgrade.isUpgrading ? "Upgrading…" : undefined}
      searchBarAccessory={<InstallableFilterDropdown onSelect={setFilter} />}
      searchText={searchText}
      onSearchTextChange={setSearchText}
      icon={icon}
      actions={actions}
      onAction={refreshList}
      error={error}
      onRetry={revalidate}
      emptyActions={
        <ActionPanel>
          <Action title="Show Installed Packages" icon={Icon.List} onAction={showInstalled} />
          <Action
            title="Refresh"
            icon={Icon.ArrowClockwise}
            shortcut={Keyboard.Shortcut.Common.Refresh}
            onAction={refreshList}
          />
        </ActionPanel>
      }
    />
  );
}

async function showInstalled() {
  try {
    await launchCommand({ name: "installed", type: LaunchType.UserInitiated });
  } catch (err) {
    await showBrewFailureToast("Could Not Open Show Installed", ensureError(err));
  }
}

/**
 * A copy of the outdated results with locally made pin changes applied, so the
 * list renders the same pin state the icons and action guards already use.
 *
 * Returns the input untouched when there is nothing to override, keeping the
 * object identity React memoization depends on, and never mutates it: the same
 * payload is held by the shared list and the upgrade engine's snapshot.
 */
function applyPinOverridesToResults(
  results: OutdatedResults | undefined,
  overrides: ReadonlyMap<string, boolean>,
): OutdatedResults | undefined {
  if (!results || overrides.size === 0) {
    return results;
  }
  const withOverride = <T extends { name: string; pinned: boolean }>(kind: PinKind, items: T[]): T[] =>
    items.map((item) => {
      const pinned = overrides.get(selectionKey(kind, item.name));
      return pinned === undefined || pinned === item.pinned ? item : { ...item, pinned };
    });

  return {
    ...results,
    formulae: withOverride("formula", results.formulae),
    casks: withOverride("cask", results.casks),
  };
}

function ReviewActionPanel(props: {
  outdated: OutdatedCask | OutdatedFormula;
  /**
   * Every outdated package, not just this row's — the whole-machine preview
   * resolves each of its rows to a formula or a cask by name from these lists,
   * because brew's upgrade table does not mark which is which.
   */
  results: OutdatedResults | undefined;
  isCask: boolean;
  pinned: boolean;
  included: boolean;
  /**
   * Present when at least one package is selected. Absent, the panel still
   * occupies the run slot with a prompt rather than dropping it — otherwise
   * Select All becomes the second action, and Raycast binds ⌘↩ to it.
   */
  runTitle?: string;
  allSelected: boolean;
  onToggle: () => void;
  onToggleAll: () => void;
  onStart: () => void;
  onPinChange: (pinned: boolean) => void;
  onUpgrade: (status: UpgradePackageStatus) => void;
  /** Upgrade finished. Resets upgrade state and does not refetch. */
  onUpgraded: (result: boolean) => void;
  onUpgradeAll: (selection: UpgradePackage[]) => void;
  onAction: (result: boolean) => void;
}) {
  // The second action in the panel is where Raycast binds ⌘↩ — the run
  // action sits there on every row so the review is runnable from anywhere.
  // With nothing selected there is nothing to run, but the slot still has to
  // be occupied: dropping it would make Select All the second action, and
  // ⌘↩ after a deliberate deselect would silently reselect everything.
  const runAction = props.runTitle ? (
    <Action title={props.runTitle} icon={Icon.ArrowUpCircle} onAction={props.onStart} />
  ) : (
    <Action title="Select Packages to Upgrade" icon={Icon.CheckCircle} onAction={props.onStart} />
  );
  // On demand only. `brew upgrade --dry-run` resolves a bottle manifest over
  // the network for every outdated package — tens of seconds on a full list —
  // so it must never run for the review list itself. Pushing the view is the
  // request; the pushed view puts its loading row up before the call starts.
  const previewAction = (
    <Action.Push
      title="Preview Upgrades"
      icon={Icon.Eye}
      shortcut={{ modifiers: ["cmd", "shift"], key: "i" }}
      target={<UpgradePreview outdated={props.results} onAction={props.onUpgraded} onUpgradeAll={props.onUpgradeAll} />}
    />
  );
  // This row's own upgrade, not the machine's. Cheap next to the all-packages
  // preview above — one package resolves one bottle manifest — but the pushed
  // view still puts its loading row up before the call starts.
  // ⌘⌥I, because ⌘⇧I is taken here by Preview Upgrades; the same binding is
  // used in the installed-package panels so one key always means "preview this
  // package's upgrade".
  const previewOneAction = (
    <Action.Push
      title={`Preview Upgrade of ${props.outdated.name}`}
      icon={Icon.Eye}
      shortcut={{ modifiers: ["cmd", "opt"], key: "i" }}
      target={<UpgradePreview target={props.outdated} onAction={props.onUpgraded} />}
    />
  );
  const toggleAllAction = (
    <Action
      title={props.allSelected ? "Deselect All" : "Select All"}
      icon={props.allSelected ? Icon.CircleDisabled : Icon.CheckCircle}
      shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
      onAction={props.onToggleAll}
    />
  );

  // A pin is a lock: upgrading a pinned formula means unpinning it, which
  // selects it — one gesture. It holds the first slot here because a pinned
  // row has no single-package upgrade to put there, and the run action must
  // stay in the second (see above).
  if (props.pinned) {
    return (
      <ActionPanel>
        <ActionPanel.Section>
          <Action
            title={props.isCask ? "Unpin Cask" : "Unpin Formula"}
            icon={Icon.TackDisabled}
            shortcut={Keyboard.Shortcut.Common.Pin}
            onAction={() => props.onPinChange(false)}
          />
          {runAction}
          {previewAction}
        </ActionPanel.Section>
        {/* Pinned: no upgrade command either — brew refuses an explicitly
            named pinned package outright. */}
        <OutdatedActionSections
          outdated={props.outdated}
          isCask={props.isCask}
          pinned
          onAction={props.onAction}
          omitPin
          omitUpgradeCommand
        >
          {/* No per-row toggle: a pinned row cannot be selected. */}
          {toggleAllAction}
        </OutdatedActionSections>
      </ActionPanel>
    );
  }

  const toggleAction = (
    <Action
      title={props.included ? "Deselect" : "Select"}
      icon={props.included ? Icon.CircleDisabled : Icon.CheckCircle}
      shortcut={{ modifiers: ["cmd", "shift"], key: "x" }}
      onAction={props.onToggle}
    />
  );
  // Select leads a deselected row, the way Unpin leads a pinned
  // one: ↩ on a package the user deliberately left out should put it back in,
  // not upgrade it behind their back.
  const toggleLeads = !props.included;

  return (
    <ActionPanel>
      <ActionPanel.Section>
        {props.included ? (
          <OutdatedUpgradeAction
            outdated={props.outdated}
            isCask={props.isCask}
            pinned={props.pinned}
            onUpgrade={props.onUpgrade}
            onAction={props.onAction}
          />
        ) : (
          toggleAction
        )}
        {runAction}
        {previewOneAction}
        {previewAction}
      </ActionPanel.Section>
      <OutdatedActionSections
        outdated={props.outdated}
        isCask={props.isCask}
        pinned={props.pinned}
        onAction={props.onAction}
        omitPin
      >
        {toggleLeads ? null : toggleAction}
        {toggleAllAction}
        {/* Selection-aware pin: pinning locks the package out of the run. */}
        <Action
          title={props.isCask ? "Pin Cask" : "Pin Formula"}
          icon={Icon.Tack}
          shortcut={Keyboard.Shortcut.Common.Pin}
          onAction={() => props.onPinChange(true)}
        />
      </OutdatedActionSections>
    </ActionPanel>
  );
}

/**
 * Menu-bar Preview Upgrade launches this command with a package already chosen.
 *
 * Show Upgrades must not mount for that launch. Its hook fetches outdated
 * packages and then runs `brew update`, and that update holds Homebrew's lock
 * in front of the trust check and the preview's own dry run — the list paints,
 * and the preview waits until the update finishes. This root stays a loading
 * frame, with no outdated fetch, until the package is trusted and the preview
 * is pushed. The list mounts if trust is declined, or when that preview is
 * popped. It stays unmounted while the preview is opening.
 */
function MenuBarUpgradePreview(props: { target: OutdatedFormula | OutdatedCask }) {
  const [showList, setShowList] = useState(false);
  if (showList) return <ShowUpgradesContent />;
  return <PreviewHandoff target={props.target} onShowList={() => setShowList(true)} />;
}

function PreviewHandoff(props: { target: OutdatedFormula | OutdatedCask; onShowList: () => void }) {
  const { push } = useNavigation();
  const opened = useRef(false);
  const onShowList = useRef(props.onShowList);
  onShowList.current = props.onShowList;

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    const target = props.target;
    // Same gate as Preview Upgrade in the list: the dry run trusts a named
    // package by itself, so the question has to land before the view mounts.
    void ensureTrusted(target).then((trusted) => {
      if (!trusted) {
        onShowList.current();
        return;
      }
      push(<UpgradePreview target={target} onAction={leaveUpgradedPackage} />, () => onShowList.current());
    });
  }, [props.target, push]);

  return <List isLoading navigationTitle={`Preview Upgrade: ${brewName(props.target)}`} />;
}

type OutdatedLaunchContext =
  | { mode: "preview"; target: OutdatedFormula | OutdatedCask }
  | { mode: "preview-all"; outdated: OutdatedResults };

function leaveUpgradedPackage(): void {
  // The upgrade recorded the package that finished. The next open subtracts
  // that key from the list it already has. Refetching here drops the rest.
}

export default function Main(props: LaunchProps<{ launchContext?: OutdatedLaunchContext }>) {
  const context = props.launchContext;
  if (context?.mode === "preview") {
    return (
      <ErrorBoundary>
        <MenuBarUpgradePreview target={context.target} />
      </ErrorBoundary>
    );
  }
  // All-packages preview. No trust gate: an unnamed `brew upgrade --dry-run`
  // skips untrusted taps instead of trusting them, which is why Show Upgrades
  // pushes this view directly. It is the root here so Show Upgrades does not
  // mount and start its own `brew update` under the dry run.
  if (context?.mode === "preview-all") {
    return (
      <ErrorBoundary>
        <UpgradePreview
          outdated={context.outdated}
          onAction={leaveUpgradedPackage}
          onUpgradeAll={(selection) => {
            void runTrackedOutdatedUpgrade({ selection, controller: new AbortController() });
          }}
        />
      </ErrorBoundary>
    );
  }
  return (
    <ErrorBoundary>
      <ShowUpgradesContent />
    </ErrorBoundary>
  );
}
