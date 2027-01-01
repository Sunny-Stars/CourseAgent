//! One native entry point. Pass credentials to the worker via an anonymous pipe.
use std::ffi::c_void;
use std::io::{self, Write};
use std::os::windows::io::AsRawHandle;
use std::process::{Command, Stdio, exit};
use std::time::{Duration, Instant};

type Handle = *mut c_void;
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(attr: Handle, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: u32, info: Handle, len: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, proc: Handle) -> i32;
    fn CloseHandle(h: Handle) -> i32;
}

struct Job(Handle);
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

// The six-argument protocol does not include a deadline. Keep both watchdogs
// on the same clock and leave room for cleanup and the Runner's result check.
fn deadlines(value: Option<&str>) -> Option<(u64, u64)> {
    let total = value.unwrap_or("180").parse::<u64>().ok()?;
    (20..=3600).contains(&total).then(|| (total - 15, total - 5))
}

fn run() -> io::Result<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--help"] || args == ["-h"] {
        println!(
            "agent.exe --baseurl <url> --key <credential> prompt \"<question>\"\nagent.exe --check\nHB_TASK_TIMEOUT_SECONDS: total seconds (20..3600, default 180)"
        );
        return Ok(0);
    }
    if args != ["--check"]
        && (args.len() != 6 || args[0] != "--baseurl" || args[2] != "--key" || args[4] != "prompt")
    {
        return Err(io::Error::other("arguments"));
    }
    let configured = std::env::var_os("HB_TASK_TIMEOUT_SECONDS");
    let Some((work, hard)) = deadlines(configured.as_ref().map(|v| v.to_str().unwrap_or(""))) else {
        eprintln!("CourseAgent: invalid HB_TASK_TIMEOUT_SECONDS (expected 20..3600)");
        return Ok(2);
    };
    let start = Instant::now();
    let exe = std::env::current_exe()?;
    let root = exe.parent().unwrap();
    let mut command = Command::new(root.join("bin/node.exe"));
    if args == ["--check"] {
        command.env("NO_PROXY", "127.0.0.1,localhost,::1");
    }
    command
        .arg("--use-env-proxy")
        .arg(root.join("app/src/main.ts"))
        .stdin(Stdio::piped())
        .env("COURSE_WORK_TIMEOUT_MS", (work * 1000).to_string())
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
        .env_remove("NODE_DEBUG")
        .env_remove("DEEPSEEK_API_KEY")
        .env_remove("OPENAI_API_KEY");
    for name in [
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "CURL_CA_BUNDLE",
    ] {
        if let Some(path) = std::env::var_os(name).filter(|p| !p.is_empty()) {
            command.env("NODE_EXTRA_CA_CERTS", path);
            break;
        }
    }
    // A Windows x64 job keeps subprocesses tied to the lifetime of the launcher.
    let job = Job(unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) });
    if job.0.is_null() {
        return Err(io::Error::last_os_error());
    }
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, LimitFlags at offset 16.
    let mut info = [0_u64; 18];
    info[2] = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if unsafe { SetInformationJobObject(job.0, 9, info.as_mut_ptr().cast(), 144) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut child = command.spawn()?;
    if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
        let _ = child.kill();
        return Err(io::Error::last_os_error());
    }
    let mut stdin = child.stdin.take().unwrap();
    for arg in args {
        stdin.write_all(&(arg.len() as u32).to_le_bytes())?;
        stdin.write_all(arg.as_bytes())?;
    }
    drop(stdin);
    while start.elapsed() < Duration::from_secs(hard) {
        if let Some(status) = child.try_wait()? {
            return Ok(status.code().unwrap_or(1));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    eprintln!("CourseAgent: launcher_timeout after {hard}s");
    Ok(124)
}

#[test]
fn deadlines_share_one_budget() {
    assert_eq!(deadlines(None), Some((165, 175)));
    assert_eq!(deadlines(Some("600")), Some((585, 595)));
    assert_eq!(deadlines(Some("20")), Some((5, 15)));
    for invalid in ["0", "19", "3601", "-1", "abc", "0.5", ""] {
        assert_eq!(deadlines(Some(invalid)), None);
    }
}

fn main() {
    match run() {
        Ok(code) => exit(code),
        Err(_) => {
            eprintln!(
                "Agent startup failed. Run agent.exe --help and check the extracted directory."
            );
            exit(2);
        }
    }
}
