// NexusCore 桌面壳（Tauri 2）：管理托盘和窗口，负责以下生命周期——
//  1. 解析安装/开发布局，找到网关入口 app/gateway/server.mjs 与 node；
//  2. 拉起本地同源网关（gateway）并等待 <dataDir>/runtime/gateway.json 就绪，然后打开主窗口
//     加载一次性引导地址换桌面凭据 cookie（C1：直接访问网关端口不再放行）；
//     远程模式已删——见到 <dataDir>/remote.json 直接报错退出，绝不静默改成本地数据；
//  3. 退出时只终止自己启动的网关子进程（本地模式下网关负责再终止自己拉起的 runtime 子进程）。
// 没有自定义 Tauri command / IPC；WebView 里只有同源静态界面 + 同源 /api、/ws。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod tray;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// 等待网关写出 gateway.json 的最长时间与轮询间隔（与工单口径一致）。
const GATEWAY_READY_TIMEOUT: Duration = Duration::from_secs(25);
const GATEWAY_POLL_INTERVAL: Duration = Duration::from_millis(150);
/// Windows CREATE_NO_WINDOW：避免拉起 node / taskkill 时弹出黑色控制台窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 网关子进程句柄 + 幂等退出标记。
struct GatewayState {
    stopped: AtomicBool,
    child: Mutex<Option<Child>>,
}

/// 启动所需的路径布局。
struct Layout {
    gateway_entry: PathBuf,
    renderer_dir: PathBuf,
    runtime_dir: PathBuf,
    runtime_entry: PathBuf,
    node_exe: PathBuf,
    data_dir: PathBuf,
}

fn env_non_empty(key: &str) -> Option<String> {
    match std::env::var(key) {
        Ok(value) if !value.trim().is_empty() => Some(value),
        _ => None,
    }
}

/// 解析安装 / 开发布局。
///
/// 资源根候选（按顺序）：resource_dir()、resource_dir()/resources、exe 所在目录、
/// exe 目录的 resources、exe 上级目录（开发时 target/release 的上级）及其 resources。
/// 找到包含 app/gateway/server.mjs 的目录即视为 resourcesRoot；
/// 都找不到时回退环境变量 NEXUSCORE_GATEWAY_ENTRY（指向 server.mjs）。
fn resolve_layout(context: &tauri::Context<tauri::Wry>) -> Result<Layout, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) =
        tauri::utils::platform::resource_dir(context.package_info(), &tauri::utils::Env::default())
    {
        candidates.push(resource_dir.join("resources"));
        candidates.push(resource_dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.to_path_buf());
            candidates.push(exe_dir.join("resources"));
            if let Some(parent) = exe_dir.parent() {
                candidates.push(parent.join("resources"));
                candidates.push(parent.to_path_buf());
            }
        }
    }
    candidates.dedup();

    let mut resources_root: Option<PathBuf> = None;
    let mut gateway_entry: Option<PathBuf> = None;
    for candidate in &candidates {
        let entry = candidate.join("app").join("gateway").join("server.mjs");
        if entry.is_file() {
            resources_root = Some(candidate.clone());
            gateway_entry = Some(entry);
            break;
        }
    }

    // 环境变量覆盖：NEXUSCORE_GATEWAY_ENTRY 直接指向 server.mjs。
    if gateway_entry.is_none() {
        if let Some(override_entry) = env_non_empty("NEXUSCORE_GATEWAY_ENTRY") {
            let entry = PathBuf::from(override_entry);
            if entry.is_file() {
                // <resourcesRoot>/app/gateway/server.mjs 的上三级即 resourcesRoot。
                resources_root = entry
                    .parent()
                    .and_then(|p| p.parent())
                    .and_then(|p| p.parent())
                    .map(|p| p.to_path_buf());
                gateway_entry = Some(entry);
            }
        }
    }

    let gateway_entry = match gateway_entry {
        Some(entry) => entry,
        None => {
            let looked = candidates
                .iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join("；");
            return Err(format!(
                "未找到网关入口 app/gateway/server.mjs（已检查：{looked}）。请确认安装布局包含 resources/app/gateway/server.mjs，或设置环境变量 NEXUSCORE_GATEWAY_ENTRY"
            ));
        }
    };

    // <resourcesRoot>/app：server.mjs 所在 gateway 目录的上级。
    let app_root = gateway_entry
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| gateway_entry.clone());

    // 环境变量 NEXUSCORE_RENDERER_DIR / NEXUSCORE_RUNTIME_DIR / NEXUSCORE_RUNTIME_ENTRY 可覆盖默认布局。
    let renderer_dir = match env_non_empty("NEXUSCORE_RENDERER_DIR") {
        Some(value) => PathBuf::from(value),
        None => app_root.join("renderer"),
    };
    let runtime_dir = match env_non_empty("NEXUSCORE_RUNTIME_DIR") {
        Some(value) => PathBuf::from(value),
        None => app_root.join("runtime"),
    };
    let runtime_entry = match env_non_empty("NEXUSCORE_RUNTIME_ENTRY") {
        Some(value) => PathBuf::from(value),
        None => runtime_dir.join("dist").join("main.js"),
    };

    // 定位 node：<resourcesRoot>/node/node.exe 优先，其次 NEXUSCORE_NODE_EXE，最后 PATH 上的 "node"。
    let bundled_node = resources_root.as_ref().map(|root| {
        root.join("node")
            .join(if cfg!(windows) { "node.exe" } else { "node" })
    });
    let node_exe = match bundled_node {
        Some(path) if path.is_file() => path,
        _ => match env_non_empty("NEXUSCORE_NODE_EXE") {
            Some(value) => PathBuf::from(value),
            None => PathBuf::from("node"),
        },
    };

    // 数据目录：外部已设 NEXUSCORE_DATA_DIR 则沿用，否则 <USERPROFILE 或 HOME>/.nexuscore。
    let data_dir = match env_non_empty("NEXUSCORE_DATA_DIR") {
        Some(value) => PathBuf::from(value),
        None => {
            let home = env_non_empty("USERPROFILE")
                .or_else(|| env_non_empty("HOME"))
                .ok_or_else(|| {
                    "无法确定用户主目录（USERPROFILE / HOME 均未设置），请设置 NEXUSCORE_DATA_DIR"
                        .to_string()
                })?;
            PathBuf::from(home).join(".nexuscore")
        }
    };

    Ok(Layout {
        gateway_entry,
        renderer_dir,
        runtime_dir,
        runtime_entry,
        node_exe,
        data_dir,
    })
}

/// C1：远程模式已删。旧 remote.json 不能静默忽略——用户以为连的是远程、
/// 实际在改本地数据，比报错糟糕得多。
fn reject_remote_config(data_dir: &Path) -> Result<(), String> {
    let remote_file = data_dir.join("remote.json");
    if remote_file.exists() {
        return Err(format!(
            "远程模式已禁用（{}）：单个静态令牌暴露全部 API 的做法不再支持。请删掉该文件后本地运行；远程访问等设备配对、每设备凭据和权限分级做好再开。",
            remote_file.display()
        ));
    }
    Ok(())
}

/// 启动网关子进程：`<node> <resourcesRoot>/app/gateway/server.mjs`，cwd 为 `<resourcesRoot>/app`。
fn spawn_gateway(layout: &Layout) -> Result<Child, String> {
    let mut command = Command::new(&layout.node_exe);
    command.arg(&layout.gateway_entry);
    command.env("NEXUSCORE_DATA_DIR", &layout.data_dir);
    command.env("NEXUSCORE_RENDERER_DIR", &layout.renderer_dir);
    command.env("NEXUSCORE_GATEWAY_PORT", "0");
    command.env("NEXUSCORE_RUNTIME_DIR", &layout.runtime_dir);
    command.env("NEXUSCORE_RUNTIME_ENTRY", &layout.runtime_entry);
    command.env("NEXUSCORE_NODE_EXE", &layout.node_exe);
    // NEXUSCORE_PORT 仅在外部未显式设置时给 "0"（系统分配），避免端口冲突。
    if env_non_empty("NEXUSCORE_PORT").is_none() {
        command.env("NEXUSCORE_PORT", "0");
    }
    // 不设置 NEXUSCORE_AUTH_TOKEN：由 runtime 每次启动自行生成（网关也不向 runtime 传递）。

    if let Some(app_dir) = layout.gateway_entry.parent().and_then(|p| p.parent()) {
        command.current_dir(app_dir);
    }
    command.stdin(Stdio::null());
    command.stdout(Stdio::inherit());
    command.stderr(Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command.spawn().map_err(|err| {
        format!(
            "启动网关子进程失败（{} {}）：{err}",
            layout.node_exe.display(),
            layout.gateway_entry.display()
        )
    })
}

/// 轮询 <dataDir>/runtime/gateway.json 直到 pid 与当前网关子进程一致且 url 合法；
/// 子进程提前退出则立即失败。
fn wait_for_gateway(
    data_dir: &Path,
    child_pid: u32,
    child: &mut Child,
) -> Result<(String, String), String> {
    let gateway_file = data_dir.join("runtime").join("gateway.json");
    let deadline = Instant::now() + GATEWAY_READY_TIMEOUT;
    let mut last_reason = String::from("gateway.json 尚未出现");

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "网关子进程提前退出（{status}）；请确认 node 可用且网关脚本完整（{}）",
                    gateway_file.display()
                ));
            }
            Ok(None) => {}
            Err(err) => return Err(format!("检查网关子进程状态失败：{err}")),
        }

        if let Ok(raw) = fs::read_to_string(&gateway_file) {
            match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(value) => {
                    let pid_matches =
                        value.get("pid").and_then(|v| v.as_u64()) == Some(u64::from(child_pid));
                    if !pid_matches {
                        last_reason = String::from(
                            "gateway.json 的 pid 与当前网关子进程不一致（可能是上次运行的陈旧文件）",
                        );
                    } else {
                        // C1：url 和一次性引导令牌都得有。没令牌的网关是旧版本，
                        // 直接开 host.html 只会吃 401，不如在这里说清。
                        let url = value.get("url").and_then(|v| v.as_str());
                        let token = value.get("bootstrap_token").and_then(|v| v.as_str());
                        match (url, token) {
                            (Some(url), Some(token))
                                if url.starts_with("http://127.0.0.1:")
                                    && token.len() == 64
                                    && token.chars().all(|c| c.is_ascii_hexdigit()) =>
                            {
                                return Ok((url.to_string(), token.to_string()));
                            }
                            (Some(_), _) => last_reason = String::from(
                                "gateway.json 缺少一次性引导令牌（网关版本太旧，或令牌已被用掉）",
                            ),
                            _ => last_reason = String::from("gateway.json 缺少合法 url"),
                        }
                    }
                }
                Err(err) => last_reason = format!("gateway.json 不是合法 JSON：{err}"),
            }
        }

        if Instant::now() >= deadline {
            return Err(format!(
                "等待网关就绪超时（{} 秒）：{last_reason}",
                GATEWAY_READY_TIMEOUT.as_secs()
            ));
        }
        std::thread::sleep(GATEWAY_POLL_INTERVAL);
    }
}

/// 终止自己启动的子进程：Windows 用 taskkill /PID <pid> /T /F（不经 shell）杀进程树，
/// 随后 child.kill()/wait() 兜底；非 Windows 直接 kill。
fn terminate_child(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// 退出清理：ExitRequested / Exit 可能先后触发，用 AtomicBool 保证只清理一次。
fn shutdown_gateway(state: &GatewayState) {
    if state.stopped.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut guard = match state.child.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(mut child) = guard.take() {
        terminate_child(&mut child);
    }
}

fn run() -> Result<(), String> {
    let context = tauri::generate_context!();
    let layout = resolve_layout(&context)?;
    reject_remote_config(&layout.data_dir)?;

    let state = Arc::new(GatewayState {
        stopped: AtomicBool::new(false),
        child: Mutex::new(None),
    });
    let state_for_setup = Arc::clone(&state);
    let state_for_run = Arc::clone(&state);
    let status = tray::Status::default();
    let status_for_setup = status.clone();

    // A20 单实例：插件在 Builder::build 里初始化，比下面的 setup 早。
    // 网关也因此只能在 setup 里拉——以前在 build 之前拉，第二次双击会先
    // 拉起第二个网关（它再试图拉 runtime、撞单实例锁死掉），gateway.json
    // 还被第二个实例覆盖，关掉第一个窗口时第二个就成了孤儿客户端。
    // 现在第二实例在 build 阶段就被插件拦下、把已有窗口聚焦出来，自己
    // 干净退出，网关和 runtime 全程只有一份。数据目录那把文件锁仍然在
    // 服务端，是第二道防线（CLI 拉起的服务端不归这个插件管）。
    let app = match tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(move |app| {
            // 失败一律打印清晰错误、清理已拉起的网关、以非零码退出，不用 panic 栈。
            let fail = |err: String| -> ! {
                eprintln!("NexusCore 启动失败：{err}");
                shutdown_gateway(&state_for_setup);
                std::process::exit(1);
            };
            // 仅用目录是否存在判断全新安装。已有数据或路径不可读时，等宿主读取主题偏好。
            let fresh = matches!(layout.data_dir.try_exists(), Ok(false));
            let mut child = match spawn_gateway(&layout) {
                Ok(child) => child,
                Err(err) => fail(err),
            };
            let child_pid = child.id();
            let (gateway_url, bootstrap_token) =
                match wait_for_gateway(&layout.data_dir, child_pid, &mut child) {
                    Ok(pair) => pair,
                    Err(err) => {
                        // 就绪失败时不能留下孤儿网关进程。
                        terminate_child(&mut child);
                        fail(err);
                    }
                };
            // 一次性引导：网关验完令牌就作废它、擦掉 gateway.json 里的那份，再 302 到 host.html。
            let final_url_text =
                format!("{gateway_url}/__desktop/bootstrap?token={bootstrap_token}");
            let final_url: tauri::Url = match final_url_text.parse() {
                Ok(url) => url,
                Err(err) => {
                    terminate_child(&mut child);
                    fail(format!("网关地址非法（{gateway_url}）：{err}"));
                }
            };
            match state_for_setup.child.lock() {
                Ok(mut guard) => *guard = Some(child),
                Err(poisoned) => *poisoned.into_inner() = Some(child),
            }
            // WebView2 用户数据放到 <dataDir>/webview（默认 ~/.nexuscore/webview），
            // 不污染 %LOCALAPPDATA%\com.NexusCore.desktop，卸载时随数据目录一并清理。
            #[cfg(not(target_os = "macos"))]
            let webview_data_dir = layout.data_dir.join("webview");
            #[cfg(not(target_os = "macos"))]
            if let Err(err) = fs::create_dir_all(&webview_data_dir) {
                fail(format!(
                    "无法创建 WebView 数据目录 {}：{err}",
                    webview_data_dir.display()
                ));
            }
            let origin = final_url.origin().ascii_serialization();
            let script = include_str!("tray.js").replace("GATEWAY_ORIGIN", &format!("{origin:?}"));
            let mut window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(final_url))
                    .on_page_load(move |win, page| {
                        if matches!(page.event(), tauri::webview::PageLoadEvent::Finished)
                            && win.app_handle().tray_by_id("status").is_some()
                        {
                            let _ = win.eval(&script);
                        }
                    })
                    .title("NexusCore · 枢核工作台")
                    .inner_size(1280.0, 820.0)
                    .min_inner_size(960.0, 640.0);
            // macOS WKWebView 不支持自定义 data_directory 目录路径（仅 Windows/Linux 生效）。
            #[cfg(not(target_os = "macos"))]
            {
                window = window.data_directory(webview_data_dir);
            }
            if fresh {
                window = window.initialization_script(include_str!("first-window.js"));
            }
            let window = window
                .build()
                .unwrap_or_else(|err| fail(format!("创建主窗口失败：{err}")));
            if std::env::args_os().any(|arg| arg == "--minimized") {
                let _ = window.minimize();
            }
            if let Err(err) = tray::mount(app.handle(), &window, &status_for_setup) {
                eprintln!("托盘不可用，关闭窗口将退出：{err}");
            }
            Ok(())
        })
        .build(context)
    {
        Ok(app) => app,
        Err(err) => {
            shutdown_gateway(&state_for_run);
            return Err(format!("创建 Tauri 应用失败：{err}"));
        }
    };

    let mut updated = Instant::now();
    app.run(move |handle, event| match event {
        RunEvent::MainEventsCleared if updated.elapsed() >= Duration::from_secs(5) => {
            updated = Instant::now();
            status.refresh(handle);
        }
        // 退出请求或最终退出：终止网关子进程（网关再终止自己拉起的 runtime）；其余事件忽略。
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            shutdown_gateway(&state_for_run);
        }
        _ => {}
    });
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("NexusCore 启动失败：{err}");
        std::process::exit(1);
    }
}
