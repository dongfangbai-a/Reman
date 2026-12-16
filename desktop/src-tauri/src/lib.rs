use serde::{Deserialize, Serialize};
use std::{
	collections::HashMap,
	env,
	fs::{self, OpenOptions},
	io::Write,
	path::{Path, PathBuf},
	process::{Child, Command, Stdio},
	sync::{
		atomic::{AtomicBool, Ordering},
		Arc, Mutex,
	},
	thread,
	time::{Duration, Instant},
};
use tauri::{
	menu::{Menu, MenuItem},
	tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
	webview::{DownloadEvent, PageLoadEvent, PermissionKind, PermissionResponse, WebviewWindowBuilder},
	AppHandle, Emitter, Manager, RunEvent, State, Url, WebviewUrl,
};
use tauri_plugin_updater::{Update, UpdaterExt};

#[cfg(windows)]
mod job {
	use std::ffi::c_void;
	use windows_sys::Win32::{
		Foundation::{CloseHandle, HANDLE},
		System::{
			JobObjects::{
				AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
				SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
				JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
			},
			Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
		},
	};

	pub struct Job {
		handle: HANDLE,
	}

	unsafe impl Send for Job {}
	unsafe impl Sync for Job {}

	impl Job {
		pub fn new() -> Option<Self> {
			let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
			if handle.is_null() {
				return None;
			}
			let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
			info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
			let ok = unsafe {
				SetInformationJobObject(
					handle,
					JobObjectExtendedLimitInformation,
					&info as *const _ as *const c_void,
					std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
				)
			};
			if ok == 0 {
				unsafe { CloseHandle(handle) };
				return None;
			}
			Some(Self { handle })
		}

		pub fn assign(&self, pid: u32) -> bool {
			let process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
			if process.is_null() {
				return false;
			}
			let ok = unsafe { AssignProcessToJobObject(self.handle, process) };
			unsafe { CloseHandle(process) };
			ok != 0
		}

		pub fn terminate(&self) {
			unsafe {
				TerminateJobObject(self.handle, 1);
			}
		}
	}

	impl Drop for Job {
		fn drop(&mut self) {
			unsafe { CloseHandle(self.handle) };
		}
	}
}

#[cfg(windows)]
use job::Job;

#[derive(Clone, Debug, Deserialize)]
struct RuntimeInfo {
	pid: u32,
	port: u16,
	token: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopDownloadStatus {
	state: String,
	name: String,
	path: Option<String>,
}

/** 下载开始时的文件名。Finished 失败时 WebView 不给路径，标题栏还要用它。 */
#[derive(Default)]
struct DownloadNames(Mutex<HashMap<String, String>>);

impl DownloadNames {
	fn remember(&self, url: &str, name: &str) {
		if let Ok(mut names) = self.0.lock() {
			names.insert(url.to_string(), name.to_string());
		}
	}

	fn take(&self, url: &str) -> Option<String> {
		self.0.lock().ok()?.remove(url)
	}
}

#[derive(Clone, Debug)]
struct StartupFailure {
	reason: &'static str,
	detail: String,
}

impl StartupFailure {
	fn new(reason: &'static str, detail: impl Into<String>) -> Self {
		Self { reason, detail: detail.into() }
	}
}

#[derive(Default)]
struct RuntimeState {
	child: Mutex<Option<Child>>,
	#[cfg(windows)]
	job: Mutex<Option<Job>>,
	stopping: AtomicBool,
	/** 正在运行的运行时：端口和 token。托盘里的「在浏览器中打开」用；没启动时是 None。 */
	runtime: Mutex<Option<RuntimeInfo>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateStatus {
	phase: String,
	version: Option<String>,
	current_version: Option<String>,
	notes: Option<String>,
	date: Option<String>,
	downloaded_bytes: u64,
	total_bytes: Option<u64>,
	file: Option<String>,
	error: Option<String>,
}

impl Default for UpdateStatus {
	fn default() -> Self {
		Self {
			phase: "idle".to_string(),
			version: None,
			current_version: None,
			notes: None,
			date: None,
			downloaded_bytes: 0,
			total_bytes: None,
			file: None,
			error: None,
		}
	}
}

#[derive(Default)]
struct UpdateState {
	status: Mutex<UpdateStatus>,
	update: Mutex<Option<Update>>,
}

pub fn run() {
	let started = Instant::now();
	let mut builder = tauri::Builder::default()
		.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| reveal(app)))
		.plugin(tauri_plugin_updater::Builder::new().build());

	builder = builder.setup(move |app| {
		log_startup(&format!("setup {}ms", started.elapsed().as_millis()));
		app.manage(RuntimeState::default());
		app.manage(UpdateState::default());
		// 先启动运行时，和下面的托盘、WebView2 窗口创建重叠；窗口创建好之前
		// open_runtime 会等它出现，不会丢掉导航。
		let app_handle = app.handle().clone();
		thread::spawn(move || launch_and_navigate(app_handle, started));
		setup_tray(app)?;
		create_main_window(app)?;
		setup_window(app);
		let update_handle = app.handle().clone();
		tauri::async_runtime::spawn(check_update(update_handle));
		Ok(())
	});

	builder
		.invoke_handler(tauri::generate_handler![
			get_update_state, check_for_updates, download_update, install_downloaded_update,
			open_log_directory, open_data_directory, open_downloads_directory, reveal_download,
		])
		.build(tauri::generate_context!())
		.expect("启动 Reman 桌面壳失败")
		.run(|app, event| {
			if matches!(event, RunEvent::Exit) {
				mark_stopping(app);
				stop_runtime(app);
			}
		});
}

async fn check_update(app: AppHandle) {
	if cfg!(debug_assertions) || self_test_enabled() {
		return;
	}
	if let Err(error) = check_updates(&app).await {
		log_startup(&format!("检查更新失败：{error}"));
	}
}

fn set_update_status(app: &AppHandle, status: UpdateStatus) {
	if let Ok(mut slot) = app.state::<UpdateState>().status.lock() {
		*slot = status.clone();
	}
	let _ = app.emit("update-state", status);
}

#[tauri::command]
fn get_update_state(state: State<'_, UpdateState>) -> UpdateStatus {
	state.status.lock().map(|status| status.clone()).unwrap_or_default()
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> Result<UpdateStatus, String> {
	check_updates(&app).await
}

async fn check_updates(app: &AppHandle) -> Result<UpdateStatus, String> {
	set_update_status(app, UpdateStatus {
		phase: "checking".to_string(),
		..UpdateStatus::default()
	});
	let updater = match app.updater() {
		Ok(updater) => updater,
		Err(error) => {
			let message = format!("更新器不可用：{error}");
			set_update_status(app, UpdateStatus {
				phase: "error".to_string(),
				error: Some(message.clone()),
				..UpdateStatus::default()
			});
			return Err(message);
		}
	};
	match updater.check().await {
		Ok(Some(update)) => {
			let status = UpdateStatus {
				phase: "available".to_string(),
				version: Some(update.version.clone()),
				current_version: Some(update.current_version.clone()),
				notes: update.body.clone(),
				date: update.date.clone().map(|date| date.to_string()),
				..UpdateStatus::default()
			};
			if let Ok(mut slot) = app.state::<UpdateState>().update.lock() {
				*slot = Some(update);
			}
			set_update_status(app, status.clone());
			log_startup(&format!("发现新版本 {}，等待用户确认更新", status.version.as_deref().unwrap_or("")));
			Ok(status)
		}
		Ok(None) => {
			let status = UpdateStatus {
				phase: "up-to-date".to_string(),
				..UpdateStatus::default()
			};
			if let Ok(mut slot) = app.state::<UpdateState>().update.lock() {
				*slot = None;
			}
			set_update_status(app, status.clone());
			log_startup("检查更新：已是最新版本");
			Ok(status)
		}
		Err(error) => {
			let message = format!("检查更新失败：{error}");
			set_update_status(app, UpdateStatus {
				phase: "error".to_string(),
				error: Some(message.clone()),
				..UpdateStatus::default()
			});
			Err(message)
		}
	}
}

#[tauri::command]
async fn download_update(app: AppHandle) -> Result<UpdateStatus, String> {
	let update = {
		let state = app.state::<UpdateState>();
		let slot = state.update.lock().map_err(|_| "更新状态锁已损坏".to_string())?;
		slot.clone().ok_or_else(|| "还没有可下载的更新".to_string())?
	};
	let version = update.version.clone();
	let current_version = update.current_version.clone();
	let notes = update.body.clone();
	let date = update.date.clone().map(|date| date.to_string());
	let file = update_file_path(&version)?;
	set_update_status(&app, UpdateStatus {
		phase: "downloading".to_string(),
		version: Some(version.clone()),
		current_version: Some(current_version.clone()),
		notes: notes.clone(),
		date: date.clone(),
		file: Some(file.display().to_string()),
		..UpdateStatus::default()
	});
	let app_for_progress = app.clone();
	let mut downloaded = 0u64;
	let mut total = None;
	let mut last_emit = Instant::now();
	let bytes = update
		.download(
			|chunk, content_length| {
				downloaded += chunk as u64;
				total = content_length.or(total);
				if last_emit.elapsed() >= Duration::from_millis(100) {
					last_emit = Instant::now();
					set_update_status(&app_for_progress, UpdateStatus {
						phase: "downloading".to_string(),
						version: Some(version.clone()),
						current_version: Some(current_version.clone()),
						notes: notes.clone(),
						date: date.clone(),
						downloaded_bytes: downloaded,
						total_bytes: total,
						file: Some(file.display().to_string()),
						..UpdateStatus::default()
					});
				}
			},
			|| {},
		)
		.await
		.map_err(|error| {
			let message = format!("下载更新失败：{error}");
			set_update_status(&app, UpdateStatus {
				phase: "error".to_string(),
				version: Some(version.clone()),
				current_version: Some(current_version.clone()),
				error: Some(message.clone()),
				..UpdateStatus::default()
			});
			message
		})?;
	fs::write(&file, &bytes).map_err(|error| {
		let message = format!("保存更新失败：{error}");
		set_update_status(&app, UpdateStatus {
			phase: "error".to_string(),
			version: Some(version.clone()),
			current_version: Some(current_version.clone()),
			error: Some(message.clone()),
			..UpdateStatus::default()
		});
		message
	})?;
	let status = UpdateStatus {
		phase: "downloaded".to_string(),
		version: Some(version),
		current_version: Some(current_version),
		notes,
		date,
		downloaded_bytes: bytes.len() as u64,
		total_bytes: total.or(Some(bytes.len() as u64)),
		file: Some(file.display().to_string()),
		error: None,
	};
	set_update_status(&app, status.clone());
	Ok(status)
}

/// 用户确认立即重启后调用：先把运行时停下，再安装已经下载、校验过的更新。
/// Windows 上 Update::install 启动安装器后会退出本进程，不会走到后面的成功返回。
#[tauri::command]
fn install_downloaded_update(app: AppHandle) -> Result<(), String> {
	let (update, file) = {
		let state = app.state::<UpdateState>();
		let status = state.status.lock().map_err(|_| "更新状态锁已损坏".to_string())?;
		if status.phase != "downloaded" {
			return Err("还没有下载好的更新".to_string());
		}
		let file = status.file.clone().ok_or_else(|| "不知道更新包存在哪里".to_string())?;
		let update = state.update.lock().map_err(|_| "更新状态锁已损坏".to_string())?
			.clone().ok_or_else(|| "更新信息已经失效，请重新检查更新".to_string())?;
		(update, PathBuf::from(file))
	};
	let bytes = fs::read(&file).map_err(|error| format!("读不到已下载的更新：{error}（{}）", file.display()))?;
	update.verify(&bytes).map_err(|error| format!("更新包校验失败：{error}"))?;

	let runtime_state = app.state::<RuntimeState>();
	runtime_state.stopping.store(true, Ordering::SeqCst);
	stop_runtime(&app);
	if let Err(error) = update.install(&bytes) {
		// 安装器没起来：把旧运行时重新拉起来，避免应用留在一个没有运行时的状态。
		runtime_state.stopping.store(false, Ordering::SeqCst);
		let app_handle = app.clone();
		thread::spawn(move || launch_and_navigate(app_handle, Instant::now()));
		return Err(format!("安装更新失败：{error}"));
	}
	Ok(())
}

fn update_file_path(version: &str) -> Result<PathBuf, String> {
	let directory = data_directory().join("updates");
	fs::create_dir_all(&directory).map_err(|error| format!("创建更新目录失败：{error}"))?;
	let safe = version.chars().map(|character| {
		if character.is_ascii_alphanumeric() || character == '.' || character == '-' || character == '_' {
			character
		} else {
			'_'
		}
	}).collect::<String>();
	Ok(directory.join(format!("Reman_{safe}_x64-setup.exe")))
}

/// 新窗口请求里可以交给系统默认浏览器打开的地址：只认 http 和 https；file:、javascript: 之类的协议不开。
#[cfg_attr(not(windows), allow(dead_code))]
fn external_link(url: &Url) -> Option<&str> {
	matches!(url.scheme(), "http" | "https").then(|| url.as_str())
}

/// 用系统默认浏览器打开外部链接。返回有没有打开成功（ShellExecuteW 返回值 > 32）；失败时写一行日志。
#[cfg(windows)]
fn open_with_system_browser(url: &Url) -> bool {
	use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};
	let Some(link) = external_link(url) else { return false };
	let operation: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
	let target: Vec<u16> = link.encode_utf16().chain(std::iter::once(0)).collect();
	let result = unsafe {
		ShellExecuteW(std::ptr::null_mut(), operation.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL)
	};
	// ShellExecuteW 的返回值大于 32 才算成功；失败时写一行日志，方便以后查是没调到还是系统拒绝打开。
	let succeeded = (result as isize) > 32;
	if !succeeded {
		log_startup(&format!("打开外部链接失败（返回 {}）：{link}", result as isize));
	}
	succeeded
}

#[cfg(not(windows))]
fn open_with_system_browser(_url: &Url) -> bool {
	false
}

/// WebView2 里通知权限默认算拒绝（`PermissionState.Default` 对通知就是拒绝），页面请求通知权限会直接拿到 denied，
/// 设置里打不开系统通知。只放行通知，其它权限保持 WebView2 默认行为。
fn permission_response(kind: PermissionKind) -> PermissionResponse {
	match kind {
		PermissionKind::Notifications => PermissionResponse::Allow,
		_ => PermissionResponse::Default,
	}
}

fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
	let download_names = Arc::new(DownloadNames::default());
	WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
		.title("Reman")
		.inner_size(1280.0, 860.0)
		.min_inner_size(900.0, 600.0)
		.center()
		.decorations(false)
		.visible(false)
		// 不用 Tauri 的拖放处理器：它会把 WebView2 的拖放目标换成自己的，页面收不到 HTML5 的 dragenter / dragover / drop，
		// 拖文件进输入框、拖成员分组、拖工作台标签都失效。不要改成窗口的 drag_and_drop(false)，那会连标题栏拖动一起关掉。
		// 关掉后 WebView2 自己接收外部拖放，文件或链接落在输入框以外可能触发浏览器的默认动作（打开文件、跳转），
		// 由网页端的 guardDesktopFileDrop 挡住。
		.disable_drag_drop_handler()
		// 网页里的外链（target="_blank" 或 window.open）在 WebView2 里是 NewWindowRequested。Tauri 的 OnNewWindow 默认是 Deny，
		// wry 没拿到处理函数就直接 SetHandled(true) 吞掉，点了没反应。改成用系统默认浏览器打开，壳里不再开新窗口。
		.on_new_window(|url, _features| {
			open_with_system_browser(&url);
			tauri::webview::NewWindowResponse::Deny
		})
		.on_permission_request(|_, kind| permission_response(kind))
		.on_download(move |webview, event| {
			match event {
				DownloadEvent::Requested { url, destination } => {
					let name = destination.file_name().and_then(|value| value.to_str()).unwrap_or("下载").to_string();
					download_names.remember(url.as_ref(), &name);
					let _ = webview.emit("desktop-download", DesktopDownloadStatus {
						state: "downloading".to_string(), name, path: None,
					});
				}
				DownloadEvent::Finished { url, path, success } => {
					let name = download_names.take(url.as_ref())
						.or_else(|| path.as_ref().and_then(|value| value.file_name()).and_then(|value| value.to_str()).map(|value| value.to_string()))
						.unwrap_or_else(|| "下载".to_string());
					let _ = webview.emit("desktop-download", DesktopDownloadStatus {
						state: if success { "downloaded" } else { "failed" }.to_string(),
						name,
						path: path.as_ref().map(|value| value.display().to_string()),
					});
				}
				_ => {}
			}
			true
		})
		.on_page_load(|window, payload| {
			// 窗口先隐藏加载运行时页面，加载完成后再显示。避免用户看到启动占位页。
			if payload.event() == PageLoadEvent::Finished
				&& payload.url().scheme() == "http"
				&& payload.url().host_str() == Some("127.0.0.1")
			{
				let _ = window.show();
				let _ = window.set_focus();
			}
		})
		.build()?;
	Ok(())
}

fn setup_window(app: &tauri::App) {
	let Some(window) = app.get_webview_window("main") else { return };
	let window_handle = window.clone();
	window.on_window_event(move |event| {
		if let tauri::WindowEvent::CloseRequested { api, .. } = event {
			api.prevent_close();
			let _ = window_handle.hide();
		}
	});
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
	let open = MenuItem::with_id(app, "open", "打开 Reman", true, None::<&str>)?;
	let browser = MenuItem::with_id(app, "browser", "在浏览器中打开", true, None::<&str>)?;
	let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
	let menu = Menu::with_items(app, &[&open, &browser, &quit_item])?;

	let mut tray = TrayIconBuilder::with_id("reman-tray")
		.menu(&menu)
		.show_menu_on_left_click(false)
		.on_menu_event(|app, event| match event.id().as_ref() {
			"open" => reveal(app),
			"browser" => open_in_browser(app),
			"quit" => quit(app),
			_ => {}
		})
		.on_tray_icon_event(|tray, event| {
			if let TrayIconEvent::Click {
				button: MouseButton::Left,
				button_state: MouseButtonState::Up,
				..
			} = event
			{
				reveal(tray.app_handle());
			}
		});
	if let Some(icon) = app.default_window_icon() {
		tray = tray.icon(icon.clone());
	}
	tray.build(app)?;
	Ok(())
}

fn reveal(app: &AppHandle) {
	if let Some(window) = app.get_webview_window("main") {
		let _ = window.unminimize();
		let _ = window.show();
		let _ = window.set_focus();
	}
}

/// 运行时页面的地址：带端口和 token。主窗口导航和托盘的「在浏览器中打开」用同一个地址。
fn runtime_url(runtime: &RuntimeInfo) -> String {
	format!("http://127.0.0.1:{}/#token={}", runtime.port, runtime.token)
}

/// 托盘「在浏览器中打开」：把和主窗口同一个地址交给系统默认浏览器。令牌是可复用的，网页端会拿它换成 Cookie，
/// 浏览器里的页面和桌面壳里的页面可以同时连同一个运行时。运行时没启动时只记一行日志。
fn open_in_browser(app: &AppHandle) {
	let runtime = app.state::<RuntimeState>().runtime.lock().ok().and_then(|slot| slot.clone());
	let Some(runtime) = runtime else {
		log_startup("在浏览器中打开：运行时还没启动");
		return;
	};
	match Url::parse(&runtime_url(&runtime)) {
		Ok(url) => {
			if open_with_system_browser(&url) {
				log_startup(&format!("在浏览器中打开：端口 {}", runtime.port));
			} else {
				log_startup(&format!("在浏览器中打开失败：端口 {}", runtime.port));
			}
		}
		Err(error) => log_startup(&format!("在浏览器中打开失败：地址有误：{error}")),
	}
}

fn quit(app: &AppHandle) {
	mark_stopping(app);
	stop_runtime(app);
	app.exit(0);
}

fn mark_stopping(app: &AppHandle) {
	app.state::<RuntimeState>()
		.stopping
		.store(true, Ordering::SeqCst);
}

fn launch_and_navigate(app: AppHandle, started: Instant) {
	log_startup(&format!("launch {}ms: start runtime", started.elapsed().as_millis()));
	// 桌面版使用系统分配的空闲端口，避免先试 6001 失败再重试。
	match start_runtime(&app, 0) {
		Ok(runtime) => {
			log_startup(&format!("ready {}ms: port {}", started.elapsed().as_millis(), runtime.port));
			if self_test_enabled() {
				self_test_report(&app, true, "ok", Some(&runtime));
				return;
			}
			open_runtime(&app, runtime, started);
		}
		Err(error) => {
			let failure = classify_startup_failure(error);
			if self_test_enabled() {
				self_test_report(&app, false, &failure.detail, None);
			} else {
				report_error(&app, &failure);
			}
		}
	}
}

fn self_test_enabled() -> bool {
	env::var_os("REMAN_DESKTOP_SELF_TEST").is_some()
}

fn self_test_report(app: &AppHandle, ok: bool, message: &str, runtime: Option<&RuntimeInfo>) {
	let path = data_directory().join("desktop-self-test.json");
	let payload = serde_json::json!({
		"ok": ok,
		"message": message,
		"port": runtime.map(|runtime| runtime.port),
		"pid": runtime.map(|runtime| runtime.pid),
	});
	if let Some(parent) = path.parent() {
		let _ = fs::create_dir_all(parent);
	}
	let _ = fs::write(&path, payload.to_string());
	stop_runtime(app);
	app.exit(if ok { 0 } else { 1 });
}

fn open_runtime(app: &AppHandle, runtime: RuntimeInfo, started: Instant) {
	let url = runtime_url(&runtime);
	match Url::parse(&url) {
		Ok(url) => {
			let Some(window) = wait_for_window(app) else {
				report_error(app, &StartupFailure::new("无法打开页面", "找不到主窗口"));
				return;
			};
			if let Err(error) = window.navigate(url) {
				report_error(app, &StartupFailure::new("无法打开页面", format!("打开 Reman 页面失败：{error}")));
				return;
			}
			log_startup(&format!("navigate requested {}ms", started.elapsed().as_millis()));
		}
		Err(error) => report_error(app, &StartupFailure::new("无法打开页面", format!("运行时地址有误：{error}"))),
	}
}

/// 运行时可能比窗口先准备好；等窗口创建出来再导航。
fn wait_for_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
	for _ in 0..100 {
		if let Some(window) = app.get_webview_window("main") {
			return Some(window);
		}
		thread::sleep(Duration::from_millis(10));
	}
	None
}

fn start_runtime(app: &AppHandle, port: u16) -> Result<RuntimeInfo, String> {
	if app.state::<RuntimeState>().stopping.load(Ordering::SeqCst) {
		return Err("应用正在退出".to_string());
	}
	let runtime_dir = runtime_directory(app)?;
	let node = runtime_dir.join("node.exe");
	let bundled = runtime_dir.join("src").join("main.bundle.mjs");
	let main = if bundled.exists() { bundled } else { runtime_dir.join("src").join("main.ts") };
	if !node.exists() {
		return Err(format!("找不到内置 Node：{}", node.display()));
	}
	if !main.exists() {
		return Err(format!("找不到运行时入口：{}", main.display()));
	}

	let data_dir = data_directory();
	fs::create_dir_all(&data_dir).map_err(|error| format!("创建数据目录失败：{error}"))?;
	let log_path = log_path();
	if let Some(parent) = log_path.parent() {
		fs::create_dir_all(parent).map_err(|error| format!("创建日志目录失败：{error}"))?;
	}
	let log = OpenOptions::new()
		.create(true)
		.append(true)
		.open(&log_path)
		.map_err(|error| format!("打开桌面日志失败：{error}"))?;
	let log_err = log
		.try_clone()
		.map_err(|error| format!("打开桌面日志失败：{error}"))?;

	let compile_cache = data_dir.join("node-compile-cache");
	let _ = fs::create_dir_all(&compile_cache);
	let mut command = Command::new(&node);
	command
		.env("REMAN_RUNTIME_ROOT", &runtime_dir)
		.env("REMAN_DESKTOP", "1")
		.env("NODE_COMPILE_CACHE", &compile_cache)
		.arg("--disable-warning=ExperimentalWarning")
		.arg(&main)
		.arg("--data-dir")
		.arg(&data_dir)
		.arg("--port")
		.arg(port.to_string())
		.current_dir(&runtime_dir)
		.stdout(Stdio::from(log))
		.stderr(Stdio::from(log_err));
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt;
		command.creation_flags(0x0800_0000);
	}

	let state = app.state::<RuntimeState>();
	if let Ok(mut runtime_slot) = state.runtime.lock() {
		*runtime_slot = None;
	}
	let mut slot = state.child.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
	if let Some(mut old) = slot.take() {
		let _ = old.kill();
		let _ = old.wait();
	}
	#[cfg(windows)]
	if let Ok(mut job_slot) = state.job.lock() {
		if let Some(job) = job_slot.take() {
			job.terminate();
		}
	}
	#[cfg(windows)]
	let job = Job::new();
	let mut child = command
		.spawn()
		.map_err(|error| format!("启动运行时失败：{error}"))?;
	let pid = child.id();
	if state.stopping.load(Ordering::SeqCst) {
		let _ = child.kill();
		let _ = child.wait();
		return Err("应用正在退出".to_string());
	}
	*slot = Some(child);
	#[cfg(windows)]
	let job = job.filter(|job| job.assign(pid));
	#[cfg(windows)]
	{
		let mut job_slot = state.job.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		*job_slot = job;
	}
	drop(slot);

	let info = wait_for_runtime(app, pid, &data_dir)?;
	if let Ok(mut runtime_slot) = state.runtime.lock() {
		*runtime_slot = Some(info.clone());
	}
	Ok(info)
}

fn wait_for_runtime(
	app: &AppHandle,
	pid: u32,
	data_dir: &Path,
) -> Result<RuntimeInfo, String> {
	let connection = data_dir.join("runtime.json");
	let deadline = Instant::now() + Duration::from_secs(30);
	loop {
		if let Ok(text) = fs::read_to_string(&connection) {
			if let Ok(info) = serde_json::from_str::<RuntimeInfo>(&text) {
				if info.pid == pid {
					return Ok(info);
				}
			}
		}
		let exited = {
			let state = app.state::<RuntimeState>();
			let mut slot = state.child.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
			slot.as_mut().and_then(|child| child.try_wait().ok().flatten())
		};
		if let Some(status) = exited {
			return Err(format!("运行时启动后立即退出（{}）", status));
		}
		if Instant::now() >= deadline {
			return Err("运行时 30 秒内没有启动完成".to_string());
		}
		thread::sleep(Duration::from_millis(25));
	}
}

fn stop_runtime(app: &AppHandle) {
	let state = app.state::<RuntimeState>();
	if let Ok(mut slot) = state.runtime.lock() {
		*slot = None;
	}
	if let Ok(mut slot) = state.child.lock() {
		if let Some(mut child) = slot.take() {
			let _ = child.kill();
			let _ = child.wait();
		}
	};
	#[cfg(windows)]
	if let Ok(mut slot) = state.job.lock() {
		if let Some(job) = slot.take() {
			job.terminate();
		}
	};
}

fn classify_startup_failure(detail: String) -> StartupFailure {
	let reason = if detail.starts_with("运行时启动后立即退出") {
		"上次 Reman 可能未完全退出"
	} else if detail.starts_with("运行时 30 秒内没有启动完成") {
		"初始化失败"
	} else if detail.starts_with("找不到内置 Node")
		|| detail.starts_with("找不到运行时入口")
		|| detail.starts_with("找不到安装资源目录")
		|| detail.starts_with("安装目录里找不到运行时")
	{
		"安装文件不完整，请重新安装。"
	} else if detail.starts_with("创建数据目录失败") {
		"数据目录不可用"
	} else if detail.starts_with("创建日志目录失败") || detail.starts_with("打开桌面日志失败") {
		"日志文件不可写"
	} else {
		"未知错误"
	};
	StartupFailure::new(reason, detail)
}

fn report_error(app: &AppHandle, failure: &StartupFailure) {
	// 原始错误只进日志；页面上只显示可读的原因。
	log_startup(&format!("启动失败：{}", failure.detail));
	eprintln!("{}", failure.detail);
	let Some(window) = wait_for_window(app) else { return };
	let reason = serde_json::to_string(failure.reason).unwrap_or_else(|_| "\"未知错误\"".to_string());
	let log_path_json = serde_json::to_string(&log_path().display().to_string()).unwrap_or_else(|_| "\"\"".to_string());
	let _ = window.eval(format!(
		"if (window.__remanError) window.__remanError({reason}, {log_path_json}); else document.body.innerText = {reason};"
	));
	let _ = window.show();
	let _ = window.set_focus();
}

fn runtime_directory(app: &AppHandle) -> Result<PathBuf, String> {
	if let Some(path) = env::var_os("REMAN_DESKTOP_RUNTIME_DIR") {
		return Ok(PathBuf::from(path));
	}
	let resource = plain_path(
		app.path()
			.resource_dir()
			.map_err(|error| format!("找不到安装资源目录：{error}"))?,
	);
	for candidate in [resource.join("runtime"), resource.join("resources").join("runtime")] {
		if candidate.join("node.exe").exists() {
			return Ok(candidate);
		}
	}
	Err(format!("安装目录里找不到运行时：{}", resource.display()))
}

fn plain_path(path: PathBuf) -> PathBuf {
	let text = path.to_string_lossy().into_owned();
	if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
		return PathBuf::from(format!(r"\\{rest}"));
	}
	match text.strip_prefix(r"\\?\") {
		Some(rest) => PathBuf::from(rest),
		None => path,
	}
}

fn data_directory() -> PathBuf {
	if let Some(path) = env::var_os("REMAN_DESKTOP_DATA_DIR") {
		return PathBuf::from(path);
	}
	if let Some(path) = env::var_os("LOCALAPPDATA") {
		return PathBuf::from(path).join("Reman");
	}
	env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join("Reman")
}

fn log_path() -> PathBuf {
	data_directory().join("logs").join("desktop.log")
}

fn log_startup(message: &str) {
	let path = log_path();
	if let Some(parent) = path.parent() {
		let _ = fs::create_dir_all(parent);
	}
	if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
		let _ = writeln!(file, "[desktop] {message}");
	}
}

fn downloads_directory(app: &AppHandle) -> Result<PathBuf, String> {
	let path = app.path().download_dir().map_err(|error| format!("找不到下载目录：{error}"))?;
	fs::create_dir_all(&path).map_err(|error| format!("创建下载目录失败：{error}"))?;
	Ok(path)
}

#[tauri::command]
fn open_downloads_directory(app: AppHandle) -> Result<(), String> {
	let path = downloads_directory(&app)?;
	Command::new("explorer.exe")
		.arg(path)
		.spawn()
		.map_err(|error| format!("打开下载目录失败：{error}"))?;
	Ok(())
}

#[tauri::command]
fn reveal_download(app: AppHandle, path: String) -> Result<(), String> {
	let directory = downloads_directory(&app)?;
	let directory = fs::canonicalize(&directory).map_err(|error| format!("下载目录不可用：{error}"))?;
	let original = PathBuf::from(&path);
	let target = fs::canonicalize(&original).map_err(|error| format!("下载的文件不存在：{error}"))?;
	if !target.starts_with(&directory) {
		return Err("只能打开下载目录里的文件".to_string());
	}
	// canonicalize 在 Windows 上会带 \\?\ 前缀，Explorer 的 /select 不认；判断用 canonical，传原路径。
	Command::new("explorer.exe")
		.arg("/select,")
		.arg(original)
		.spawn()
		.map_err(|error| format!("打开下载目录失败：{error}"))?;
	Ok(())
}

fn open_logs() {
	let path = data_directory().join("logs");
	let _ = fs::create_dir_all(&path);
	let _ = Command::new("explorer.exe").arg(path).spawn();
}

#[tauri::command]
fn open_log_directory() {
	open_logs();
}

#[tauri::command]
fn open_data_directory() {
	let path = data_directory();
	let _ = fs::create_dir_all(&path);
	let _ = Command::new("explorer.exe").arg(path).spawn();
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn download_names_keep_the_name_for_a_failed_download() {
		let names = DownloadNames::default();
		names.remember("https://example.test/a.txt", "a.txt");
		assert_eq!(names.take("https://example.test/a.txt").as_deref(), Some("a.txt"));
		assert_eq!(names.take("https://example.test/a.txt"), None);
	}

	#[test]
	fn download_status_serializes_nullable_fields_as_null() {
		let value = serde_json::to_value(DesktopDownloadStatus {
			state: "failed".to_string(), name: "a.txt".to_string(), path: None,
		}).unwrap();
		assert_eq!(value["path"], serde_json::Value::Null);
	}

	#[test]
	fn new_window_links_only_open_http_and_https() {
		assert!(external_link(&Url::parse("https://github.com/dongfangbai-a/Reman/pull/40").unwrap()).is_some());
		assert!(external_link(&Url::parse("http://127.0.0.1:6001/").unwrap()).is_some());
		assert!(external_link(&Url::parse("HTTPS://EXAMPLE.COM/Path").unwrap()).is_some());
		assert!(external_link(&Url::parse("file:///C:/Windows/win.ini").unwrap()).is_none());
		assert!(external_link(&Url::parse("javascript:alert(1)").unwrap()).is_none());
		assert!(external_link(&Url::parse("mailto:someone@example.com").unwrap()).is_none());
		assert!(external_link(&Url::parse("about:blank").unwrap()).is_none());
	}

	#[test]
	fn permission_request_allows_only_notifications() {
		assert_eq!(permission_response(PermissionKind::Notifications), PermissionResponse::Allow);
		assert_eq!(permission_response(PermissionKind::Camera), PermissionResponse::Default);
		assert_eq!(permission_response(PermissionKind::Microphone), PermissionResponse::Default);
		assert_eq!(permission_response(PermissionKind::ClipboardRead), PermissionResponse::Default);
	}

	#[test]
	fn runtime_url_points_at_the_local_runtime_with_token() {
		let runtime = RuntimeInfo { pid: 1, port: 57550, token: "abc-123".to_string() };
		assert_eq!(runtime_url(&runtime), "http://127.0.0.1:57550/#token=abc-123");
		// 真实的 token 是 base64url，里面可能带 - 和 _：用 Url 解析再取 fragment，原样回来。
		let runtime = RuntimeInfo { pid: 1, port: 57550, token: "AbC-9_xY".to_string() };
		assert_eq!(Url::parse(&runtime_url(&runtime)).unwrap().fragment(), Some("token=AbC-9_xY"));
	}
}
