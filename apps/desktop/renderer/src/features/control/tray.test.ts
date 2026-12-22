import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
const script = readFileSync(new URL("../../../../src-tauri/src/tray.js", import.meta.url), "utf8");
it("托盘只接入主窗口，挂载后按审批、暂停、执行、冷却、空闲区分状态，并支持可恢复暂停切换", async () => {
  const dispatchEvent = vi.fn();
  const win: {
    ncTrayStatus?: number;
    ncHideToTray?: boolean;
    ncGlobalPaused?: boolean;
    ncGlobalPauseReady?: boolean;
    ncToggleGlobalPause?: () => Promise<void>;
    dispatchEvent: typeof dispatchEvent;
  } = { dispatchEvent };
  let active_turns = 0,
    pending = false,
    active_cooldown_count = 0,
    paused = false;
  const fetch = vi.fn(async (url: string, init?: { method?: string }) => {
    if (url.endsWith("/runtime/pause") && init?.method === "POST") {
      paused = true;
      return { ok: true, json: () => ({ paused }) };
    }
    if (url.endsWith("/runtime/resume") && init?.method === "POST") {
      paused = false;
      return { ok: true, json: () => ({ paused }) };
    }
    const value = url.endsWith("/desktop")
      ? { tray: false }
      : url.endsWith("/attach")
        ? { effective_close_behavior: "hide_to_tray", active_turns }
        : url.endsWith("/runtime/pause")
          ? { paused }
          : url.includes("approvals")
            ? { items: pending ? [{}] : [] }
            : { active_cooldown_count };
    return { ok: true, json: () => value };
  });
  const setInterval = vi.fn();
  const env = {
    fetch,
    window: win,
    top: win,
    location: { pathname: "/host.html", origin: "app" },
    GATEWAY_ORIGIN: "app",
    addEventListener: vi.fn(),
    dispatchEvent,
    setInterval,
    Event: class {
      constructor(public type: string) {}
    },
  };
  runInNewContext(script, { ...env, top: {} });
  expect(fetch).not.toHaveBeenCalled();
  runInNewContext(script, env);
  await vi.waitFor(() => expect(win.ncTrayStatus).toBe(0));
  expect(win.ncHideToTray).toBe(true);
  expect(win.ncGlobalPauseReady).toBe(true);
  expect(win.ncGlobalPaused).toBe(false);
  const tick = setInterval.mock.calls[0]![0];
  active_cooldown_count = 1;
  await tick();
  expect(win.ncTrayStatus).toBe(3);
  active_turns = 1;
  await tick();
  expect(win.ncTrayStatus).toBe(1);
  await win.ncToggleGlobalPause!();
  expect(paused).toBe(true);
  expect(win.ncGlobalPaused).toBe(true);
  expect(win.ncTrayStatus).toBe(5);
  expect(dispatchEvent).toHaveBeenCalledTimes(1);
  pending = true;
  await tick();
  expect(win.ncTrayStatus).toBe(2);
  pending = false;
  await win.ncToggleGlobalPause!();
  expect(paused).toBe(false);
  expect(win.ncGlobalPaused).toBe(false);
  expect(win.ncTrayStatus).toBe(1);
  expect(dispatchEvent).toHaveBeenCalledTimes(2);
  fetch.mockRejectedValueOnce(new Error("offline"));
  await tick();
  expect(win.ncTrayStatus).toBe(4);
  expect(win.ncGlobalPauseReady).toBe(false);
});
