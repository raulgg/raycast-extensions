/**
 * Shared outdated list. `brewFetchOutdated` and `brewUpdate` are stubbed.
 * Nothing here runs Homebrew.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalStorage } from "@raycast/api";
import { __raycast } from "./__mocks__/raycast-api";
import { LIVE_HEARTBEAT_MS } from "./upgrade-run";
import type { OutdatedResults } from "./types";
import {
  OUTDATED_LIST_KEY,
  loadOutdatedSnapshot,
  outdatedListForGreedy,
  readOutdatedList,
  refreshOutdatedList,
} from "./outdated-list";
import { relaunchServicesMenu } from "./relaunch-menu";

const brewFetchOutdated = vi.hoisted(() => vi.fn());
const brewUpdate = vi.hoisted(() => vi.fn());

vi.mock("./brew/fetch", () => ({
  brewFetchOutdated,
  brewUpdate,
}));

function formula(version: string): OutdatedResults {
  return {
    formulae: [{ name: "wget", installed_versions: ["1.0"], current_version: version, pinned: false }],
    casks: [],
  };
}

beforeEach(() => {
  __raycast.reset();
  brewFetchOutdated.mockReset();
  brewUpdate.mockReset();
  brewUpdate.mockResolvedValue(undefined);
});

describe("refreshOutdatedList", () => {
  it("publishes the skip-update fetch first, then replaces it when only the version changed", async () => {
    brewFetchOutdated.mockResolvedValueOnce(formula("1.1")).mockResolvedValueOnce(formula("1.2"));
    let mid: Awaited<ReturnType<typeof readOutdatedList>> | undefined;
    brewUpdate.mockImplementation(async () => {
      mid = await readOutdatedList();
    });

    const ready = await refreshOutdatedList({ greedy: false });

    expect(mid?.phase).toBe("outdated");
    expect(mid?.results?.formulae[0]?.current_version).toBe("1.1");
    expect(ready.phase).toBe("ready");
    expect(ready.results?.formulae[0]?.current_version).toBe("1.2");
    expect(ready.fetchId).toBeUndefined();
    expect(brewFetchOutdated).toHaveBeenNthCalledWith(1, false, undefined, true);
    expect(brewFetchOutdated).toHaveBeenNthCalledWith(2, false, undefined, true);
    expect(brewUpdate).toHaveBeenCalledTimes(1);
    expect(__raycast.launches.filter((launch) => launch.name === "services-menu")).toHaveLength(2);
  });

  it("keeps the first results when brew update throws", async () => {
    brewFetchOutdated.mockResolvedValueOnce(formula("1.1"));
    brewUpdate.mockRejectedValueOnce(new Error("update failed"));

    const record = await refreshOutdatedList({ greedy: true });

    expect(record.phase).toBe("outdated");
    expect(record.results?.formulae[0]?.current_version).toBe("1.1");
    expect(record.failure?.message).toContain("update failed");
    expect(record.fetchId).toBeUndefined();
    expect(brewFetchOutdated).toHaveBeenCalledTimes(1);
  });

  it("replaces the list with an empty successful second fetch", async () => {
    brewFetchOutdated.mockResolvedValueOnce(formula("1.1")).mockResolvedValueOnce({ formulae: [], casks: [] });

    const record = await refreshOutdatedList({ greedy: false });

    expect(record.phase).toBe("ready");
    expect(record.results).toEqual({ formulae: [], casks: [] });
  });

  it("returns a record with a fresh fetch heartbeat without calling brew", async () => {
    const gate = deferred<OutdatedResults>();
    brewFetchOutdated.mockReturnValue(gate.promise);

    const first = refreshOutdatedList({ greedy: false });
    await vi.waitFor(() => expect(brewFetchOutdated).toHaveBeenCalledTimes(1));

    const second = await refreshOutdatedList({ greedy: false });

    expect(brewFetchOutdated).toHaveBeenCalledTimes(1);
    expect(brewUpdate).not.toHaveBeenCalled();
    expect(second.fetchId).toBeTypeOf("string");
    gate.resolve(formula("1.1"));
    await first;
  });

  it("starts a fetch when the heartbeat is older than the live window", async () => {
    const stale = Date.now() - LIVE_HEARTBEAT_MS - 5;
    await LocalStorage.setItem(
      OUTDATED_LIST_KEY,
      JSON.stringify({
        greedy: false,
        results: formula("1.0"),
        startedAt: stale,
        phase: "ready",
        fetchId: "old",
        heartbeatAt: stale,
      }),
    );
    brewFetchOutdated.mockResolvedValue(formula("2.0"));

    const next = await refreshOutdatedList({ greedy: false });

    expect(brewFetchOutdated).toHaveBeenCalled();
    expect(next.phase).toBe("ready");
    expect(next.results?.formulae[0]?.current_version).toBe("2.0");
    expect(next.fetchId).toBeUndefined();
  });

  it("withholds a record fetched under the other Greedy Upgrades value", async () => {
    await LocalStorage.setItem(
      OUTDATED_LIST_KEY,
      JSON.stringify({
        greedy: true,
        results: formula("1.0"),
        startedAt: 1,
        phase: "ready",
      }),
    );

    const record = await readOutdatedList();

    expect(outdatedListForGreedy(record, false)).toBeUndefined();
    expect(outdatedListForGreedy(record, true)?.results?.formulae).toHaveLength(1);
  });
});

describe("loadOutdatedSnapshot", () => {
  it("publishes a skip-update list and does not run brew update", async () => {
    brewFetchOutdated.mockResolvedValue(formula("1.0"));

    const record = await loadOutdatedSnapshot({ greedy: false });

    expect(record?.phase).toBe("outdated");
    expect(brewUpdate).not.toHaveBeenCalled();
    expect(brewFetchOutdated).toHaveBeenCalledWith(false, undefined, true);
  });

  it("does not overwrite a ready record with a skip-update fetch", async () => {
    await LocalStorage.setItem(
      OUTDATED_LIST_KEY,
      JSON.stringify({
        greedy: false,
        results: formula("9.0"),
        startedAt: 1,
        phase: "ready",
      }),
    );
    brewFetchOutdated.mockResolvedValue(formula("1.0"));

    const kept = await loadOutdatedSnapshot({ greedy: false });

    expect(kept?.phase).toBe("ready");
    expect(kept?.results?.formulae[0]?.current_version).toBe("9.0");
    expect(brewFetchOutdated).not.toHaveBeenCalled();
  });
});

describe("relaunchServicesMenu", () => {
  it("ignores a launch failure from a disabled menu bar", async () => {
    __raycast.launchError = new Error("disabled");
    await expect(relaunchServicesMenu()).resolves.toBeUndefined();
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
