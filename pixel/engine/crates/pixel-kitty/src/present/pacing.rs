use std::time::{Duration, Instant};

// Every terminal answers a device attributes query, and answers it only after it has read all the
// output sent before it, so its answer after a frame says the terminal has taken in that frame.
pub(crate) const DEVICE_ATTRIBUTES_QUERY: &[u8] = b"\x1b[c";

// A frame whose answer never comes holds the next one back this long at most.
const ANSWER_WAIT: Duration = Duration::from_secs(3);

#[derive(Debug, Default)]
pub(crate) struct Pacing {
    on: bool,
    sent: u64,
    answered: u64,
    last_sent: Option<Instant>,
}

impl Pacing {
    pub(crate) fn start(&mut self) {
        self.on = true;
    }

    pub(crate) fn on(&self) -> bool {
        self.on
    }

    pub(crate) fn hold_until(&self) -> Option<Instant> {
        if !self.on || self.answered >= self.sent {
            return None;
        }
        self.last_sent.map(|at| at + ANSWER_WAIT)
    }

    pub(crate) fn gave_up_waiting(&mut self, now: Instant) -> bool {
        let overdue = self.hold_until().is_some_and(|until| now >= until);
        if overdue {
            self.answered = self.sent;
        }
        overdue
    }

    pub(crate) fn sent(&mut self, now: Instant) {
        if self.on {
            self.sent += 1;
            self.last_sent = Some(now);
        }
    }

    pub(crate) fn answered(&mut self) {
        if self.answered < self.sent {
            self.answered += 1;
        }
    }
}

pub(crate) fn find_device_attributes(buf: &[u8]) -> Option<std::ops::Range<usize>> {
    let mut from = 0;
    while let Some(at) = buf[from..].windows(3).position(|w| w == b"\x1b[?").map(|pos| from + pos) {
        let params = buf[at + 3..].iter().take_while(|&&b| b.is_ascii_digit() || b == b';').count();
        let end = at + 3 + params;
        if buf.get(end) == Some(&b'c') {
            return Some(at..end + 1);
        }
        from = at + 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sent_frame_holds_the_next_until_the_terminal_answers() {
        let mut pacing = Pacing::default();
        let now = Instant::now();
        pacing.sent(now);
        assert_eq!(pacing.hold_until(), None, "pacing that is off never holds");

        pacing.start();
        pacing.sent(now);
        assert_eq!(pacing.hold_until(), Some(now + ANSWER_WAIT));
        pacing.answered();
        assert_eq!(pacing.hold_until(), None);
        pacing.answered();
        pacing.sent(now);
        assert!(pacing.hold_until().is_some(), "an answer that came early does not count for a later frame");
    }

    #[test]
    fn a_missing_answer_holds_frames_back_only_for_a_bounded_time() {
        let mut pacing = Pacing::default();
        pacing.start();
        let now = Instant::now();
        pacing.sent(now);
        pacing.sent(now);
        pacing.answered();
        assert!(!pacing.gave_up_waiting(now + ANSWER_WAIT / 2));
        assert!(pacing.hold_until().is_some());
        assert!(pacing.gave_up_waiting(now + ANSWER_WAIT));
        assert_eq!(pacing.hold_until(), None);
        pacing.answered();
        pacing.sent(now);
        assert!(pacing.hold_until().is_some(), "a late answer after giving up does not release the next frame");
    }

    #[test]
    fn device_attribute_answers_are_found_whole_and_alone() {
        let buf = b"a\x1b[?1u\x1b[?62;22;52cb";
        let range = find_device_attributes(buf).unwrap();
        assert_eq!(&buf[range], b"\x1b[?62;22;52c");
        assert_eq!(find_device_attributes(b"\x1b[?62;22"), None, "answer mid-arrival");
        assert_eq!(find_device_attributes(b"\x1b[?1016;1$y"), None);
        assert_eq!(find_device_attributes(b"\x1b[1;2R"), None);
        assert_eq!(find_device_attributes(b"\x1b[?c").map(|r| r.len()), Some(4));
    }
}
