import { runningProcesses } from "../adapters/index.js";

/**
 * The runs this server process executes now, from the claim until their settlement is written: the end of a run is in
 * the database before its retry is planned and its task released. Routes, the scheduler and the settlements of the
 * ownership registry each build their own services, so they share this one set.
 */
export const activeRunExecutions = new Set<string>();

export const liveRunExecutions = {
  has(id: string) {
    return runningProcesses.has(id) || activeRunExecutions.has(id);
  },
};
