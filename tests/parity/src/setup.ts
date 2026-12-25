import { afterAll } from "vitest";
import { endFile, killTrackedGroups } from "./server.js";

// Every test file: stop what it started, and on process exit SIGKILL any server process group
// that is still running.
afterAll(endFile);

process.on("exit", () => {
  killTrackedGroups();
});
