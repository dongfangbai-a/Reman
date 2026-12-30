use serde::{Deserialize, Serialize};
use std::{
	collections::HashMap,
	env,
	fs::{self, OpenOptions},
	io::{BufRead, BufReader, Write},
	net::TcpListener,
	path::{Path, PathBuf},
	process::{Child, Command, Stdio},
	sync::{
		atomic::{AtomicBool, Ordering},
		Arc, Mutex,
	},
	thread,
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
	menu::{Menu, MenuItem, PredefinedMenuItem},
	tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
	webview::{DownloadEvent, PageLoadEvent, PermissionKind, PermissionResponse, WebviewWindowBuilder},
	AppHandle, Emitter, Manager, RunEvent, State, Url, WebviewUrl, WindowEvent, Wry,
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

/** 同时运行的运行时实例上限（含默认运行时）。 */
const MAX_RUNNING_RUNTIMES: usize = 5;
/** 默认运行时实例的固定 ID。 */
const DEFAULT_INSTANCE_ID: &str = "default";

#[derive(Clone, Debug, Deserialize)]
struct RuntimeInfo {
	pid: u32,
	port: u16,
	token: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeConfigEntry {
	id: String,
	name: String,
	data_dir: String,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	port: Option<u16>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeConfigFile {
	#[serde(default)]
	instances: Vec<RuntimeConfigEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInput {
	name: String,
	data_dir: String,
	#[serde(default)]
	port: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum RuntimeStatus {
	Stopped,
	Starting,
	Stopping,
	Running,
	Failed,
}

struct RuntimeEntry {
	config: RuntimeConfigEntry,
	is_default: bool,
	status: RuntimeStatus,
	stop_cleanup_in_progress: bool,
	error: Option<String>,
	info: Option<RuntimeInfo>,
	child: Option<Child>,
	#[cfg(windows)]
	job: Option<Job>,
}

impl RuntimeEntry {
	fn new(config: RuntimeConfigEntry, is_default: bool) -> Self {
		Self {
			config,
			is_default,
			status: RuntimeStatus::Stopped,
			stop_cleanup_in_progress: false,
			error: None,
			info: None,
			child: None,
			#[cfg(windows)]
			job: None,
		}
	}
}

/** 给网页端看的实例状态。 */
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeView {
	id: String,
	name: String,
	data_dir: String,
	port: Option<u16>,
	is_default: bool,
	active: bool,
	status: RuntimeStatus,
	runtime_port: Option<u16>,
	pid: Option<u32>,
	error: Option<String>,
}

/** 桌面壳管理的所有运行时：默认运行时永远排在第一个，其余从配置里读。 */
struct RuntimeState {
	entries: Mutex<Vec<RuntimeEntry>>,
	active: Mutex<String>,
	stopping: AtomicBool,
	/// 主窗口现在有没有焦点：当前活动实例的桌面通知在聚焦时不弹（页面里已经实时显示）。
	main_focused: AtomicBool,
	/// 已连上通知流的实例：运行时 ID -> 进程 PID（PID 变了要重新连）。
	notification_subscribers: Mutex<HashMap<String, u32>>,
	/// 每个实例通知流已收到的位置：只在同一个 PID 内有效；PID 变或实例停止时清掉。
	notification_cursors: Mutex<HashMap<String, NotificationCursor>>,
}

#[derive(Clone, Copy)]
struct NotificationCursor {
	pid: u32,
	last_id: u64,
}

impl RuntimeState {
	fn load() -> Self {
		let mut entries = vec![RuntimeEntry::new(default_instance_config(), true)];
		match fs::read_to_string(runtime_config_path()) {
			Ok(text) => match serde_json::from_str::<RuntimeConfigFile>(&text) {
				Ok(file) => {
					for mut config in file.instances {
						let input = RuntimeInput { name: config.name.clone(), data_dir: config.data_dir.clone(), port: config.port };
						match validate_runtime_input(&entries, None, &input) {
							Ok((name, data_dir, port)) => {
								config.name = name;
								config.data_dir = data_dir;
								config.port = port;
								if !valid_instance_id(&config.id) || entries.iter().any(|entry| entry.config.id == config.id) {
									config.id = next_instance_id(&entries);
								}
								entries.push(RuntimeEntry::new(config, false));
							}
							Err(error) => log_startup(&format!("忽略运行时配置「{}」：{error}", config.name)),
						}
					}
				}
				Err(error) => log_startup(&format!("读取运行时配置失败：{error}")),
			},
			Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
			Err(error) => log_startup(&format!("读取运行时配置失败：{error}")),
		}
		Self {
			entries: Mutex::new(entries),
			active: Mutex::new(DEFAULT_INSTANCE_ID.to_string()),
			stopping: AtomicBool::new(false),
			main_focused: AtomicBool::new(true),
			notification_subscribers: Mutex::new(HashMap::new()),
			notification_cursors: Mutex::new(HashMap::new()),
		}
	}
}

fn default_instance_config() -> RuntimeConfigEntry {
	RuntimeConfigEntry {
		id: DEFAULT_INSTANCE_ID.to_string(),
		name: "默认".to_string(),
		data_dir: data_directory().display().to_string(),
		port: None,
	}
}

fn runtime_config_path() -> PathBuf {
	data_directory().join("desktop").join("runtimes.json")
}

fn valid_instance_id(id: &str) -> bool {
	!id.is_empty() && id != DEFAULT_INSTANCE_ID && id.chars().all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_')
}

fn next_instance_id(entries: &[RuntimeEntry]) -> String {
	let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_nanos()).unwrap_or(0);
	let mut id = format!("rt-{nanos:x}");
	let mut suffix = 1;
	while entries.iter().any(|entry| entry.config.id == id) {
		id = format!("rt-{nanos:x}-{suffix}");
		suffix += 1;
	}
	id
}

/** 比较数据目录用：分隔符统一、不分大小写、去掉末尾斜杠。 */
fn normalize_data_dir_key(path: &Path) -> String {
	let text = path.to_string_lossy().replace('/', "\\").to_lowercase();
	let trimmed = text.trim_end_matches('\\');
	if trimmed.is_empty() { text } else { trimmed.to_string() }
}

/** 校验并整理用户填的实例配置；editing_id 是正在编辑的实例（比较重复时跳过自己）。 */
fn validate_runtime_input(entries: &[RuntimeEntry], editing_id: Option<&str>, input: &RuntimeInput) -> Result<(String, String, Option<u16>), String> {
	let name = input.name.trim();
	if name.is_empty() {
		return Err("请填写实例名称".to_string());
	}
	if name.chars().count() > 30 {
		return Err("实例名称不能超过 30 个字".to_string());
	}
	let data_dir = input.data_dir.trim();
	if data_dir.is_empty() {
		return Err("请填写数据目录".to_string());
	}
	if data_dir.starts_with("\\\\") || data_dir.starts_with("//") {
		return Err("数据目录只支持本机磁盘路径（不支持网络路径或设备路径）".to_string());
	}
	let path = Path::new(data_dir);
	if !path.is_absolute() {
		return Err("数据目录必须是绝对路径，例如 D:\\Reman 演示".to_string());
	}
	let key = normalize_data_dir_key(path);
	if key == normalize_data_dir_key(&data_directory()) {
		return Err("不能使用默认运行时的数据目录".to_string());
	}
	for entry in entries {
		if Some(entry.config.id.as_str()) == editing_id {
			continue;
		}
		if normalize_data_dir_key(Path::new(&entry.config.data_dir)) == key {
			return Err(format!("该数据目录已被「{}」使用", entry.config.name));
		}
	}
	let port = match input.port {
		Some(0) => None,
		Some(port) if port < 1024 => return Err("端口应在 1024–65535 之间，留空表示自动".to_string()),
		other => other,
	};
	if let Some(port) = port {
		for entry in entries {
			if Some(entry.config.id.as_str()) == editing_id {
				continue;
			}
			if entry.config.port == Some(port) {
				return Err(format!("端口 {port} 已被「{}」使用", entry.config.name));
			}
		}
	}
	Ok((name.to_string(), data_dir.to_string(), port))
}

fn save_runtime_config(entries: &[RuntimeEntry]) -> Result<(), String> {
	let file = RuntimeConfigFile {
		instances: entries.iter().filter(|entry| !entry.is_default).map(|entry| entry.config.clone()).collect(),
	};
	let path = runtime_config_path();
	if let Some(parent) = path.parent() {
		fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
	}
	let text = serde_json::to_string_pretty(&file).map_err(|error| format!("保存运行时配置失败：{error}"))?;
	let temporary = path.with_extension("json.tmp");
	fs::write(&temporary, format!("{text}\n")).map_err(|error| format!("保存运行时配置失败：{error}"))?;
	if let Err(error) = fs::rename(&temporary, &path) {
		let _ = fs::remove_file(&temporary);
		return Err(format!("保存运行时配置失败：{error}"));
	}
	Ok(())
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
	/// 手动检查和定时检查互斥，避免两次检查同时跑、互相覆盖结果。
	check_lock: tokio::sync::Mutex<()>,
}

/// 桌面端一直开着时，每隔这么久再检查一次更新。
const UPDATE_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);

// 更新插件为 reqwest 启用 rustls-no-provider，但只在检查更新时安装 ring。
// 即使是本地 HTTP，通知客户端也会构建 TLS 配置，必须先于后台线程完成初始化。
fn init_tls_provider() {
	// 沿用更新插件的 ring。rustls 0.23.48 起因它不支持后量子算法而标记弃用。
	#[allow(deprecated)]
	let _ = rustls::crypto::ring::default_provider().install_default();
}

pub fn run() {
	let started = Instant::now();
	init_tls_provider();
	let mut builder = tauri::Builder::default()
		.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| handle_single_instance(app, &args)))
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_updater::Builder::new().build());

	builder = builder.setup(move |app| {
		log_startup(&format!("setup {}ms", started.elapsed().as_millis()));
		app.manage(RuntimeState::load());
		app.manage(UpdateState::default());
		// 先启动默认运行时，和下面的托盘、WebView2 窗口创建重叠；窗口创建好之前
		// open_runtime 会等它出现，不会丢掉导航。
		let app_handle = app.handle().clone();
		thread::spawn(move || launch_and_navigate(app_handle, started));
		let monitor_handle = app.handle().clone();
		thread::spawn(move || monitor_runtimes(monitor_handle));
		setup_tray(app)?;
		create_main_window(app)?;
		setup_window(app);
		let update_handle = app.handle().clone();
		tauri::async_runtime::spawn(async move {
			if cfg!(debug_assertions) || self_test_enabled() {
				return;
			}
			check_update(update_handle.clone()).await;
			loop {
				tokio::time::sleep(UPDATE_CHECK_INTERVAL).await;
				periodic_update_check(&update_handle).await;
			}
		});
		Ok(())
	});

	builder
		.invoke_handler(tauri::generate_handler![
			get_update_state, check_for_updates, download_update, install_downloaded_update,
			open_log_directory, open_data_directory, open_downloads_directory, reveal_download,
			list_runtimes, add_runtime, update_runtime, remove_runtime, start_runtime, stop_runtime,
			switch_runtime, start_and_switch_runtime, open_runtime_in_browser,
		])
		.build(tauri::generate_context!())
		.expect("启动 Reman 桌面壳失败")
		.run(|app, event| {
			if matches!(event, RunEvent::Exit) {
				mark_stopping(app);
				stop_all_runtimes(app);
			}
		});
}

async fn check_update(app: AppHandle) {
	if cfg!(debug_assertions) || self_test_enabled() {
		return;
	}
	let state = app.state::<UpdateState>();
	let _checking = state.check_lock.lock().await;
	if let Err(error) = check_updates(&app).await {
		log_startup(&format!("检查更新失败：{error}"));
	}
}

fn available_status(update: &Update) -> UpdateStatus {
	UpdateStatus {
		phase: "available".to_string(),
		version: Some(update.version.clone()),
		current_version: Some(update.current_version.clone()),
		notes: update.body.clone(),
		date: update.date.clone().map(|date| date.to_string()),
		..UpdateStatus::default()
	}
}

/// 定时检查更新：不先切到「正在检查」，结果和当前状态一样时不发事件；
/// 失败只记日志，不把界面上的状态改成「更新失败」。
async fn periodic_update_check(app: &AppHandle) {
	if cfg!(debug_assertions) || self_test_enabled() {
		return;
	}
	let state = app.state::<UpdateState>();
	// 手动检查还在跑时跳过，等下一个周期。
	let Ok(_checking) = state.check_lock.try_lock() else { return };
	// 正在检查、正在下载或已经下载好等重启时跳过：不要冲掉进度或已有的结果。
	let busy = state.status.lock().map(|status| matches!(status.phase.as_str(), "checking" | "downloading" | "downloaded")).unwrap_or(true);
	if busy {
		return;
	}
	let updater = match app.updater() {
		Ok(updater) => updater,
		Err(error) => {
			log_startup(&format!("定时检查更新失败：更新器不可用：{error}"));
			return;
		}
	};
	match updater.check().await {
		Ok(Some(update)) => {
			let next = available_status(&update);
			let changed = match state.status.lock() {
				Ok(slot) => {
					if matches!(slot.phase.as_str(), "downloading" | "downloaded") {
						return;
					}
					!(slot.phase == next.phase && slot.version == next.version)
				}
				Err(_) => return,
			};
			if !changed {
				return;
			}
			// 和 check_updates 一样先写 update 再写 status，别让界面读到新 status、旧 update。
			if let Ok(mut slot) = state.update.lock() {
				*slot = Some(update);
			}
			set_update_status(app, next.clone());
			log_startup(&format!("发现新版本 {}，等待用户确认更新", next.version.as_deref().unwrap_or("")));
		}
		Ok(None) => {
			let next = UpdateStatus {
				phase: "up-to-date".to_string(),
				..UpdateStatus::default()
			};
			let changed = match state.status.lock() {
				Ok(slot) => {
					if matches!(slot.phase.as_str(), "downloading" | "downloaded") {
						return;
					}
					slot.phase != next.phase
				}
				Err(_) => return,
			};
			if !changed {
				return;
			}
			if let Ok(mut slot) = state.update.lock() {
				*slot = None;
			}
			set_update_status(app, next);
			log_startup("检查更新：已是最新版本");
		}
		Err(error) => {
			log_startup(&format!("定时检查更新失败：{error}"));
		}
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
	let state = app.state::<UpdateState>();
	let _checking = state.check_lock.lock().await;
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
			let status = available_status(&update);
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
	let state = app.state::<UpdateState>();
	// 读 update、算路径、切到 downloading 这一段和定时检查互斥：否则定时检查可能在这中间
	// 把状态改成新版本或已是最新，并替换掉 state.update。网络下载本身不占这把锁，
	// 定时检查会看到 downloading 而跳过。
	let checking = state.check_lock.lock().await;
	let update = {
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
	drop(checking);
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
async fn install_downloaded_update(app: AppHandle) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || install_update_and_stop_runtimes(app))
		.await.map_err(|error| format!("安装更新失败：{error}"))?
}

fn install_update_and_stop_runtimes(app: AppHandle) -> Result<(), String> {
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
	stop_all_runtimes(&app);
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

#[cfg(windows)]
fn show_message_box(title: &str, message: &str) {
	use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};
	let title: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
	let message: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
	unsafe {
		MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), MB_OK | MB_ICONWARNING);
	}
}

#[cfg(not(windows))]
fn show_message_box(title: &str, message: &str) {
	log_startup(&format!("{title}：{message}"));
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
				focus_window(&window);
			}
		})
		.build()?;
	Ok(())
}

fn setup_window(app: &tauri::App) {
	let Some(window) = app.get_webview_window("main") else { return };
	let window_handle = window.clone();
	let focus_handle = app.handle().clone();
	window.on_window_event(move |event| match event {
		WindowEvent::CloseRequested { api, .. } => {
			api.prevent_close();
			let _ = window_handle.hide();
			focus_handle.state::<RuntimeState>().main_focused.store(false, Ordering::SeqCst);
		}
		WindowEvent::Focused(focused) => {
			focus_handle.state::<RuntimeState>().main_focused.store(*focused, Ordering::SeqCst);
		}
		_ => {}
	});
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
	let menu = build_tray_menu(app.handle())?;
	let mut tray = TrayIconBuilder::with_id("reman-tray")
		.menu(&menu)
		.show_menu_on_left_click(false)
		.on_menu_event(|app, event| match event.id().as_ref() {
			"open" => reveal(app),
			"browser" => open_in_browser(app),
			"quit" => quit(app),
			other if other.starts_with("switch:") => {
				let id = other["switch:".len()..].to_string();
				let handle = app.clone();
				thread::spawn(move || {
					if let Err(error) = switch_to_instance(&handle, &id, false) {
						log_startup(&format!("托盘切换运行时失败：{error}"));
						show_message_box("Reman", &format!("切换运行时失败：{error}"));
					}
				});
			}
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

/** 托盘右键菜单：打开、在浏览器中打开当前实例、其他正在运行的实例（点击切换）、退出。 */
fn build_tray_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
	let open = MenuItem::with_id(app, "open", "打开 Reman", true, None::<&str>)?;
	let browser = MenuItem::with_id(app, "browser", "在浏览器中打开", active_runtime_running(app), None::<&str>)?;
	let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
	let menu = Menu::new(app)?;
	menu.append(&open)?;
	menu.append(&browser)?;
	let others = running_other_instances(app);
	if !others.is_empty() {
		menu.append(&PredefinedMenuItem::separator(app)?)?;
		for (id, name) in others {
			let item = MenuItem::with_id(app, format!("switch:{id}"), format!("切换到 {name}"), true, None::<&str>)?;
			menu.append(&item)?;
		}
	}
	menu.append(&PredefinedMenuItem::separator(app)?)?;
	menu.append(&quit)?;
	Ok(menu)
}

fn running_other_instances(app: &AppHandle) -> Vec<(String, String)> {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	let Ok(entries) = state.entries.lock() else { return Vec::new() };
	entries.iter()
		.filter(|entry| entry.config.id != active && entry.status == RuntimeStatus::Running)
		.map(|entry| (entry.config.id.clone(), entry.config.name.clone()))
		.collect()
}

fn active_runtime_running(app: &AppHandle) -> bool {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	let Ok(entries) = state.entries.lock() else { return false };
	entries.iter().any(|entry| entry.config.id == active && entry.status == RuntimeStatus::Running)
}

fn refresh_tray(app: &AppHandle) -> tauri::Result<()> {
	let Some(tray) = app.tray_by_id("reman-tray") else { return Ok(()) };
	let menu = build_tray_menu(app)?;
	tray.set_menu(Some(menu))
}

/** 状态或配置变了：通知网页端刷新列表，并在主线程重建托盘菜单。 */
fn notify_runtimes_changed(app: &AppHandle) {
	let _ = app.emit("runtimes-changed", ());
	sync_notification_subscribers(app);
	let handle = app.clone();
	let _ = app.run_on_main_thread(move || {
		if let Err(error) = refresh_tray(&handle) {
			log_startup(&format!("刷新托盘菜单失败：{error}"));
		}
	});
}

fn reveal(app: &AppHandle) {
	if let Some(window) = app.get_webview_window("main") {
		let _ = window.unminimize();
		let _ = window.show();
	}
	focus_main_window(app);
}

/// 运行时页面的地址：带端口和 token。主窗口导航和托盘的「在浏览器中打开」用同一个地址。
fn runtime_url(runtime: &RuntimeInfo) -> String {
	format!("http://127.0.0.1:{}/#token={}", runtime.port, runtime.token)
}

fn running_runtime_info(app: &AppHandle, id: &str) -> Option<RuntimeInfo> {
	let state = app.state::<RuntimeState>();
	let entries = state.entries.lock().ok()?;
	let entry = entries.iter().find(|entry| entry.config.id == id)?;
	if entry.status != RuntimeStatus::Running { return None; }
	entry.info.clone()
}

fn open_runtime_in_browser_url(info: &RuntimeInfo) -> Result<(), String> {
	let url = Url::parse(&runtime_url(info)).map_err(|error| format!("运行时地址有误：{error}"))?;
	if open_with_system_browser(&url) {
		Ok(())
	} else {
		Err("没能打开系统默认浏览器".to_string())
	}
}

/// 托盘「在浏览器中打开」：把当前活动运行时（和主窗口同一个地址）交给系统默认浏览器。令牌是可复用的，
/// 网页端会拿它换成 Cookie，浏览器里的页面和桌面壳里的页面可以同时连同一个运行时。
fn open_in_browser(app: &AppHandle) {
	let active = app.state::<RuntimeState>().active.lock().map(|value| value.clone()).unwrap_or_default();
	let Some(info) = running_runtime_info(app, &active) else {
		log_startup("在浏览器中打开：运行时还没启动");
		return;
	};
	match open_runtime_in_browser_url(&info) {
		Ok(()) => log_startup(&format!("在浏览器中打开：端口 {}", info.port)),
		Err(error) => log_startup(&format!("在浏览器中打开失败：{error}")),
	}
}

fn quit(app: &AppHandle) {
	mark_stopping(app);
	let app = app.clone();
	tauri::async_runtime::spawn_blocking(move || {
		stop_all_runtimes(&app);
		app.exit(0);
	});
}

fn mark_stopping(app: &AppHandle) {
	app.state::<RuntimeState>()
		.stopping
		.store(true, Ordering::SeqCst);
}

fn launch_and_navigate(app: AppHandle, started: Instant) {
	log_startup(&format!("launch {}ms: start runtime", started.elapsed().as_millis()));
	// 点击通知时由协议处理拉起的新进程：冷启动只能先起默认运行时，目标是默认实例时直接打开目标页。
	let startup_target = env::args().skip(1).find_map(|arg| parse_notification_uri(&arg));
	// 启动时只启动默认运行时；其他实例在托盘或实例管理页里按需启动。
	match start_instance(&app, DEFAULT_INSTANCE_ID) {
		Ok(runtime) => {
			log_startup(&format!("ready {}ms: port {}", started.elapsed().as_millis(), runtime.port));
			if self_test_enabled() {
				self_test_report(&app, true, "ok", Some(&runtime));
				return;
			}
			if let Some(target) = startup_target.as_ref() {
				if target.runtime_id == DEFAULT_INSTANCE_ID {
					match open_runtime_notification(&app, &target.runtime_id, target.path.clone(), target.overview, target.terminal_id.clone()) {
						Ok(()) => return,
						Err(error) => log_startup(&format!("启动时打开通知目标失败：{error}")),
					}
				} else {
					log_startup(&format!("启动参数里的通知目标 {} 当前未运行，打开默认运行时", target.runtime_id));
				}
			}
			if let Err(error) = navigate_to_instance(&app, DEFAULT_INSTANCE_ID, &runtime, started) {
				report_error(&app, &StartupFailure::new("无法打开页面", error));
			}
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
	stop_all_runtimes(app);
	app.exit(if ok { 0 } else { 1 });
}

fn navigate_to_instance(app: &AppHandle, id: &str, runtime: &RuntimeInfo, started: Instant) -> Result<(), String> {
	let url = Url::parse(&runtime_url(runtime)).map_err(|error| format!("运行时地址有误：{error}"))?;
	let Some(window) = wait_for_window(app) else {
		return Err("找不到主窗口".to_string());
	};
	window.navigate(url).map_err(|error| format!("打开 Reman 页面失败：{error}"))?;
	{
		let state = app.state::<RuntimeState>();
		let mut active = state.active.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		*active = id.to_string();
	}
	log_startup(&format!("navigate requested {}ms: {}", started.elapsed().as_millis(), id));
	notify_runtimes_changed(app);
	Ok(())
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

/// 清理启动失败、已退出的进程，或超出正常退出期限的进程。
fn stop_entry_process(entry: &mut RuntimeEntry) {
	if let Some(mut child) = entry.child.take() {
		if !matches!(child.try_wait(), Ok(Some(_))) {
			let _ = child.kill();
			let _ = child.wait();
		}
	}
	#[cfg(windows)]
	if let Some(job) = entry.job.take() {
		job.terminate();
	}
	entry.info = None;
}

fn request_entry_stop(entry: &mut RuntimeEntry) {
	if let Some(child) = entry.child.as_mut() {
		drop(child.stdin.take());
	}
	entry.status = RuntimeStatus::Stopping;
}

fn wait_for_entry_stop(state: &RuntimeState, id: &str, deadline: Instant) {
	loop {
		let Ok(mut entries) = state.entries.lock() else { return; };
		let Some(entry) = entries.iter_mut().find(|entry| entry.config.id == id) else { return; };
		if entry.status != RuntimeStatus::Stopping {
			return;
		}
		let pending = entry.child.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None)));
		if !entry.stop_cleanup_in_progress && (!pending || Instant::now() >= deadline) {
			entry.stop_cleanup_in_progress = true;
			// 把清理所有权移出锁，状态发布前仍拒绝重新启动该实例。
			let mut process = RuntimeEntry::new(entry.config.clone(), entry.is_default);
			process.child = entry.child.take();
			#[cfg(windows)]
			{ process.job = entry.job.take(); }
			entry.info = None;
			drop(entries);
			stop_entry_process(&mut process);
			if let Ok(mut entries) = state.entries.lock() {
				if let Some(entry) = entries.iter_mut().find(|entry| entry.config.id == id && entry.status == RuntimeStatus::Stopping) {
					entry.status = RuntimeStatus::Stopped;
					entry.stop_cleanup_in_progress = false;
					entry.error = None;
				}
			}
			return;
		}
		drop(entries);
		thread::sleep(Duration::from_millis(25));
	}
}

fn stop_all_runtimes(app: &AppHandle) {
	let state = app.state::<RuntimeState>();
	stop_entries(&state, Instant::now() + Duration::from_secs(5));
}

fn stop_entries(state: &RuntimeState, deadline: Instant) {
	let ids = {
		let Ok(mut entries) = state.entries.lock() else { return; };
		entries.iter_mut().map(|entry| {
			request_entry_stop(entry);
			entry.config.id.clone()
		}).collect::<Vec<_>>()
	};
	for id in ids {
		wait_for_entry_stop(state, &id, deadline);
	}
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopNotification {
	id: u64,
	kind: String,
	title: String,
	#[serde(default)]
	body: String,
	#[serde(default)]
	show_in_foreground: bool,
	#[serde(default)]
	tag: String,
	#[serde(default)]
	path: Option<String>,
	#[serde(default)]
	open_overview: Option<bool>,
	#[serde(default)]
	open_terminal_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct NotificationTarget {
	runtime_id: String,
	path: Option<String>,
	overview: bool,
	terminal_id: Option<String>,
}

/// 通知点击用的协议地址：只带实例 ID、站内路径和指令，不放令牌。
fn notification_launch_url(target: &NotificationTarget) -> Result<Url, String> {
	let mut url = Url::parse("reman://notification").map_err(|error| format!("通知地址有误：{error}"))?;
	{
		let mut query = url.query_pairs_mut();
		query.append_pair("runtime", &target.runtime_id);
		if let Some(path) = target.path.as_deref().filter(|path| valid_notification_path(path)) {
			query.append_pair("path", path);
		}
		if target.overview {
			query.append_pair("overview", "1");
		}
		if let Some(terminal_id) = target.terminal_id.as_deref().filter(|id| !id.is_empty()) {
			query.append_pair("terminal", terminal_id);
		}
	}
	Ok(url)
}

fn parse_notification_uri(text: &str) -> Option<NotificationTarget> {
	let url = Url::parse(text.trim()).ok()?;
	if url.scheme() != "reman" || url.host_str() != Some("notification") {
		return None;
	}
	let mut runtime_id: Option<String> = None;
	let mut path: Option<String> = None;
	let mut overview = false;
	let mut terminal_id: Option<String> = None;
	for (key, value) in url.query_pairs() {
		match key.as_ref() {
			"runtime" => runtime_id = Some(value.into_owned()),
			"path" if valid_notification_path(&value) => path = Some(value.into_owned()),
			"overview" => overview = value == "1" || value == "true",
			"terminal" if !value.is_empty() => terminal_id = Some(value.into_owned()),
			_ => {}
		}
	}
	let runtime_id = runtime_id?;
	if runtime_id.is_empty() || runtime_id.len() > 200 {
		return None;
	}
	Some(NotificationTarget { runtime_id, path, overview, terminal_id })
}

fn handle_single_instance(app: &AppHandle, args: &[String]) {
	let target = args.iter().find_map(|arg| parse_notification_uri(arg));
	let handle = app.clone();
	// 这个回调是在单实例隐藏窗口的 WM_COPYDATA 里同步跑的，会挡住主线程消息循环；
	// 显示窗口、导航页面、聚焦都要等回调返回后由事件循环处理，所以放到线程里做。
	thread::spawn(move || {
		if let Some(target) = target {
			if let Err(error) = open_runtime_notification(&handle, &target.runtime_id, target.path, target.overview, target.terminal_id) {
				log_startup(&format!("打开通知目标失败：{error}"));
				reveal(&handle);
				show_message_box("Reman", &format!("无法打开通知：{error}"));
			}
		} else {
			reveal(&handle);
		}
	});
}

/// 模拟一次 Alt 按下/抬起，让本进程拿到最近输入事件，解开 Windows 对 SetForegroundWindow 的限制。
#[cfg(windows)]
fn tap_alt() {
	use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
		MapVirtualKeyW, SendInput, INPUT, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, VK_LMENU, VK_MENU,
	};
	let scan = unsafe { MapVirtualKeyW(VK_MENU as u32, MAPVK_VK_TO_VSC) } as u16;
	let mut inputs: [INPUT; 2] = unsafe { std::mem::zeroed() };
	inputs[0].r#type = INPUT_KEYBOARD;
	inputs[0].Anonymous.ki = KEYBDINPUT { wVk: VK_LMENU, wScan: scan, dwFlags: KEYEVENTF_EXTENDEDKEY, time: 0, dwExtraInfo: 0 };
	inputs[1].r#type = INPUT_KEYBOARD;
	inputs[1].Anonymous.ki = KEYBDINPUT { wVk: VK_LMENU, wScan: scan, dwFlags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 };
	unsafe {
		SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
	}
}

#[cfg(windows)]
fn focus_window(window: &tauri::WebviewWindow) -> bool {
	use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
	use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
	use windows_sys::Win32::UI::WindowsAndMessaging::{
		BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic, SetForegroundWindow, SetWindowPos, ShowWindow,
		SwitchToThisWindow, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
	};
	let Ok(hwnd) = window.hwnd() else { return false };
	let hwnd = hwnd.0;
	let mut focused;
	unsafe {
		if IsIconic(hwnd) != 0 {
			ShowWindow(hwnd, SW_RESTORE);
		} else {
			ShowWindow(hwnd, SW_SHOW);
		}
		BringWindowToTop(hwnd);
		focused = GetForegroundWindow() == hwnd;
		if !focused {
			SetForegroundWindow(hwnd);
			focused = GetForegroundWindow() == hwnd;
		}
		if !focused {
			let foreground = GetForegroundWindow();
			let foreground_thread = if foreground.is_null() {
				0
			} else {
				GetWindowThreadProcessId(foreground, std::ptr::null_mut())
			};
			let current_thread = GetCurrentThreadId();
			let attached = foreground_thread != 0
				&& foreground_thread != current_thread
				&& AttachThreadInput(current_thread, foreground_thread, 1) != 0;
			ShowWindow(hwnd, SW_SHOW);
			BringWindowToTop(hwnd);
			SetForegroundWindow(hwnd);
			SetFocus(hwnd);
			if attached {
				AttachThreadInput(current_thread, foreground_thread, 0);
			}
			focused = GetForegroundWindow() == hwnd;
		}
		if !focused {
			tap_alt();
			ShowWindow(hwnd, SW_SHOW);
			SetForegroundWindow(hwnd);
			SetFocus(hwnd);
			focused = GetForegroundWindow() == hwnd;
		}
		if !focused {
			// 先把窗口提到最上层，仍然失败时再恢复 z-order，至少保证窗口可见地盖在前面。
			SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
			SetForegroundWindow(hwnd);
			SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
			focused = GetForegroundWindow() == hwnd;
		}
		if !focused {
			SwitchToThisWindow(hwnd, 1);
			SetForegroundWindow(hwnd);
			focused = GetForegroundWindow() == hwnd;
		}
		SetFocus(hwnd);
	}
	focused
}

#[cfg(not(windows))]
fn focus_window(_window: &tauri::WebviewWindow) -> bool {
	false
}

/// 事件循环里执行：显示、还原并聚焦主窗口。
fn focus_main_window(app: &AppHandle) {
	let handle = app.clone();
	let _ = app.run_on_main_thread(move || {
		if let Some(window) = handle.get_webview_window("main") {
			let _ = window.show();
			let _ = window.unminimize();
			if !focus_window(&window) {
				log_startup("聚焦主窗口未完成：窗口可能仍在后台");
			}
		}
	});
}

fn toast_xml(title: &str, body: &str, launch: &str) -> String {
	let body = if body.trim().is_empty() { String::new() } else { format!("<text>{}</text>", xml_escape(&clip_chars(body, 600))) };
	format!(
		"<toast activationType=\"protocol\" launch=\"{}\"><visual><binding template=\"ToastGeneric\"><text>{}</text>{}</binding></visual></toast>",
		xml_escape(launch), xml_escape(&clip_chars(title, 120)), body
	)
}

fn clip_chars(text: &str, max: usize) -> String {
	if text.chars().count() <= max {
		return text.to_string();
	}
	let mut clipped: String = text.chars().take(max).collect();
	clipped.push('…');
	clipped
}

fn xml_escape(text: &str) -> String {
	let mut escaped = String::with_capacity(text.len());
	for ch in text.chars() {
		if ch == '\n' || ch == '\r' || ch == '\t' || ch >= ' ' {
			match ch {
				'&' => escaped.push_str("&amp;"),
				'<' => escaped.push_str("&lt;"),
				'>' => escaped.push_str("&gt;"),
				'"' => escaped.push_str("&quot;"),
				'\'' => escaped.push_str("&apos;"),
				_ => escaped.push(ch),
			}
		} else {
			escaped.push(' ');
		}
	}
	escaped
}

#[cfg(windows)]
fn show_toast(app: &AppHandle, title: &str, body: &str, launch: &str) -> Result<(), String> {
	use windows::core::HSTRING;
	use windows::Data::Xml::Dom::XmlDocument;
	use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
	let document = XmlDocument::new().map_err(|error| format!("创建通知 XML 失败：{error}"))?;
	document.LoadXml(&HSTRING::from(toast_xml(title, body, launch))).map_err(|error| format!("解析通知 XML 失败：{error}"))?;
	let toast = ToastNotification::CreateToastNotification(&document).map_err(|error| format!("创建通知失败：{error}"))?;
	let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app.config().identifier.as_str()))
		.map_err(|error| format!("创建通知发送器失败：{error}"))?;
	notifier.Show(&toast).map_err(|error| format!("显示通知失败：{error}"))?;
	Ok(())
}

#[cfg(not(windows))]
fn show_toast(_app: &AppHandle, _title: &str, _body: &str, _launch: &str) -> Result<(), String> {
	Err("桌面通知只支持 Windows".to_string())
}

fn handle_desktop_notification(app: &AppHandle, runtime_id: &str, notification: DesktopNotification) {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	// 当前实例有焦点时隐藏普通通知；主动订阅的停止提醒不受焦点影响。
	if !should_show_notification(runtime_id, &active, state.main_focused.load(Ordering::SeqCst), notification.show_in_foreground) {
		return;
	}
	let name = instance_name(app, runtime_id);
	let title = format!("{} · {}", name, notification.title);
	let target = NotificationTarget {
		runtime_id: runtime_id.to_string(),
		path: notification.path,
		overview: notification.open_overview.unwrap_or(false),
		terminal_id: notification.open_terminal_id,
	};
	let launch = match notification_launch_url(&target) {
		Ok(url) => url.to_string(),
		Err(error) => {
			log_startup(&format!("显示桌面通知失败：{error}"));
			return;
		}
	};
	if let Err(error) = show_toast(app, &title, &notification.body, &launch) {
		log_startup(&format!("显示桌面通知失败：{error}"));
	}
}

fn should_show_notification(runtime_id: &str, active_runtime_id: &str, main_focused: bool, show_in_foreground: bool) -> bool {
	show_in_foreground || runtime_id != active_runtime_id || !main_focused
}

fn instance_name(app: &AppHandle, id: &str) -> String {
	let state = app.state::<RuntimeState>();
	let Ok(entries) = state.entries.lock() else { return "Reman".to_string() };
	entries.iter().find(|entry| entry.config.id == id).map(|entry| entry.config.name.clone()).unwrap_or_else(|| "Reman".to_string())
}

/// 点击桌面通知：把主窗口带到前面，切到通知所属的运行时，并打开目标页面（带打开概况栏/终端的指令）。
fn open_runtime_notification(app: &AppHandle, runtime_id: &str, path: Option<String>, overview: bool, terminal_id: Option<String>) -> Result<(), String> {
	let info = running_runtime_info(app, runtime_id).ok_or_else(|| "该运行时已停止，无法打开它的页面".to_string())?;
	let valid_path = path.as_deref().filter(|path| valid_notification_path(path));
	let mut directive = serde_json::Map::new();
	if let Some(path) = valid_path {
		directive.insert("path".to_string(), serde_json::Value::String(path.to_string()));
	}
	if overview {
		directive.insert("overview".to_string(), serde_json::Value::Bool(true));
	}
	if let Some(terminal_id) = terminal_id.as_deref() {
		directive.insert("terminalId".to_string(), serde_json::Value::String(terminal_id.to_string()));
	}
	let url = notification_target_url(&info, valid_path, serde_json::Value::Object(directive))?;
	let Some(window) = wait_for_window(app) else {
		return Err("找不到主窗口".to_string());
	};
	let _ = window.show();
	let _ = window.unminimize();
	focus_main_window(app);
	window.navigate(url).map_err(|error| format!("打开 Reman 页面失败：{error}"))?;
	focus_main_window(app);
	{
		let state = app.state::<RuntimeState>();
		let mut active = state.active.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		*active = runtime_id.to_string();
	}
	log_startup(&format!("通知点击：切换到 {runtime_id}"));
	notify_runtimes_changed(app);
	Ok(())
}

fn notification_target_url(runtime: &RuntimeInfo, path: Option<&str>, directive: serde_json::Value) -> Result<Url, String> {
	let mut url = match path {
		Some(path) if valid_notification_path(path) => Url::parse(&format!("http://127.0.0.1:{}{}", runtime.port, path))
			.map_err(|error| format!("运行时地址有误：{error}"))?,
		_ => Url::parse(&format!("http://127.0.0.1:{}/", runtime.port)).map_err(|error| format!("运行时地址有误：{error}"))?,
	};
	url.query_pairs_mut().append_pair("__notify", &directive.to_string());
	url.set_fragment(Some(&format!("token={}", runtime.token)));
	Ok(url)
}

fn valid_notification_path(path: &str) -> bool {
	path.starts_with('/') && !path.starts_with("//") && path != "/runtimes" && !path.starts_with("/runtimes?") && !path.starts_with("/runtimes#") && !path.starts_with("/runtimes/")
}

/// 建立/清理每个运行中实例的通知流订阅。只在实例状态变化时由 notify_runtimes_changed 调用。
fn sync_notification_subscribers(app: &AppHandle) {
	let state = app.state::<RuntimeState>();
	let running: HashMap<String, RuntimeInfo> = {
		let Ok(entries) = state.entries.lock() else { return };
		entries.iter()
			.filter(|entry| entry.status == RuntimeStatus::Running)
			.filter_map(|entry| entry.info.clone().map(|info| (entry.config.id.clone(), info)))
			.collect()
	};
	let mut to_spawn: Vec<(String, RuntimeInfo)> = Vec::new();
	if let Ok(mut cursors) = state.notification_cursors.lock() {
		cursors.retain(|id, cursor| running.get(id).map(|info| info.pid) == Some(cursor.pid));
	}
	if let Ok(mut subscribers) = state.notification_subscribers.lock() {
		subscribers.retain(|id, pid| running.get(id).map(|info| info.pid) == Some(*pid));
		for (id, info) in &running {
			if !subscribers.contains_key(id) {
				subscribers.insert(id.clone(), info.pid);
				to_spawn.push((id.clone(), info.clone()));
			}
		}
	}
	for (id, info) in to_spawn {
		spawn_notification_subscriber(app.clone(), id, info);
	}
}

fn runtime_is_subscribed(app: &AppHandle, id: &str, pid: u32) -> bool {
	let state = app.state::<RuntimeState>();
	let Ok(entries) = state.entries.lock() else { return false };
	entries.iter().any(|entry| entry.config.id == id && entry.status == RuntimeStatus::Running && entry.info.as_ref().map(|info| info.pid) == Some(pid))
}

/// 这个实例当前 PID 已经收到的最后一条通知 id；PID 变了或没有记录时从 0 开始（服务端补发本进程最近通知）。
fn notification_cursor(app: &AppHandle, id: &str, pid: u32) -> u64 {
	let state = app.state::<RuntimeState>();
	let Ok(cursors) = state.notification_cursors.lock() else { return 0 };
	match cursors.get(id) {
		Some(cursor) if cursor.pid == pid => cursor.last_id,
		_ => 0,
	}
}

/// 记录已收到的通知位置；更新前先核对当前实例仍是同一个 PID，旧线程退出前不能写回旧值。
fn update_notification_cursor(app: &AppHandle, id: &str, pid: u32, last_id: u64) {
	let state = app.state::<RuntimeState>();
	let Ok(entries) = state.entries.lock() else { return };
	if !entries.iter().any(|entry| entry.config.id == id && entry.status == RuntimeStatus::Running && entry.info.as_ref().map(|info| info.pid) == Some(pid)) {
		return;
	}
	let Ok(mut cursors) = state.notification_cursors.lock() else { return };
	cursors.insert(id.to_string(), NotificationCursor { pid, last_id });
}

fn spawn_notification_subscriber(app: AppHandle, id: String, info: RuntimeInfo) {
	thread::spawn(move || {
		let client = match reqwest::blocking::Client::builder()
			.connect_timeout(Duration::from_secs(3))
			.build()
		{
			Ok(client) => client,
			Err(error) => {
				log_startup(&format!("创建通知连接失败：{error}"));
				let state = app.state::<RuntimeState>();
				if let Ok(mut subscribers) = state.notification_subscribers.lock() {
					if subscribers.get(&id) == Some(&info.pid) {
						subscribers.remove(&id);
					}
				};
				return;
			}
		};
		let mut last_id: u64 = notification_cursor(&app, &id, info.pid);
		let mut warned = false;
		while runtime_is_subscribed(&app, &id, info.pid) {
			let url = format!("http://127.0.0.1:{}/v1/notifications/stream?client=desktop&after={}", info.port, last_id);
			match client.get(&url).bearer_auth(&info.token).send() {
				Ok(response) if response.status().is_success() => {
					warned = false;
					let mut reader = BufReader::new(response);
					// 每次连接重新开始解析：连接在一条事件中间断开时，残留的 data 不能拼到下一次连接的 event 里。
					let mut line = String::new();
					let mut event_name = String::new();
					let mut data = String::new();
					loop {
						line.clear();
						match reader.read_line(&mut line) {
							Ok(0) | Err(_) => break,
							Ok(_) => {
								let trimmed = line.trim_end_matches(['\r', '\n']);
								if trimmed.is_empty() {
									if event_name == "notification" {
										if let Ok(notification) = serde_json::from_str::<DesktopNotification>(&data) {
											last_id = notification.id.max(last_id);
											handle_desktop_notification(&app, &id, notification);
											update_notification_cursor(&app, &id, info.pid, last_id);
										}
									}
									event_name.clear();
									data.clear();
								} else if let Some(rest) = trimmed.strip_prefix("event:") {
									event_name = rest.trim().to_string();
								} else if let Some(rest) = trimmed.strip_prefix("data:") {
									if !data.is_empty() {
										data.push('\n');
									}
									data.push_str(rest.trim_start());
								}
							}
						}
					}
				}
				Ok(response) => {
					if !warned {
						log_startup(&format!("通知流返回状态 {}", response.status()));
						warned = true;
					}
				}
				Err(error) => {
					if !warned {
						log_startup(&format!("连接通知流失败：{error}"));
						warned = true;
					}
				}
			}
			if !runtime_is_subscribed(&app, &id, info.pid) {
				break;
			}
			thread::sleep(Duration::from_secs(1));
		}
		let state = app.state::<RuntimeState>();
		if let Ok(mut subscribers) = state.notification_subscribers.lock() {
			if subscribers.get(&id) == Some(&info.pid) {
				subscribers.remove(&id);
			}
		};
	});
}

/** 盯着运行中的子进程：意外退出时把实例标成失败并刷新托盘/页面，避免界面一直显示运行中。 */
fn monitor_runtimes(app: AppHandle) {
	loop {
		thread::sleep(Duration::from_secs(1));
		let state = app.state::<RuntimeState>();
		if state.stopping.load(Ordering::SeqCst) {
			continue;
		}
		let mut changed = false;
		if let Ok(mut entries) = state.entries.lock() {
			for entry in entries.iter_mut() {
				if entry.status != RuntimeStatus::Running {
					continue;
				}
				let exited = match entry.child.as_mut() {
					Some(child) => match child.try_wait() {
						Ok(Some(status)) => Some(format!("运行时进程已退出（{status}）")),
						Ok(None) => None,
						Err(error) => Some(format!("无法读取运行时进程状态：{error}")),
					},
					None => Some("运行时进程不存在".to_string()),
				};
				if let Some(reason) = exited {
					stop_entry_process(entry);
					entry.status = RuntimeStatus::Failed;
					entry.error = Some(reason);
					changed = true;
				}
			}
		}
		if changed {
			notify_runtimes_changed(&app);
		}
	}
}

fn fail_start(app: &AppHandle, id: &str, message: String) -> String {
	let state = app.state::<RuntimeState>();
	if let Ok(mut entries) = state.entries.lock() {
		if let Some(entry) = entries.iter_mut().find(|entry| entry.config.id == id) {
			if entry.status == RuntimeStatus::Starting {
				stop_entry_process(entry);
				entry.status = RuntimeStatus::Failed;
				entry.error = Some(message.clone());
			}
		}
	}
	notify_runtimes_changed(app);
	message
}

/// 启动一个实例：调用前它必须是未启动或失败状态；默认运行时和自定义运行时走同一套流程。
fn start_instance(app: &AppHandle, id: &str) -> Result<RuntimeInfo, String> {
	let state = app.state::<RuntimeState>();
	if state.stopping.load(Ordering::SeqCst) {
		return Err("应用正在退出".to_string());
	}
	let config = {
		let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let running = entries.iter().filter(|entry| matches!(entry.status, RuntimeStatus::Starting | RuntimeStatus::Stopping | RuntimeStatus::Running)).count();
		let entry = entries.iter_mut().find(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
		match entry.status {
			RuntimeStatus::Running => return entry.info.clone().ok_or_else(|| "运行时信息不可用".to_string()),
			RuntimeStatus::Starting => return Err("该运行时正在启动中，请稍候".to_string()),
			RuntimeStatus::Stopping => return Err("该运行时正在停止中，请稍候".to_string()),
			RuntimeStatus::Stopped | RuntimeStatus::Failed => {}
		}
		if running >= MAX_RUNNING_RUNTIMES {
			return Err(format!("最多同时运行 {MAX_RUNNING_RUNTIMES} 个运行时实例（含默认运行时），请先停止一个"));
		}
		stop_entry_process(entry);
		entry.status = RuntimeStatus::Starting;
		entry.error = None;
		entry.config.clone()
	};
	notify_runtimes_changed(app);

	if let Some(port) = config.port {
		if TcpListener::bind(("127.0.0.1", port)).is_err() {
			return Err(fail_start(app, id, format!("端口 {port} 已被占用，请换一个端口")));
		}
	}

	let runtime_dir = match runtime_directory(app) {
		Ok(path) => path,
		Err(error) => return Err(fail_start(app, id, error)),
	};
	let node = runtime_dir.join("node.exe");
	let bundled = runtime_dir.join("src").join("main.bundle.mjs");
	let main = if bundled.exists() { bundled } else { runtime_dir.join("src").join("main.ts") };
	if !node.exists() {
		return Err(fail_start(app, id, format!("找不到内置 Node：{}", node.display())));
	}
	if !main.exists() {
		return Err(fail_start(app, id, format!("找不到运行时入口：{}", main.display())));
	}

	let data_dir = PathBuf::from(&config.data_dir);
	if let Err(error) = fs::create_dir_all(&data_dir) {
		return Err(fail_start(app, id, format!("创建数据目录失败：{error}")));
	}
	let log_path = data_dir.join("logs").join("desktop.log");
	if let Some(parent) = log_path.parent() {
		if let Err(error) = fs::create_dir_all(parent) {
			return Err(fail_start(app, id, format!("创建日志目录失败：{error}")));
		}
	}
	let log = match OpenOptions::new().create(true).append(true).open(&log_path) {
		Ok(file) => file,
		Err(error) => return Err(fail_start(app, id, format!("打开桌面日志失败：{error}"))),
	};
	let log_err = match log.try_clone() {
		Ok(file) => file,
		Err(error) => return Err(fail_start(app, id, format!("打开桌面日志失败：{error}"))),
	};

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
		.arg(config.port.unwrap_or(0).to_string())
		.arg("--shutdown-on-stdin")
		.stdin(Stdio::piped())
		.current_dir(&runtime_dir)
		.stdout(Stdio::from(log))
		.stderr(Stdio::from(log_err));
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt;
		command.creation_flags(0x0800_0000);
	}

	let mut child = match command.spawn() {
		Ok(child) => child,
		Err(error) => return Err(fail_start(app, id, format!("启动运行时失败：{error}"))),
	};
	let pid = child.id();
	#[cfg(windows)]
	let job = Job::new();
	#[cfg(windows)]
	let job = job.filter(|job| job.assign(pid));

	if state.stopping.load(Ordering::SeqCst) {
		let _ = child.kill();
		let _ = child.wait();
		#[cfg(windows)]
		if let Some(job) = job {
			job.terminate();
		}
		return Err("应用正在退出".to_string());
	}
	{
		let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let Some(entry) = entries.iter_mut().find(|entry| entry.config.id == id) else {
			drop(entries);
			let _ = child.kill();
			let _ = child.wait();
			#[cfg(windows)]
			if let Some(job) = job {
				job.terminate();
			}
			return Err("运行时已被移除".to_string());
		};
		if entry.status != RuntimeStatus::Starting {
			drop(entries);
			let _ = child.kill();
			let _ = child.wait();
			#[cfg(windows)]
			if let Some(job) = job {
				job.terminate();
			}
			return Err("启动已取消".to_string());
		}
		entry.child = Some(child);
		#[cfg(windows)]
		{
			entry.job = job;
		}
	}

	let connection = data_dir.join("runtime.json");
	let deadline = Instant::now() + Duration::from_secs(30);
	loop {
		if let Ok(text) = fs::read_to_string(&connection) {
			if let Ok(info) = serde_json::from_str::<RuntimeInfo>(&text) {
				if info.pid == pid {
					{
						let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
						let Some(entry) = entries.iter_mut().find(|entry| entry.config.id == id) else {
							drop(entries);
							return Err("运行时已被移除".to_string());
						};
						if state.stopping.load(Ordering::SeqCst) || entry.status != RuntimeStatus::Starting {
							drop(entries);
							if state.stopping.load(Ordering::SeqCst) {
								return Err(fail_start(app, id, "应用正在退出".to_string()));
							}
							return Err("启动已取消".to_string());
						}
						entry.info = Some(info.clone());
						entry.status = RuntimeStatus::Running;
						entry.error = None;
					}
					notify_runtimes_changed(app);
					return Ok(info);
				}
			}
		}
		let exited = {
			let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
			match entries.iter_mut().find(|entry| entry.config.id == id) {
				Some(entry) => match entry.child.as_mut().and_then(|child| child.try_wait().ok().flatten()) {
					Some(status) => Some(format!("运行时启动后立即退出（{status}）；可能是端口被占用或数据目录正被其他程序使用")),
					None => None,
				},
				None => Some("运行时已被移除".to_string()),
			}
		};
		if let Some(reason) = exited {
			return Err(fail_start(app, id, reason));
		}
		if state.stopping.load(Ordering::SeqCst) {
			return Err(fail_start(app, id, "应用正在退出".to_string()));
		}
		if Instant::now() >= deadline {
			return Err(fail_start(app, id, "运行时 30 秒内没有启动完成".to_string()));
		}
		thread::sleep(Duration::from_millis(25));
	}
}

fn stop_instance(app: &AppHandle, id: &str) -> Result<RuntimeView, String> {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	if id == active {
		return Err("当前正在使用的运行时不能停止，请先切换到其他运行时".to_string());
	}
	{
		let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let entry = entries.iter_mut().find(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
		match entry.status {
			RuntimeStatus::Stopped => {}
			RuntimeStatus::Starting => return Err("该运行时正在启动中，请稍候再试".to_string()),
			RuntimeStatus::Stopping => return Err("该运行时正在停止中，请稍候".to_string()),
			RuntimeStatus::Running | RuntimeStatus::Failed => request_entry_stop(entry),
		}
	}
	notify_runtimes_changed(app);
	wait_for_entry_stop(&state, id, Instant::now() + Duration::from_secs(5));
	notify_runtimes_changed(app);
	runtime_view(app, id)
}

fn switch_to_instance(app: &AppHandle, id: &str, start_if_needed: bool) -> Result<(), String> {
	let state = app.state::<RuntimeState>();
	let (status, info) = {
		let entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let entry = entries.iter().find(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
		(entry.status, entry.info.clone())
	};
	let info = match (status, info) {
		(RuntimeStatus::Running, Some(info)) => info,
		(RuntimeStatus::Starting, _) => return Err("该运行时正在启动中，请稍候".to_string()),
		_ if start_if_needed => start_instance(app, id)?,
		_ => return Err("该运行时还没有启动".to_string()),
	};
	navigate_to_instance(app, id, &info, Instant::now())
}

fn runtime_views(app: &AppHandle) -> Vec<RuntimeView> {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	let Ok(entries) = state.entries.lock() else { return Vec::new() };
	entries.iter().map(|entry| view_of(entry, &active)).collect()
}

fn runtime_view(app: &AppHandle, id: &str) -> Result<RuntimeView, String> {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	let entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
	let entry = entries.iter().find(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
	Ok(view_of(entry, &active))
}

fn view_of(entry: &RuntimeEntry, active: &str) -> RuntimeView {
	RuntimeView {
		id: entry.config.id.clone(),
		name: entry.config.name.clone(),
		data_dir: entry.config.data_dir.clone(),
		port: entry.config.port,
		is_default: entry.is_default,
		active: entry.config.id == active,
		status: entry.status,
		runtime_port: entry.info.as_ref().map(|info| info.port),
		pid: entry.info.as_ref().map(|info| info.pid),
		error: entry.error.clone(),
	}
}

#[tauri::command]
fn list_runtimes(app: AppHandle) -> Vec<RuntimeView> {
	runtime_views(&app)
}

#[tauri::command]
fn add_runtime(app: AppHandle, input: RuntimeInput) -> Result<RuntimeView, String> {
	let state = app.state::<RuntimeState>();
	let id = {
		let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let (name, data_dir, port) = validate_runtime_input(&entries, None, &input)?;
		let id = next_instance_id(&entries);
		entries.push(RuntimeEntry::new(RuntimeConfigEntry { id: id.clone(), name, data_dir, port }, false));
		if let Err(error) = save_runtime_config(&entries) {
			entries.pop();
			return Err(error);
		}
		id
	};
	notify_runtimes_changed(&app);
	runtime_view(&app, &id)
}

#[tauri::command]
fn update_runtime(app: AppHandle, id: String, input: RuntimeInput) -> Result<RuntimeView, String> {
	let state = app.state::<RuntimeState>();
	{
		let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let (name, data_dir, port) = validate_runtime_input(&entries, Some(&id), &input)?;
		let entry = entries.iter_mut().find(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
		if entry.is_default {
			return Err("默认运行时不能修改".to_string());
		}
		if matches!(entry.status, RuntimeStatus::Starting | RuntimeStatus::Stopping | RuntimeStatus::Running) {
			return Err("请先停止该运行时再修改".to_string());
		}
		let previous = entry.config.clone();
		entry.config.name = name;
		entry.config.data_dir = data_dir;
		entry.config.port = port;
		if entry.status == RuntimeStatus::Failed {
			entry.status = RuntimeStatus::Stopped;
			entry.error = None;
		}
		if let Err(error) = save_runtime_config(&entries) {
			if let Some(entry) = entries.iter_mut().find(|entry| entry.config.id == id) {
				entry.config = previous;
			}
			return Err(error);
		}
	}
	notify_runtimes_changed(&app);
	runtime_view(&app, &id)
}

#[tauri::command]
async fn remove_runtime(app: AppHandle, id: String) -> Result<(), String> {
	tauri::async_runtime::spawn_blocking(move || remove_instance(app, id))
		.await.map_err(|error| format!("删除运行时失败：{error}"))?
}

fn remove_instance(app: AppHandle, id: String) -> Result<(), String> {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	if id == active {
		return Err("当前正在使用的运行时不能删除，请先切换到其他运行时".to_string());
	}
	let status = {
		let entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let entry = entries.iter().find(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
		if entry.is_default {
			return Err("默认运行时不能删除".to_string());
		}
		entry.status
	};
	if status == RuntimeStatus::Starting {
		return Err("该运行时正在启动中，请稍候再试".to_string());
	}
	if status == RuntimeStatus::Stopping {
		return Err("该运行时正在停止中，请稍候再试".to_string());
	}
	if status == RuntimeStatus::Running {
		stop_instance(&app, &id)?;
	}
	{
		let mut entries = state.entries.lock().map_err(|_| "运行时状态锁已损坏".to_string())?;
		let index = entries.iter().position(|entry| entry.config.id == id).ok_or_else(|| "找不到该运行时".to_string())?;
		let removed = entries.remove(index);
		if let Err(error) = save_runtime_config(&entries) {
			entries.insert(index, removed);
			return Err(error);
		}
	}
	notify_runtimes_changed(&app);
	Ok(())
}

#[tauri::command]
async fn start_runtime(app: AppHandle, id: String) -> Result<RuntimeView, String> {
	let handle = app.clone();
	tauri::async_runtime::spawn_blocking(move || {
		start_instance(&handle, &id)?;
		runtime_view(&handle, &id)
	})
	.await
	.map_err(|error| format!("启动运行时失败：{error}"))?
}

#[tauri::command]
async fn stop_runtime(app: AppHandle, id: String) -> Result<RuntimeView, String> {
	tauri::async_runtime::spawn_blocking(move || stop_instance(&app, &id))
		.await.map_err(|error| format!("停止运行时失败：{error}"))?
}

#[tauri::command]
fn switch_runtime(app: AppHandle, id: String) -> Result<(), String> {
	switch_to_instance(&app, &id, false)
}

#[tauri::command]
async fn start_and_switch_runtime(app: AppHandle, id: String) -> Result<(), String> {
	let handle = app.clone();
	tauri::async_runtime::spawn_blocking(move || switch_to_instance(&handle, &id, true))
		.await
		.map_err(|error| format!("启动运行时失败：{error}"))?
}

#[tauri::command]
fn open_runtime_in_browser(app: AppHandle, id: String) -> Result<(), String> {
	let info = running_runtime_info(&app, &id).ok_or_else(|| "该运行时还没有启动".to_string())?;
	open_runtime_in_browser_url(&info)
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

fn active_data_directory(app: &AppHandle) -> PathBuf {
	let state = app.state::<RuntimeState>();
	let active = state.active.lock().map(|value| value.clone()).unwrap_or_default();
	if let Ok(entries) = state.entries.lock() {
		if let Some(entry) = entries.iter().find(|entry| entry.config.id == active) {
			return PathBuf::from(&entry.config.data_dir);
		}
	}
	data_directory()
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

#[tauri::command]
fn open_log_directory(app: AppHandle) {
	let path = active_data_directory(&app).join("logs");
	let _ = fs::create_dir_all(&path);
	let _ = Command::new("explorer.exe").arg(path).spawn();
}

#[tauri::command]
fn open_data_directory(app: AppHandle) {
	let path = active_data_directory(&app);
	let _ = fs::create_dir_all(&path);
	let _ = Command::new("explorer.exe").arg(path).spawn();
}

#[cfg(test)]
mod tests {
	use super::*;

	#[cfg(windows)]
	#[test]
	fn all_entries_close_stdin_before_waiting_and_share_the_deadline() {
		let mut entries = Vec::new();
		for i in 0..3 {
			let mut entry = RuntimeEntry::new(RuntimeConfigEntry {
				id: format!("fixture-{i}"), name: format!("Fixture {i}"), data_dir: String::new(), port: None,
			}, false);
			entry.status = RuntimeStatus::Running;
			// 分别启动不会主动读 stdin 的合成子进程，强制退出走同一个截止时刻。
			entry.child = Some(Command::new("powershell.exe")
				.args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 15"])
				.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap());
			entries.push(entry);
		}
		let state = RuntimeState {
			entries: Mutex::new(entries), active: Mutex::new(String::new()), stopping: AtomicBool::new(true),
			main_focused: AtomicBool::new(false), notification_subscribers: Mutex::new(HashMap::new()),
			notification_cursors: Mutex::new(HashMap::new()),
		};
		let begin = Instant::now();
		thread::scope(|scope| {
			let stopped = scope.spawn(|| stop_entries(&state, begin + Duration::from_millis(500)));
			loop {
				let entries = state.entries.lock().unwrap();
				if entries[0].status == RuntimeStatus::Stopping {
					assert!(entries.iter().all(|entry| entry.status == RuntimeStatus::Stopping
						&& entry.child.as_ref().is_some_and(|child| child.stdin.is_none())));
					break;
				}
				assert!(begin.elapsed() < Duration::from_millis(500));
				drop(entries);
				thread::yield_now();
			}
			stopped.join().unwrap();
		});
		assert!(begin.elapsed() < Duration::from_millis(1300));
		assert!(state.entries.lock().unwrap().iter().all(|entry| entry.status == RuntimeStatus::Stopped && entry.child.is_none()));
	}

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

	#[test]
	fn data_dir_keys_ignore_case_separators_and_trailing_slashes() {
		assert_eq!(normalize_data_dir_key(Path::new(r"D:\Reman\Demo\")), normalize_data_dir_key(Path::new("d:/reman/demo")));
		assert_ne!(normalize_data_dir_key(Path::new(r"D:\Reman\Demo")), normalize_data_dir_key(Path::new(r"D:\Reman\Demo2")));
	}

	#[test]
	fn runtime_input_validation_rejects_duplicates_and_bad_ports() {
		let entries = vec![
			RuntimeEntry::new(default_instance_config(), true),
			RuntimeEntry::new(RuntimeConfigEntry { id: "rt-1".to_string(), name: "演示".to_string(), data_dir: r"D:\Reman Demo".to_string(), port: Some(6100) }, false),
		];
		let valid = RuntimeInput { name: "测试".to_string(), data_dir: r"D:\Reman Test".to_string(), port: Some(6200) };
		assert_eq!(validate_runtime_input(&entries, None, &valid).unwrap(), ("测试".to_string(), r"D:\Reman Test".to_string(), Some(6200)));
		let same_dir = RuntimeInput { data_dir: "d:/reman demo/".to_string(), ..valid.clone() };
		assert!(validate_runtime_input(&entries, None, &same_dir).unwrap_err().contains("演示"));
		assert!(validate_runtime_input(&entries, Some("rt-1"), &same_dir).is_ok());
		let default_dir = RuntimeInput { data_dir: data_directory().display().to_string(), ..valid.clone() };
		assert!(validate_runtime_input(&entries, None, &default_dir).unwrap_err().contains("默认运行时"));
		let low_port = RuntimeInput { port: Some(80), ..valid.clone() };
		assert!(validate_runtime_input(&entries, None, &low_port).unwrap_err().contains("1024"));
		let same_port = RuntimeInput { port: Some(6100), ..valid.clone() };
		assert!(validate_runtime_input(&entries, None, &same_port).unwrap_err().contains("6100"));
		let relative = RuntimeInput { data_dir: "reman demo".to_string(), ..valid.clone() };
		assert!(validate_runtime_input(&entries, None, &relative).unwrap_err().contains("绝对路径"));
		let unc = RuntimeInput { data_dir: r"\\server\share\reman".to_string(), ..valid };
		assert!(validate_runtime_input(&entries, None, &unc).unwrap_err().contains("本机磁盘"));
	}

	#[test]
	fn notification_client_works_without_an_update_check() {
		init_tls_provider();
		reqwest::blocking::Client::builder().build().unwrap();
	}

	#[test]
	fn notification_suppression_respects_explicit_stop_reminders() {
		let ordinary: DesktopNotification = serde_json::from_str(r#"{"id":1,"kind":"failure","title":"停止"}"#).unwrap();
		assert!(!should_show_notification("default", "default", true, ordinary.show_in_foreground));
		assert!(should_show_notification("default", "default", false, ordinary.show_in_foreground));
		assert!(should_show_notification("rt-1", "default", true, ordinary.show_in_foreground));
		assert!(should_show_notification("rt-1", "default", false, ordinary.show_in_foreground));
		for kind in ["member_stop", "failure"] {
			let reminder: DesktopNotification = serde_json::from_value(serde_json::json!({
				"id": 2, "kind": kind, "title": "停止", "showInForeground": true,
			})).unwrap();
			assert!(should_show_notification("default", "default", true, reminder.show_in_foreground));
			assert!(should_show_notification("default", "default", false, reminder.show_in_foreground));
		}
	}

	#[test]
	fn notification_target_url_keeps_path_query_directive_and_token() {
		let runtime = RuntimeInfo { pid: 1, port: 57550, token: "abc-123".to_string() };
		let directive = serde_json::json!({ "path": "/as/H_1/direct/M_2?message=5", "overview": true });
		let url = notification_target_url(&runtime, Some("/as/H_1/direct/M_2?message=5"), directive.clone()).unwrap();
		assert_eq!(url.path(), "/as/H_1/direct/M_2");
		assert_eq!(url.fragment(), Some("token=abc-123"));
		let pairs: HashMap<String, String> = url.query_pairs().into_owned().collect();
		assert_eq!(pairs.get("message").map(String::as_str), Some("5"));
		let parsed: serde_json::Value = serde_json::from_str(pairs.get("__notify").unwrap()).unwrap();
		assert_eq!(parsed, directive);
		// 非法路径（运行时管理页）不跳转，回到运行时根路径，只保留指令和令牌。
		let fallback = notification_target_url(&runtime, Some("/runtimes"), serde_json::json!({ "terminalId": "T_1" })).unwrap();
		assert_eq!(fallback.path(), "/");
		assert_eq!(fallback.fragment(), Some("token=abc-123"));
		assert!(!valid_notification_path("//evil.example"));
		assert!(!valid_notification_path("/runtimes?x=1"));
		assert!(valid_notification_path("/members/M_1"));
	}

	#[test]
	fn notification_launch_uri_roundtrip_and_rejects_bad_links() {
		let target = NotificationTarget {
			runtime_id: "rt-1".to_string(),
			path: Some("/as/H_1/direct/M_2?message=5".to_string()),
			overview: true,
			terminal_id: Some("T_2".to_string()),
		};
		let url = notification_launch_url(&target).unwrap();
		assert!(url.as_str().starts_with("reman://notification?"));
		assert_eq!(parse_notification_uri(url.as_str()), Some(target));
		let root = NotificationTarget { runtime_id: "default".to_string(), path: None, overview: false, terminal_id: None };
		assert_eq!(parse_notification_uri(notification_launch_url(&root).unwrap().as_str()), Some(root));
		// 运行时管理页不能作为通知目标，不写进协议地址，也解析不出。
		let blocked = NotificationTarget { runtime_id: "default".to_string(), path: Some("/runtimes".to_string()), overview: false, terminal_id: None };
		let blocked_url = notification_launch_url(&blocked).unwrap();
		assert!(!blocked_url.as_str().contains("runtimes"));
		assert_eq!(parse_notification_uri("reman://notification?runtime=default&path=%2Fruntimes").unwrap().path, None);
		assert!(parse_notification_uri("https://example.com/?runtime=default").is_none());
		assert!(parse_notification_uri("reman://other?runtime=default").is_none());
		assert!(parse_notification_uri("reman://notification?path=/members/M_1").is_none());
		assert!(parse_notification_uri("reman://notification?runtime=").is_none());
	}

	#[test]
	fn notification_toast_xml_uses_protocol_activation_and_escapes() {
		let xml = toast_xml(
			"默认 · <A&B>",
			"执行 \"x\" & 'y'\n第二行",
			"reman://notification?runtime=default&path=%2Fmembers%2FM_1",
		);
		assert!(xml.starts_with("<toast activationType=\"protocol\" launch=\"reman://notification?runtime=default&amp;path=%2Fmembers%2FM_1\">"));
		assert!(xml.contains("<text>默认 · &lt;A&amp;B&gt;</text>"));
		assert!(xml.contains("<text>执行 &quot;x&quot; &amp; &apos;y&apos;\n第二行</text>"));
		assert!(!toast_xml("标题", "   ", "reman://notification?runtime=default").contains("<text></text>"));
		assert_eq!(clip_chars("一二三四", 2), "一二…");
	}
}
