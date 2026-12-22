// Only UI state crosses the WebView boundary. No command or new IPC permission.
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc, Mutex,
};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, WebviewWindow, WindowEvent, Wry,
};

fn icon(state: u8) -> Image<'static> {
    let color = match state {
        1 => [35, 184, 132, 255],
        2 => [247, 153, 39, 255],
        3 => [84, 146, 244, 255],
        5 => [139, 118, 224, 255],
        _ => [127, 139, 157, 255],
    };
    let mut pixels = Vec::new();
    for y in -16i32..16 {
        for x in -16i32..16 {
            let mark = match state {
                1 => x >= -5 && 2 * y.abs() <= 8 - x,
                2 => x.abs() <= 2 && ((-9..=2).contains(&y) || (5..=9).contains(&y)),
                3 => y.abs() <= 8 && (x.abs() <= y.abs() || y.abs() == 8),
                5 => y.abs() <= 8 && ((-7..=-2).contains(&x) || (2..=7).contains(&x)),
                _ => (25..=64).contains(&(x * x + y * y)),
            };
            pixels.extend(if x * x + y * y > 225 {
                [0; 4]
            } else if mark {
                [255; 4]
            } else {
                color
            });
        }
    }
    Image::new_owned(pixels, 32, 32)
}
pub fn mount(app: &AppHandle, window: &WebviewWindow, status: &Status) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "tray-open", "打开 NexusCore", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "tray-pause", "暂停全部", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &pause, &quit])?;
    if let Ok(mut guard) = status.pause_item.lock() {
        *guard = Some(pause.clone());
    }
    TrayIconBuilder::with_id("status")
        .icon(icon(0))
        .tooltip("NexusCore")
        .menu(&menu)
        .on_menu_event(|app, e| match e.id.as_ref() {
            "tray-open" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                    let _ = w.eval("window.ncWindowEvent?.('restored')");
                }
            }
            "tray-pause" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.eval("window.ncToggleGlobalPause?.()");
                }
            }
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    let w = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let win = w.clone();
            if w.eval_with_callback(
                "window.ncWindowEvent?.('close_requested'); Boolean(window.ncHideToTray)",
                move |value| {
                    if value == "true" && win.hide().is_ok() {
                        let _ = win.eval("window.ncWindowEvent?.('hidden_to_tray')");
                    } else {
                        win.app_handle().exit(0)
                    }
                },
            )
            .is_err()
            {
                w.app_handle().exit(0)
            }
        }
    });
    Ok(())
}
#[derive(Default, Clone)]
pub struct Status {
    icon_state: Arc<AtomicU8>,
    pause_state: Arc<AtomicU8>,
    pause_item: Arc<Mutex<Option<MenuItem<Wry>>>>,
}
impl Status {
    pub fn refresh(&self, app: &AppHandle) {
        let Some(w) = app.get_webview_window("main") else {
            return;
        };
        let Some(tray) = app.tray_by_id("status") else {
            return;
        };
        let last_icon = self.icon_state.clone();
        let last_pause = self.pause_state.clone();
        let pause_item = self.pause_item.clone();
        let _ = w.eval_with_callback(
            "`${window.ncTrayStatus ?? 4}:${window.ncGlobalPaused ? 1 : 0}:${window.ncGlobalPauseReady ? 1 : 0}`",
            move |value| {
                let mut parts = value.trim_matches('"').split(':');
                let Some(Ok(n)) = parts.next().map(str::parse::<u8>) else {
                    return;
                };
                let paused = parts.next() == Some("1");
                let ready = parts.next() == Some("1");
                let Some(label) = ["空闲", "在跑", "等审批", "冷却", "状态未知", "已暂停"].get(n as usize)
                else {
                    return;
                };
                if last_icon.swap(n, Ordering::Relaxed) != n {
                    let _ = tray.set_icon(Some(icon(n)));
                    let _ = tray.set_tooltip(Some(format!("NexusCore · {label}")));
                }
                let next_pause = if !ready {
                    0
                } else if paused {
                    2
                } else {
                    1
                };
                if last_pause.swap(next_pause, Ordering::Relaxed) != next_pause {
                    if let Ok(guard) = pause_item.lock() {
                        if let Some(item) = guard.as_ref() {
                            let _ = item.set_enabled(ready);
                            let _ = item.set_text(if paused { "恢复全部" } else { "暂停全部" });
                        }
                    }
                }
            },
        );
    }
}
