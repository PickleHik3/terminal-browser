use std::collections::HashMap;
use std::io::{Read as _, Write as _};
use std::time::{Duration, Instant};

use super::*;
use crate::present::DEVICE_ATTRIBUTES_QUERY;

#[derive(Default)]
struct Env(HashMap<String, String>);

impl Vars for Env {
    fn var(&self, key: &str) -> Option<String> {
        self.0.get(key).cloned()
    }
}

struct PtyTty {
    file: std::fs::File,
    wrapper: Wrapper,
    pending: Vec<u8>,
}

impl Tty for PtyTty {
    fn output(&self) -> io::Result<Output> {
        Ok(Output::new(Box::new(self.file.try_clone()?), Some(self.file.try_clone()?)))
    }

    fn read_reply(
        &mut self,
        timeout_ms: u64,
        keep_input: bool,
        find: &mut dyn FnMut(&[u8]) -> Option<std::ops::Range<usize>>,
    ) -> io::Result<bool> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let start = self.pending.len();
        loop {
            if let Some(range) = find(&self.pending[start..]) {
                if keep_input {
                    self.pending.drain(start + range.start..start + range.end);
                } else {
                    self.pending.truncate(start);
                }
                return Ok(true);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                if !keep_input {
                    self.pending.truncate(start);
                }
                return Ok(false);
            }
            let mut fds = [rustix::event::PollFd::new(&self.file, rustix::event::PollFlags::IN)];
            let timeout = rustix::event::Timespec::try_from(left).unwrap();
            if rustix::event::poll(&mut fds, Some(&timeout))? == 0 {
                continue;
            }
            let mut chunk = [0u8; 256];
            let n = self.file.read(&mut chunk)?;
            self.pending.extend_from_slice(&chunk[..n]);
        }
    }

    fn host_send(&mut self, _message: serde_json::Value) -> io::Result<()> {
        Ok(())
    }

    fn host(&self) -> Option<Host> {
        None
    }

    fn wrapper(&self) -> Wrapper {
        self.wrapper
    }

    fn cell(&self) -> Option<(u32, u32)> {
        None
    }

    fn screen(&self) -> Option<Screen> {
        None
    }
}

fn open_pty() -> (std::fs::File, std::fs::File) {
    let mut master: libc::c_int = 0;
    let mut slave: libc::c_int = 0;
    #[allow(unsafe_code)]
    let ok = unsafe {
        libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut())
    };
    assert_eq!(ok, 0, "openpty failed");
    #[allow(unsafe_code)]
    let (master, slave) = unsafe {
        use std::os::unix::io::FromRawFd as _;
        (std::fs::File::from_raw_fd(master), std::fs::File::from_raw_fd(slave))
    };
    let mut raw = rustix::termios::tcgetattr(&slave).unwrap();
    raw.make_raw();
    rustix::termios::tcsetattr(&slave, rustix::termios::OptionalActions::Now, &raw).unwrap();
    (master, slave)
}

fn graphics_error(seen: &[u8]) -> Option<Vec<u8>> {
    let start = seen.windows(3).rposition(|w| w == b"\x1b_G")? + 3;
    let control = seen[start..].split(|&b| b == b';').next()?;
    let mut action = None;
    let mut id = None;
    for pair in std::str::from_utf8(control).ok()?.split(',') {
        match pair.split_once('=') {
            Some(("a", value)) => action = Some(value),
            Some(("i", value)) => id = value.parse::<u32>().ok(),
            _ => {}
        }
    }
    let error = match action? {
        "q" => "ENOENT:no such medium",
        "f" => "EINVAL:no such action",
        _ => return None,
    };
    Some(format!("\x1b_Gi={};{error}\x1b\\", id?).into_bytes())
}

#[test]
fn two_renderers_in_one_process_name_their_frames_apart() {
    let output = || Output::new(Box::new(io::sink()), None);
    let a = Kitty::blank(output(), Wrapper::None, None);
    let b = Kitty::blank(output(), Wrapper::None, None);
    assert_ne!(a.terminal_id, b.terminal_id);
    assert_ne!(a.shm_name(0), b.shm_name(0));
}

struct FakeTmuxClient {
    attached: std::sync::Arc<std::sync::atomic::AtomicBool>,
    probes: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

fn transport_terminal(
    wrapper: Wrapper,
    attached: bool,
    shared: bool,
    file: bool,
) -> (Kitty, PtyTty, FakeTmuxClient) {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    let (master, slave) = open_pty();
    let tty = PtyTty { file: slave, wrapper, pending: Vec::new() };
    let term = Kitty::blank(tty.output().unwrap(), wrapper, None);
    let client = FakeTmuxClient {
        attached: Arc::new(AtomicBool::new(attached)),
        probes: Arc::new(AtomicUsize::new(0)),
    };
    let attached = client.attached.clone();
    let probes = client.probes.clone();
    let mut reader = master;
    std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut byte = [0u8; 1];
        while reader.read_exact(&mut byte).is_ok() {
            seen.push(byte[0]);
            if !seen.ends_with(b"\x1b\\") {
                continue;
            }
            if let Some(error) = graphics_error(&seen) {
                probes.fetch_add(1, Ordering::SeqCst);
                if attached.load(Ordering::SeqCst) {
                    let (id, supported) = if parse_probe_reply(&error, b"Gi=299;").is_some() {
                        (299, shared)
                    } else {
                        (300, file)
                    };
                    let answer = if supported { "OK" } else { "ENOENT:not found" };
                    if reader
                        .write_all(format!("x\x1b_Gi={id};{answer}\x1b\\").as_bytes())
                        .is_err()
                    {
                        break;
                    }
                }
            }
            seen.clear();
        }
    });
    (term, tty, client)
}

#[test]
fn unanswered_tmux_transport_is_retried_on_focus() {
    for (shared, expected) in [(true, FrameTransport::Shared), (false, FrameTransport::File)] {
        let (mut term, mut tty, client) = transport_terminal(Wrapper::Tmux, false, shared, true);
        term.transport = term
            .probe_transport(&mut tty, &Env::default())
            .unwrap();
        assert!(term.frames_are_inline());
        assert_eq!(term.transport_retry, TransportRetry::Ready);
        client.attached.store(true, std::sync::atomic::Ordering::SeqCst);
        term.retry_frame_transport(&mut tty, true).unwrap();
        assert_eq!(term.transport, expected);
        assert_eq!(term.transport_retry, TransportRetry::Settled);
        assert!(
            tty.pending.starts_with(b"x") && tty.pending.iter().all(|&b| b == b'x'),
            "keys typed beside the replies stay in the input: {:?}",
            tty.pending
        );
    }
}

#[test]
fn settled_transports_are_not_retried() {
    for (wrapper, attached, setting, expected) in [
        (Wrapper::Tmux, true, None, FrameTransport::Inline),
        (Wrapper::None, false, None, FrameTransport::Inline),
        (Wrapper::Tmux, false, Some(("SSH_CONNECTION", "remote")), FrameTransport::Inline),
        (Wrapper::Tmux, false, Some(("TERMINAL_BROWSER_FRAMES", "inline")), FrameTransport::Inline),
        (Wrapper::Tmux, false, Some(("TERMINAL_BROWSER_FRAMES", "shm")), FrameTransport::Shared),
        (Wrapper::Tmux, false, Some(("TERMINAL_BROWSER_FRAMES", "file")), FrameTransport::File),
    ] {
        let (mut term, mut tty, client) = transport_terminal(wrapper, attached, false, false);
        let env = Env(setting.into_iter().map(|(key, value)| (key.into(), value.into())).collect());
        term.transport = term.probe_transport(&mut tty, &env).unwrap();
        assert_eq!(term.transport, expected, "{wrapper:?} {setting:?}");
        assert_eq!(term.transport_retry, TransportRetry::Settled, "{wrapper:?} {setting:?}");
        let probes = client.probes.load(std::sync::atomic::Ordering::SeqCst);
        term.retry_frame_transport(&mut tty, true).unwrap();
        term.retry_frame_transport(&mut tty, false).unwrap();
        assert_eq!(client.probes.load(std::sync::atomic::Ordering::SeqCst), probes);
        assert_eq!(term.transport, expected);
    }
}

#[test]
fn unanswered_retries_are_bounded() {
    use std::sync::atomic::Ordering;
    let (mut term, mut tty, client) = transport_terminal(Wrapper::Tmux, false, false, false);
    term.transport = term
        .probe_transport(&mut tty, &Env::default())
        .unwrap();
    assert_eq!(client.probes.load(Ordering::SeqCst), 2);

    term.retry_frame_transport(&mut tty, false).unwrap();
    assert_eq!(client.probes.load(Ordering::SeqCst), 4, "the first resize asks again");
    term.retry_frame_transport(&mut tty, false).unwrap();
    assert_eq!(client.probes.load(Ordering::SeqCst), 4, "a resize within a second does not");

    term.retry_frame_transport(&mut tty, true).unwrap();
    assert_eq!(client.probes.load(Ordering::SeqCst), 6, "a focus-in asks right away");
    assert_eq!(term.transport_retry, TransportRetry::Settled);
    term.retry_frame_transport(&mut tty, true).unwrap();
    term.retry_frame_transport(&mut tty, false).unwrap();
    assert_eq!(client.probes.load(Ordering::SeqCst), 6, "a silent focus-in ends the retries");
    assert!(term.frames_are_inline());
}

#[test]
fn the_image_rate_env_var_reads_auto_uncapped_or_megabytes_and_ignores_the_rest() {
    let forced = |value: &str| forced_image_rate(&Env(HashMap::from([("TERMINAL_BROWSER_IMAGE_RATE".to_string(), value.to_string())])));
    assert_eq!(forced("auto"), Some(ForcedImageRate::Auto));
    assert_eq!(forced("uncapped"), Some(ForcedImageRate::Uncapped));
    assert_eq!(forced(" 0.5 "), Some(ForcedImageRate::BytesPerSec(500_000.0)));
    assert_eq!(forced("300"), Some(ForcedImageRate::BytesPerSec(300_000_000.0)));
    for bad in ["fast", "0", "-1", "inf", ""] {
        assert_eq!(forced(bad), None, "accepted {bad:?}");
    }
    assert_eq!(forced_image_rate(&Env::default()), None);
}

fn ssh_terminal(answer: Option<&'static [u8]>, delay: Duration) -> (Kitty, PtyTty) {
    let (master, slave) = open_pty();
    let tty = PtyTty { file: slave, wrapper: Wrapper::None, pending: Vec::new() };
    let term = Kitty::blank(tty.output().unwrap(), Wrapper::None, None);
    let mut reader = master;
    std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut byte = [0u8; 1];
        while reader.read_exact(&mut byte).is_ok() {
            seen.push(byte[0]);
            if seen.ends_with(b"\x1b[c") {
                seen.clear();
                std::thread::sleep(delay);
                if let Some(answer) = answer
                    && reader.write_all(answer).is_err()
                {
                    break;
                }
            }
        }
    });
    (term, tty)
}

fn ssh_env() -> Env {
    Env(HashMap::from([("SSH_CONNECTION".to_string(), "100.64.0.2 51000 100.64.0.1 22".to_string())]))
}

#[test]
fn over_ssh_the_identity_probe_waits_for_a_slow_answer_and_keeps_typed_keys() {
    let (mut term, mut tty) = ssh_terminal(
        Some(b"x\x1bP>|termux-launcher(2.0.1) (libghostty-vt 1.0)\x1b\\\x1b[?62;22cy"),
        Duration::from_millis(600),
    );
    let identity = term.probe_identity(&mut tty, &ssh_env()).unwrap();
    assert_eq!(identity, present::Identity::TermuxLauncher { version: (2, 0, 1), fast_core: true });
    assert!(term.answers_device_attributes);
    let mut rest = tty.pending.clone();
    let deadline = Instant::now() + Duration::from_millis(500);
    while rest.len() < 2 && Instant::now() < deadline {
        let mut chunk = [0u8; 16];
        let n = tty.file.read(&mut chunk).unwrap();
        rest.extend_from_slice(&chunk[..n]);
    }
    assert_eq!(rest, b"xy", "keys typed beside the answers stay in the input");
}

#[test]
fn over_ssh_a_terminal_without_a_version_answer_ends_the_probe_at_its_attributes() {
    let (mut term, mut tty) = ssh_terminal(Some(b"\x1b[?62c"), Duration::from_millis(300));
    let started = Instant::now();
    let identity = term.probe_identity(&mut tty, &ssh_env()).unwrap();
    assert_eq!(identity, present::Identity::Unknown);
    assert!(term.answers_device_attributes);
    assert!(started.elapsed() < Duration::from_millis(1500), "took {:?}", started.elapsed());
}

#[test]
fn over_ssh_a_silent_terminal_gets_unpaced_inline_frames() {
    let (mut term, mut tty) = ssh_terminal(None, Duration::ZERO);
    let env = ssh_env();
    term.transport = term.probe_transport(&mut tty, &env).unwrap();
    assert!(term.frames_are_inline());
    term.identity = term.probe_identity(&mut tty, &env).unwrap();
    assert_eq!(term.identity, present::Identity::Unknown);
    term.choose_pacing(&env);
    assert!(!term.pacing.on());
}

#[test]
fn over_ssh_each_frame_asks_for_an_answer_and_holds_the_next_until_it_comes() {
    let (mut term, mut tty) = ssh_terminal(Some(b"\x1b[?62c"), Duration::ZERO);
    let env = ssh_env();
    term.transport = term.probe_transport(&mut tty, &env).unwrap();
    term.identity = term.probe_identity(&mut tty, &env).unwrap();
    term.choose_pacing(&env);
    assert!(term.pacing.on());
    assert_eq!(term.frame_hold(), None);
    term.write_synchronized(b"frame").unwrap();
    assert!(term.frame_hold().is_some(), "the next frame waits for the terminal");
    term.terminal_caught_up();
    assert_eq!(term.frame_hold(), None);
}

#[test]
fn local_frames_carry_no_answer_request() {
    let (master, slave) = open_pty();
    let mut term = Kitty::blank(Output::new(Box::new(slave), None), Wrapper::None, None);
    term.choose_pacing(&Env::default());
    term.write_synchronized(b"frame").unwrap();
    let mut buf = [0u8; 64];
    let n = (&master).read(&mut buf).unwrap();
    assert_eq!(&buf[..n], b"\x1b[?2026hframe\x1b[?2026l");
    assert_eq!(term.frame_hold(), None);
}

#[test]
fn ssh_from_this_machine_still_probes_frame_files() {
    let local = Env(HashMap::from([("SSH_CONNECTION".to_string(), "127.0.0.1 51000 127.0.0.1 22".to_string())]));
    assert!(present::over_ssh(&local));
    assert!(!present::ssh_from_another_machine(&local));
    assert!(present::ssh_from_another_machine(&ssh_env()));
    assert!(present::ssh_from_another_machine(&Env(HashMap::from([("SSH_TTY".to_string(), "/dev/pts/3".to_string())]))));
    assert!(!present::ssh_from_another_machine(&Env::default()));
}

fn launcher_env() -> Env {
    Env(HashMap::from([("TERM_PROGRAM".to_string(), "termux-launcher".to_string())]))
}

#[test]
fn a_busy_launcher_still_gets_frame_files_and_is_known_by_its_own_answer() {
    let (mut term, mut tty) = ssh_terminal(
        Some(b"\x1bP>|termux-launcher(2.0.1)\x1b\\\x1b[?62;22c"),
        Duration::from_millis(600),
    );
    assert_eq!(
        term.probe_identity(&mut tty, &launcher_env()).unwrap(),
        present::Identity::TermuxLauncher { version: (2, 0, 1), fast_core: false }
    );

    let (master, slave) = open_pty();
    let mut tty = PtyTty { file: slave, wrapper: Wrapper::None, pending: Vec::new() };
    let mut answering = master.try_clone().unwrap();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(600));
        answering.write_all(b"\x1b_Gi=300;OK\x1b\\").unwrap();
    });
    let mut term = Kitty::blank(tty.output().unwrap(), Wrapper::None, None);
    term.launcher = true;
    assert_eq!(term.probe_frame_file(&mut tty).unwrap(), Some(true));
}

#[test]
fn launcher_frames_are_not_paced() {
    let (mut term, mut tty) = ssh_terminal(Some(b"\x1b[?62;22c"), Duration::ZERO);
    let env = launcher_env();
    term.identity = term.probe_identity(&mut tty, &env).unwrap();
    assert!(term.answers_device_attributes);
    term.choose_pacing(&env);
    assert!(!term.pacing.on());
}

// A pane whose device attributes and graphics answers come `attributes` and `graphics` after each
// query, or never.
fn pane(attributes: Option<Duration>, graphics: Option<Duration>) -> (Kitty, PtyTty) {
    let (master, slave) = open_pty();
    let tty = PtyTty { file: slave, wrapper: Wrapper::None, pending: Vec::new() };
    let mut term = Kitty::blank(tty.output().unwrap(), Wrapper::None, None);
    term.launcher = true;
    let mut reader = master;
    std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut byte = [0u8; 1];
        while reader.read_exact(&mut byte).is_ok() {
            seen.push(byte[0]);
            let (delay, answer) = if seen.ends_with(DEVICE_ATTRIBUTES_QUERY) {
                (attributes, &b"\x1b[?62;22c"[..])
            } else if seen.ends_with(b"\x1b\\") && graphics_error(&seen).is_some() {
                (graphics, &b"k\x1b_Gi=300;OK\x1b\\"[..])
            } else {
                continue;
            };
            seen.clear();
            let Some(delay) = delay else { continue };
            let mut out = reader.try_clone().unwrap();
            if delay.is_zero() {
                out.write_all(answer).unwrap();
            } else {
                std::thread::spawn(move || {
                    std::thread::sleep(delay);
                    let _ = out.write_all(answer);
                });
            }
        }
    });
    (term, tty)
}

#[test]
fn a_multiplexer_that_drops_the_graphics_query_does_not_hold_up_the_start() {
    let (mut term, mut tty) = pane(Some(Duration::ZERO), None);
    let started = Instant::now();
    assert_eq!(term.probe_frame_file(&mut tty).unwrap(), None);
    assert!(started.elapsed() < Duration::from_millis(1000), "took {:?}", started.elapsed());
    assert!(tty.pending.is_empty(), "left in the input: {:?}", tty.pending);
}

#[test]
fn a_multiplexer_that_answers_the_attributes_itself_still_passes_the_graphics_answer_on() {
    let (mut term, mut tty) = pane(Some(Duration::ZERO), Some(Duration::from_millis(120)));
    assert_eq!(term.probe_frame_file(&mut tty).unwrap(), Some(true));
}

#[test]
fn the_launchers_answers_leave_only_typed_keys_in_the_input() {
    let (mut term, mut tty) = pane(Some(Duration::ZERO), Some(Duration::ZERO));
    assert_eq!(term.probe_frame_file(&mut tty).unwrap(), Some(true));
    assert_eq!(tty.pending, b"k");
}

fn handed_patch(term: &mut Kitty, value: u8) -> crate::kitty::Handed {
    term.hand_off_payload(crate::kitty::Medium::Temporary, 16, |out| out.fill(value)).unwrap()
}

#[test]
fn the_launcher_gets_patches_in_one_file_and_says_when_it_has_read_them() {
    let (master, slave) = open_pty();
    let mut term = Kitty::blank(Output::new(Box::new(slave), None), Wrapper::None, None);
    term.identity = present::Identity::TermuxLauncher { version: (2, 0, 1), fast_core: true };
    term.answers_device_attributes = true;
    let sent = |term: &mut Kitty| {
        term.write_synchronized(b"frame").unwrap();
        let mut buf = [0u8; 64];
        let n = (&master).read(&mut buf).unwrap();
        buf[..n].ends_with(DEVICE_ATTRIBUTES_QUERY)
    };
    assert!(!sent(&mut term), "nothing was handed over");

    let first = handed_patch(&mut term, 1);
    let second = handed_patch(&mut term, 2);
    assert_eq!((first.medium, first.part), (crate::kitty::Medium::File, Some((0, 16))));
    assert_eq!((&second.name, second.part), (&first.name, Some((16, 16))));
    assert_eq!(std::fs::read(&first.name).unwrap(), [[1u8; 16], [2u8; 16]].concat());
    assert!(sent(&mut term));
    assert_eq!(handed_patch(&mut term, 3).part, Some((32, 16)), "the first two may not have been read yet");
    assert!(!sent(&mut term), "one question is out already");
    term.terminal_caught_up();
    assert!(sent(&mut term), "the third patch has not been asked about");
    term.terminal_caught_up();
    assert_eq!(handed_patch(&mut term, 4).part, Some((0, 16)));

    term.close();
    assert!(!std::path::Path::new(&first.name).exists());
}

#[test]
fn other_terminals_get_a_temporary_file_for_each_patch() {
    let (_master, slave) = open_pty();
    let mut term = Kitty::blank(Output::new(Box::new(slave), None), Wrapper::None, None);
    term.identity = present::Identity::Kitty { version: (0, 48, 0) };
    term.answers_device_attributes = true;
    let first = handed_patch(&mut term, 1);
    let second = handed_patch(&mut term, 2);
    assert_eq!((first.medium, first.part), (crate::kitty::Medium::Temporary, None));
    assert_ne!(first.name, second.name);
    term.close();
    assert!(!std::path::Path::new(&first.name).exists());
}
