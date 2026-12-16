/**
 * The menu-bar click, before brew runs. LocalStorage is the in-memory stand-in.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalStorage } from "@raycast/api";
import { forgetUpgraded, readRemoved } from "./outdated-removed";
import { packagesToForget, queueMenuUpgrade } from "./menu-upgrade";
import { queueRun, readUpgradeRun, readUpgradeRuns } from "./upgrade-run";

const wget = { name: "wget", isCask: false };
const docker = { name: "docker", isCask: true };

beforeEach(async () => {
  await LocalStorage.clear();
});

describe("queueMenuUpgrade", () => {
  it("does not launch when prepare declines", async () => {
    const launch = vi.fn();

    const skipped = await queueMenuUpgrade(
      {
        scope: "one",
        prepare: { status: "skipped" },
        selection: [wget],
        packages: [{ ...wget }],
      },
      launch,
    );
    const aborted = await queueMenuUpgrade(
      {
        scope: "one",
        prepare: { status: "aborted" },
        selection: [wget],
        packages: [{ ...wget }],
      },
      launch,
    );

    expect(skipped.launched).toBe(false);
    expect(aborted.launched).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(await readUpgradeRun()).toBeUndefined();
  });

  it("queues another run while one is live", async () => {
    await queueRun({ id: "live", scope: "one", selection: [wget], packages: [wget], now: Date.now() });
    const launch = vi.fn();

    const result = await queueMenuUpgrade(
      {
        scope: "all",
        selection: [wget, docker],
        packages: [wget, docker],
      },
      launch,
    );

    expect(result).toEqual({ launched: true, refresh: false });
    expect(launch).toHaveBeenCalledTimes(1);
    const started = launch.mock.calls[0]?.[0];
    expect(started).toEqual(expect.any(String));
    expect(started).not.toBe("live");
    const ids = (await readUpgradeRuns()).map((run) => run.id).sort();
    expect(ids).toEqual(["live", started].sort());
  });

  it("passes only summary.upgraded to forgetUpgraded", async () => {
    const summary = {
      upgraded: [wget],
      failed: [docker],
      skipped: [{ name: "ripgrep", isCask: false }],
      canceled: false,
    };

    await forgetUpgraded(packagesToForget(summary));

    const removed = await readRemoved();
    expect([...removed.keys()]).toEqual(["formula-wget"]);
    expect(packagesToForget(summary)).toEqual([wget]);
  });
});
