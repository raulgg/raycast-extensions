/**
 * Relaunch the services menu bar so its closed title picks up a new list or
 * a run. Imports stay on `@raycast/api`: the utils barrel constructs caches.
 */

import { launchCommand, LaunchType } from "@raycast/api";

export async function relaunchServicesMenu(): Promise<void> {
  try {
    await launchCommand({ name: "services-menu", type: LaunchType.Background });
  } catch {
    // A disabled menu bar cannot be launched. The next enabled launch reads
    // the same record.
  }
}
