//! Small console launcher for the packaged runtime. No desktop process is involved.
use std::{env, ffi::OsString, io, os::windows::ffi::OsStringExt, process::{self, Command}};

#[link(name = "kernel32")]
extern "system" {
    fn GetCommandLineW() -> *const u16;
    fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
}

// cmd.exe and Windows PowerShell can both pass a data directory as "C:\My Data\".
// Quotes group spaces, but a backslash is always part of the Windows path, not an
// escape for its closing quote. '=' ',' and ';' are ordinary characters here.
fn arguments(raw: &[u16]) -> io::Result<Vec<OsString>> {
    let mut argv = Vec::new();
    let mut token = Vec::new();
    let (mut started, mut quoted) = (false, false);
    for &ch in raw {
        match ch {
            34 => { started = true; quoted = !quoted; }
            9 | 32 if !quoted => {
                if started {
                    argv.push(OsString::from_wide(&token));
                    token.clear();
                    started = false;
                }
            }
            _ => { started = true; token.push(ch); }
        }
    }
    if quoted { return Err(io::Error::new(io::ErrorKind::InvalidInput, "unclosed quote in remrt arguments")); }
    if started { argv.push(OsString::from_wide(&token)); }
    Ok(argv)
}

// The child receives Ctrl+C in the same console and stops gracefully. The launcher
// only waits for its exit; this handler is not inherited by the child.
unsafe extern "system" fn console_event(event: u32) -> i32 { i32::from(event == 0) }

fn launch() -> io::Result<i32> {
    let raw = unsafe {
        let ptr = GetCommandLineW();
        let len = (0..).find(|&index| *ptr.add(index) == 0).unwrap();
        std::slice::from_raw_parts(ptr, len)
    };
    let args = arguments(raw)?;
    let exe = env::current_exe()?;
    let runtime = exe.parent().and_then(|dir| dir.parent())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "cannot locate the bundled Reman runtime"))?;
    unsafe { SetConsoleCtrlHandler(Some(console_event), 1); }
    let status = Command::new(runtime.join("node.exe"))
        .arg("--disable-warning=ExperimentalWarning")
        .arg(runtime.join("src").join("main.bundle.mjs"))
        .arg("--remrt")
        .args(args.into_iter().skip(1))
        .status()?;
    Ok(status.code().unwrap_or(1))
}

fn main() {
    match launch() {
        Ok(code) => process::exit(code),
        Err(error) => { eprintln!("remrt: {error}"); process::exit(1); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> Vec<OsString> { arguments(&raw.encode_utf16().collect::<Vec<_>>()).unwrap() }

    #[test]
    fn retains_windows_paths_and_remaining_arguments() {
        let expected = [r"C:\Program Files\remrt.exe", "start", "--data-dir", r"C:\My Data\", "--port", "6200"];
        assert_eq!(parse(r#""C:\Program Files\remrt.exe" start --data-dir "C:\My Data\" --port 6200"#), expected);
        assert_eq!(parse(r#"remrt.exe init --data-dir data=,; "#), ["remrt.exe", "init", "--data-dir", "data=,;"]);
        assert_eq!(parse(r#"remrt.exe init --data-dir="C:\My Data\""#), ["remrt.exe", "init", r"--data-dir=C:\My Data\"]);
        assert_eq!(parse(r#"remrt.exe init --data-dir """#), ["remrt.exe", "init", "--data-dir", ""]);
        assert!(arguments(&"remrt.exe init --data-dir \"no end".encode_utf16().collect::<Vec<_>>()).is_err());
    }
}
