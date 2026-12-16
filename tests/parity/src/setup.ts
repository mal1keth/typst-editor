import { afterAll } from "vitest";
import { killTrackedGroups, stopAll } from "./server.js";

// Safety net for every test file: stop what a file forgot, and on process exit SIGKILL any
// server process group that is still running.
afterAll(async () => {
  await stopAll();
});

process.on("exit", () => {
  killTrackedGroups();
});
