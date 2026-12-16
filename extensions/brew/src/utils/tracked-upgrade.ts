/**
 * An in-view batch: the same record the menu-bar worker writes, owned by this
 * process for as long as brew runs. Another live record does not refuse the
 * start. The worker does not use this — it already claimed the record the
 * click queued.
 */

import {
  upgradeKey,
  type UpgradeEvent,
  type UpgradeEventCallback,
  type UpgradePackage,
  type UpgradeSummary,
} from "./brew/upgrade";
import { relaunchServicesMenu } from "./relaunch-menu";
import {
  claimRun,
  isCancelRequested,
  queueRun,
  readUpgradeRun,
  writeUpgradeRun,
  type UpgradeRunPackage,
  type UpgradeRunRecord,
} from "./upgrade-run";
import { runOutdatedUpgrade } from "./upgrade-runner";

const TICK_MS = 1000;

export async function runTrackedOutdatedUpgrade(options: {
  selection?: UpgradePackage[];
  controller: AbortController;
  onEvent?: UpgradeEventCallback;
}): Promise<UpgradeSummary | undefined> {
  const selection = options.selection ?? [];
  const packages: UpgradeRunPackage[] = selection.map((pkg) => ({ ...pkg, status: "upgrading" }));
  const queued = await queueRun({ scope: "all", selection, packages });
  const owner = "in-view";
  const claimed = await claimRun(queued.id, owner);
  if (!claimed) return undefined;
  await relaunchServicesMenu();

  let chain: Promise<void> = Promise.resolve();
  const update = (mutate: (run: UpgradeRunRecord) => UpgradeRunRecord) => {
    chain = chain.then(async () => {
      const current = await readUpgradeRun(claimed.id);
      if (!current || current.owner !== owner || current.phase !== "running") return;
      await writeUpgradeRun(mutate(current));
    });
    return chain;
  };

  const timer = setInterval(() => {
    void (async () => {
      if (await isCancelRequested(claimed.id)) options.controller.abort();
      await update((run) => ({ ...run, heartbeatAt: Date.now() }));
    })();
  }, TICK_MS);

  const onEvent = (event: UpgradeEvent) => {
    if (event.type === "package" && !(event.status === "upgrading" && event.progress)) {
      void update((run) => ({
        ...run,
        heartbeatAt: Date.now(),
        packages: run.packages.map((pkg) =>
          upgradeKey(pkg) === upgradeKey(event.package) ? { ...pkg, status: event.status } : pkg,
        ),
      }));
    }
    options.onEvent?.(event);
  };

  let phase: UpgradeRunRecord["phase"] = "failed";
  try {
    const summary = await runOutdatedUpgrade({
      selection: options.selection,
      signal: options.controller.signal,
      onEvent,
    });
    phase = summary.canceled ? "canceled" : summary.failed.length > 0 ? "failed" : "done";
    return summary;
  } finally {
    clearInterval(timer);
    chain = chain.then(async () => {
      const current = await readUpgradeRun(claimed.id);
      if (!current || current.owner !== owner) return;
      await writeUpgradeRun({ ...current, phase, heartbeatAt: Date.now() });
      await relaunchServicesMenu();
    });
    await chain;
  }
}
