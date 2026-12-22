// Main document only. The sandboxed theme frame never receives this script.
if (
  window === top &&
  !window.ncWindowEvent &&
  location.pathname === "/host.html" &&
  location.origin === GATEWAY_ORIGIN
) {
  const request = async (path, body) => {
    const response = await fetch(
      "/api/v1/" + path,
      body !== undefined
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  };
  window.ncWindowEvent = (event) => request("runtime/window-event", { event }).catch(() => {});
  let sequence = 0;
  let toggling = false;
  const refresh = async () => {
    const current = ++sequence;
    try {
      let prefs = await request("runtime/desktop");
      if (!prefs.tray) prefs = await request("runtime/tray/attach", { attached: true, tray_available: true });
      if (sequence !== current) return;
      window.ncHideToTray = prefs.effective_close_behavior === "hide_to_tray";
      const [pending, quota, pause] = await Promise.all([
        request("approvals?status=pending&limit=1"),
        request("quota-center"),
        request("runtime/pause"),
      ]);
      if (sequence !== current) return;
      window.ncGlobalPaused = Boolean(pause?.paused);
      window.ncGlobalPauseReady = true;
      window.ncTrayStatus = pending.items.length
        ? 2
        : pause?.paused
          ? 5
          : prefs.active_turns
            ? 1
            : quota.active_cooldown_count
              ? 3
              : 0;
    } catch {
      if (sequence === current) {
        window.ncGlobalPauseReady = false;
        window.ncTrayStatus = 4;
      }
    }
  };
  window.ncToggleGlobalPause = async () => {
    if (toggling || !window.ncGlobalPauseReady) return;
    toggling = true;
    try {
      if (window.ncGlobalPaused) {
        await request("runtime/resume", {});
      } else {
        await request("runtime/pause", { reason: "tray_menu" });
      }
      await refresh();
      window.dispatchEvent(new Event("nc-global-pause-changed"));
    } catch {
      await refresh();
    } finally {
      toggling = false;
    }
  };
  addEventListener("nc-tray-refresh", refresh);
  setInterval(refresh, 15000);
  refresh();
}
