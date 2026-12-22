import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
const script = readFileSync(new URL("../../../../src-tauri/src/tray.js", import.meta.url), "utf8");
it("托盘只接入主窗口，挂载后按审批、执行、冷却、空闲区分状态", async () => {
  const win: { ncTrayStatus?: number; ncHideToTray?: boolean } = {};
  let active_turns = 0,
    pending = false,
    active_cooldown_count = 0;
  const fetch = vi.fn(async (url: string) => {
    const value = url.endsWith("/desktop")
      ? { tray: false }
      : url.endsWith("/attach")
        ? { effective_close_behavior: "hide_to_tray", active_turns }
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
    setInterval,
  };
  runInNewContext(script, { ...env, top: {} });
  expect(fetch).not.toHaveBeenCalled();
  runInNewContext(script, env);
  await vi.waitFor(() => expect(win.ncTrayStatus).toBe(0));
  expect(win.ncHideToTray).toBe(true);
  const tick = setInterval.mock.calls[0]![0];
  active_cooldown_count = 1;
  await tick();
  expect(win.ncTrayStatus).toBe(3);
  active_turns = 1;
  await tick();
  expect(win.ncTrayStatus).toBe(1);
  pending = true;
  await tick();
  expect(win.ncTrayStatus).toBe(2);
  fetch.mockRejectedValueOnce(new Error("offline"));
  await tick();
  expect(win.ncTrayStatus).toBe(4);
});
