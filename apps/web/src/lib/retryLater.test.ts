// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retryLater } from "./retryLater";

const retry = vi.fn();
let hidden: boolean;
const show = (now: boolean) => {
  hidden = !now;
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  vi.useFakeTimers();
  retry.mockClear();
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([[1, 2000], [2, 4000], [4, 16_000], [5, 30_000], [2000, 30_000]])("after %i failures waits %i ms", (failures, ms) => {
  retryLater(failures, retry);
  vi.advanceTimersByTime(ms - 1);
  expect(retry).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledTimes(1);
});

it.each([
  ["the browser is online again", () => window.dispatchEvent(new Event("online"))],
  ["the page comes to the front", () => show(true)],
])("retries at once, and only once, when %s", (_, event) => {
  retryLater(5, retry);
  show(false);
  expect(retry).not.toHaveBeenCalled();
  event();
  expect(retry).toHaveBeenCalledTimes(1);
  event();
  vi.advanceTimersByTime(60_000);
  expect(retry).toHaveBeenCalledTimes(1);
});

it("can be called off", () => {
  retryLater(1, retry)();
  window.dispatchEvent(new Event("online"));
  show(true);
  vi.advanceTimersByTime(60_000);
  expect(retry).not.toHaveBeenCalled();
});
