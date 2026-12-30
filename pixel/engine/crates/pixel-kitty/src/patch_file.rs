use std::collections::VecDeque;
use std::io;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// Patches travel in one file that is written over and over, each at its own offset, so that neither
// side creates or deletes a file for a patch. On a phone a delete can wait on the storage for tens
// of milliseconds, and the terminal does it on the thread that draws. A patch's bytes are left alone
// until the terminal says it has read them.
const CAPACITY: usize = 32 << 20;
const ASK_AGAIN_AFTER: Duration = Duration::from_secs(3);

pub(crate) struct PatchFile {
    file: std::fs::File,
    path: PathBuf,
    capacity: usize,
    head: usize,
    unread: VecDeque<(std::ops::Range<usize>, u64)>,
    seq: u64,
    // What had been handed over at each question the terminal has not answered yet.
    asked: VecDeque<u64>,
    last_asked: Option<Instant>,
}

impl PatchFile {
    pub(crate) fn create(path: PathBuf) -> io::Result<Self> {
        Self::with_capacity(path, CAPACITY)
    }

    fn with_capacity(path: PathBuf, capacity: usize) -> io::Result<Self> {
        let file = std::fs::File::create(&path)?;
        Ok(Self { file, path, capacity, head: 0, unread: VecDeque::new(), seq: 0, asked: VecDeque::new(), last_asked: None })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    fn room_for(&self, len: usize) -> Option<usize> {
        let Some(first_unread) = self.unread.front().map(|(range, _)| range.start) else {
            return (len <= self.capacity).then_some(0);
        };
        if self.head > first_unread {
            if self.head + len <= self.capacity {
                return Some(self.head);
            }
            return (len <= first_unread).then_some(0);
        }
        (self.head + len <= first_unread).then_some(self.head)
    }

    /// Where the patch was put, or nothing when what the terminal has yet to read leaves no room.
    pub(crate) fn put(&mut self, data: &[u8]) -> io::Result<Option<usize>> {
        let Some(at) = self.room_for(data.len()) else { return Ok(None) };
        self.file.write_all_at(data, at as u64)?;
        self.head = at + data.len();
        self.seq += 1;
        self.unread.push_back((at..self.head, self.seq));
        Ok(Some(at))
    }

    /// Whether to ask the terminal, after what is about to be written, if it has read this far.
    pub(crate) fn ask(&mut self, now: Instant) -> bool {
        let waiting = !self.asked.is_empty() && self.last_asked.is_some_and(|at| now < at + ASK_AGAIN_AFTER);
        if waiting || self.unread.is_empty() || self.asked.back() == Some(&self.seq) {
            return false;
        }
        self.asked.push_back(self.seq);
        self.last_asked = Some(now);
        true
    }

    pub(crate) fn answered(&mut self) {
        let Some(read) = self.asked.pop_front() else { return };
        while self.unread.front().is_some_and(|(_, seq)| *seq <= read) {
            self.unread.pop_front();
        }
    }
}

impl Drop for PatchFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str, capacity: usize) -> PatchFile {
        PatchFile::with_capacity(std::env::temp_dir().join(format!("patch-file-{name}-{}", std::process::id())), capacity).unwrap()
    }

    fn bytes(file: &PatchFile, at: usize, len: usize) -> Vec<u8> {
        std::fs::read(file.path()).unwrap()[at..at + len].to_vec()
    }

    #[test]
    fn a_patch_is_not_written_over_until_the_terminal_has_read_it() {
        let mut file = file("unread", 100);
        assert_eq!(file.put(&[1; 40]).unwrap(), Some(0));
        assert!(file.ask(Instant::now()));
        assert_eq!(file.put(&[2; 40]).unwrap(), Some(40));
        assert_eq!(file.put(&[3; 40]).unwrap(), None);
        file.answered();
        assert_eq!(file.put(&[3; 40]).unwrap(), Some(0), "only the first patch was covered by the question");
        assert_eq!(file.put(&[4; 40]).unwrap(), None);
        assert_eq!(bytes(&file, 40, 40), [2; 40]);
        assert_eq!(bytes(&file, 0, 40), [3; 40]);
    }

    #[test]
    fn once_everything_is_read_the_file_starts_over() {
        let mut file = file("over", 100);
        for value in 0..10 {
            assert_eq!(file.put(&[value; 60]).unwrap(), Some(0));
            assert!(file.ask(Instant::now()));
            file.answered();
        }
        assert_eq!(file.put(&[0; 101]).unwrap(), None);
    }

    #[test]
    fn a_full_file_whose_front_is_unread_takes_nothing() {
        let mut file = file("full", 80);
        assert_eq!(file.put(&[1; 40]).unwrap(), Some(0));
        assert!(file.ask(Instant::now()));
        assert_eq!(file.put(&[2; 40]).unwrap(), Some(40));
        file.answered();
        assert_eq!(file.put(&[3; 40]).unwrap(), Some(0));
        assert_eq!(file.put(&[4; 1]).unwrap(), None, "the head has caught up with the oldest unread patch");
    }

    #[test]
    fn one_question_is_out_at_a_time_and_a_silent_terminal_is_asked_again() {
        let mut file = file("ask", 1000);
        let start = Instant::now();
        assert!(!file.ask(start), "nothing to ask about");
        file.put(&[1; 10]).unwrap();
        assert!(file.ask(start));
        file.put(&[2; 10]).unwrap();
        assert!(!file.ask(start + Duration::from_secs(1)));
        assert!(file.ask(start + ASK_AGAIN_AFTER));
        file.answered();
        assert_eq!(file.unread.len(), 1, "the first answer is for the first question");
        file.answered();
        assert!(file.unread.is_empty());
        file.answered();
    }

    #[test]
    fn the_file_goes_when_it_is_dropped() {
        let file = file("gone", 10);
        let path = file.path().to_path_buf();
        assert!(path.exists());
        drop(file);
        assert!(!path.exists());
    }
}
