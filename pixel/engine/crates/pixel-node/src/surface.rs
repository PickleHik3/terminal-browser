use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use std::sync::Arc;

use pixel_core::surfaces::{Rect, ScrollTree};

pub enum SurfacePixels {
    #[cfg(target_os = "macos")]
    IoSurface(crate::iosurface::RetainedSurface),
    Shm(crate::shm::ShmSurface),
    Owned {
        bgra: Vec<u8>,
        width: u32,
        height: u32,
    },
}

pub struct SurfaceFrame {
    pub id: u32,
    pub pixels: SurfacePixels,
    pub damage: Option<Vec<Rect>>,
    pub scroll_tree: Option<Arc<ScrollTree>>,
}

pub enum SurfaceCommand {
    Frame(SurfaceFrame),
    Remove(u32),
}

enum Pending {
    Frame(SurfaceFrame),
    Remove,
}

#[derive(Default)]
struct Slot {
    pending: Option<Pending>,
    spare: Option<Vec<u8>>,
    whole: Option<(u32, u32)>,
}

#[derive(Default)]
pub struct SurfaceMailbox {
    slots: Mutex<HashMap<u32, Slot>>,
    submitted: AtomicU64,
    coalesced: AtomicU64,
    carried: AtomicU64,
    lost: AtomicU64,
    presented: AtomicU64,
    rows: AtomicU64,
}

impl SurfaceMailbox {
    pub fn submit(&self, id: u32, pixels: SurfacePixels, damage: Option<Rect>, scroll_tree: Option<Arc<ScrollTree>>) {
        let mut slots = self.slots.lock().unwrap_or_else(|error| error.into_inner());
        let slot = slots.entry(id).or_default();
        slot.whole = match &pixels {
            SurfacePixels::Owned { width, height, .. } => Some((*width, *height)),
            _ => None,
        };
        let damage: Option<Vec<Rect>> = match slot.pending.take() {
            Some(Pending::Frame(dropped)) => {
                self.coalesced.fetch_add(1, Ordering::Relaxed);
                if let SurfacePixels::Owned { bgra, .. } = dropped.pixels {
                    slot.spare = Some(bgra);
                }
                match (dropped.damage, damage) {
                    // wait, so it pushes damage to a damage list? eh?
                    (Some(mut list), Some(b)) => {
                        self.carried.fetch_add(1, Ordering::Relaxed);
                        list.push(b);
                        // then it coalesces? we must be performing the compare soon?
                        Some(list)
                    }
                    _ => {
                        self.lost.fetch_add(1, Ordering::Relaxed);
                        None
                    }
                }
            }
            Some(Pending::Remove) | None => damage.map(|rect| vec![rect]),
        };
        slot.pending = Some(Pending::Frame(SurfaceFrame { id, pixels, damage, scroll_tree }));
        self.submitted.fetch_add(1, Ordering::Relaxed);
    }

    /// Updates one area of a surface from that area's pixels alone. False when the surface has not
    /// had a whole frame of this size, which must come first.
    pub fn patch(&self, id: u32, area: Rect, area_bgra: &[u8], width: u32, height: u32) -> bool {
        let row_bytes = area.w as usize * 4;
        if area.is_empty()
            || area.clamped(width, height) != area
            || area_bgra.len() < row_bytes * area.h as usize
        {
            return false;
        }
        let mut slots = self.slots.lock().unwrap_or_else(|error| error.into_inner());
        let slot = slots.entry(id).or_default();
        if slot.whole != Some((width, height)) {
            return false;
        }
        let (mut bgra, damage) = match slot.pending.take() {
            Some(Pending::Frame(SurfaceFrame { pixels: SurfacePixels::Owned { bgra, .. }, damage, .. })) => {
                self.coalesced.fetch_add(1, Ordering::Relaxed);
                (bgra, damage.map(|mut list| {
                    list.push(area);
                    list
                }))
            }
            _ => {
                // Only the damaged area of a frame is read, so the rest may hold an older frame.
                let mut bgra = slot.spare.take().unwrap_or_default();
                bgra.resize(width as usize * height as usize * 4, 0);
                (bgra, Some(vec![area]))
            }
        };
        let stride = width as usize * 4;
        for (row, source) in area_bgra.chunks_exact(row_bytes).take(area.h as usize).enumerate() {
            let start = (area.y as usize + row) * stride + area.x as usize * 4;
            bgra[start..start + row_bytes].copy_from_slice(source);
        }
        slot.pending = Some(Pending::Frame(SurfaceFrame {
            id,
            pixels: SurfacePixels::Owned { bgra, width, height },
            damage,
            scroll_tree: None,
        }));
        self.submitted.fetch_add(1, Ordering::Relaxed);
        true
    }

    pub fn take_spare(&self, id: u32) -> Vec<u8> {
        let mut slots = self.slots.lock().unwrap_or_else(|error| error.into_inner());
        slots
            .entry(id)
            .or_default()
            .spare
            .take()
            .unwrap_or_default()
    }

    pub fn remove(&self, id: u32) {
        let mut slots = self.slots.lock().unwrap_or_else(|error| error.into_inner());
        let slot = slots.entry(id).or_default();
        slot.pending = Some(Pending::Remove);
        slot.whole = None;
    }

    pub fn take(&self) -> Vec<SurfaceCommand> {
        let mut slots = self.slots.lock().unwrap_or_else(|error| error.into_inner());
        slots
            .iter_mut()
            .filter_map(|(&id, slot)| match slot.pending.take()? {
                Pending::Frame(frame) => Some(SurfaceCommand::Frame(frame)),
                Pending::Remove => Some(SurfaceCommand::Remove(id)),
            })
            .collect()
    }

    pub fn recycle(&self, frame: SurfaceFrame, rows: u32) {
        self.presented.fetch_add(1, Ordering::Relaxed);
        self.rows.fetch_add(u64::from(rows), Ordering::Relaxed);
        if let SurfacePixels::Owned { bgra, .. } = frame.pixels {
            let mut slots = self.slots.lock().unwrap_or_else(|error| error.into_inner());
            let slot = slots.entry(frame.id).or_default();
            if slot.spare.is_none() {
                slot.spare = Some(bgra);
            }
        }
    }

    /// Running totals of dropped frames whose damage survived, and whose damage did not.
    pub fn dropped(&self) -> (u64, u64) {
        (self.carried.load(Ordering::Relaxed), self.lost.load(Ordering::Relaxed))
    }

    pub fn stats(&self) -> (u64, u64, u64, u64) {
        (
            self.submitted.load(Ordering::Relaxed),
            self.coalesced.load(Ordering::Relaxed),
            self.presented.load(Ordering::Relaxed),
            self.rows.load(Ordering::Relaxed),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned(byte: u8) -> SurfacePixels {
        SurfacePixels::Owned {
            bgra: vec![byte; 4],
            width: 1,
            height: 1,
        }
    }

    fn rect(x: u32, w: u32) -> Rect {
        Rect { x, y: 0, w, h: 1 }
    }

    #[test]
    fn keeps_only_the_latest_unpresented_frame() {
        let mailbox = SurfaceMailbox::default();
        mailbox.submit(1, owned(1), Some(rect(0, 1)), None);
        mailbox.submit(1, owned(2), Some(rect(0, 1)), None);
        let commands = mailbox.take();
        assert_eq!(commands.len(), 1);
        let SurfaceCommand::Frame(frame) = &commands[0] else {
            panic!("expected a frame");
        };
        let SurfacePixels::Owned { bgra, .. } = &frame.pixels else {
            panic!("expected owned pixels");
        };
        assert_eq!(bgra, &[2, 2, 2, 2]);
        assert_eq!(mailbox.stats().1, 1);
    }

    #[test]
    fn dropping_a_frame_keeps_its_damage_as_separate_rects() {
        let mailbox = SurfaceMailbox::default();
        mailbox.submit(1, owned(1), Some(rect(0, 2)), None);
        mailbox.submit(1, owned(2), Some(rect(8, 2)), None);
        let commands = mailbox.take();
        let SurfaceCommand::Frame(frame) = &commands[0] else {
            panic!("expected a frame");
        };
        assert_eq!(frame.damage, Some(vec![rect(0, 2), rect(8, 2)]));
    }

    #[test]
    fn an_unknown_damage_region_poisons_the_union() {
        let mailbox = SurfaceMailbox::default();
        mailbox.submit(1, owned(1), None, None);
        mailbox.submit(1, owned(2), Some(rect(8, 2)), None);
        let commands = mailbox.take();
        let SurfaceCommand::Frame(frame) = &commands[0] else {
            panic!("expected a frame");
        };
        assert_eq!(frame.damage, None);
    }

    fn frame(command: &SurfaceCommand) -> (&[u8], &Option<Vec<Rect>>) {
        let SurfaceCommand::Frame(SurfaceFrame { pixels: SurfacePixels::Owned { bgra, .. }, damage, .. }) = command else {
            panic!("expected a frame of owned pixels");
        };
        (bgra, damage)
    }

    fn row(bytes: [u8; 3]) -> SurfacePixels {
        SurfacePixels::Owned { bgra: bytes.iter().flat_map(|&b| [b; 4]).collect(), width: 3, height: 1 }
    }

    #[test]
    fn an_area_is_refused_until_a_whole_frame_of_that_size_came() {
        let mailbox = SurfaceMailbox::default();
        assert!(!mailbox.patch(1, rect(1, 1), &[9; 4], 3, 1), "nothing there yet");
        mailbox.submit(1, row([1, 2, 3]), None, None);
        assert!(mailbox.patch(1, rect(1, 1), &[9; 4], 3, 1));
        assert!(!mailbox.patch(1, rect(1, 1), &[9; 4], 4, 1), "the view was resized");
        assert!(!mailbox.patch(1, rect(2, 2), &[9; 8], 3, 1), "outside the surface");
        assert!(!mailbox.patch(1, rect(0, 2), &[9; 4], 3, 1), "too few pixels");
        mailbox.remove(1);
        assert!(!mailbox.patch(1, rect(1, 1), &[9; 4], 3, 1), "the surface was cleared");
    }

    #[test]
    fn an_area_lands_in_the_frame_still_waiting() {
        let mailbox = SurfaceMailbox::default();
        mailbox.submit(1, row([1, 2, 3]), None, None);
        assert!(mailbox.patch(1, rect(1, 1), &[9; 4], 3, 1));
        let commands = mailbox.take();
        let (bgra, damage) = frame(&commands[0]);
        assert_eq!(bgra, &[1, 1, 1, 1, 9, 9, 9, 9, 3, 3, 3, 3]);
        assert_eq!(damage, &None, "the waiting frame was a whole one");
    }

    #[test]
    fn areas_after_a_taken_frame_carry_only_their_own_damage() {
        let mailbox = SurfaceMailbox::default();
        mailbox.submit(1, row([1, 2, 3]), None, None);
        mailbox.take();
        assert!(mailbox.patch(1, rect(0, 1), &[7; 4], 3, 1));
        assert!(mailbox.patch(1, rect(2, 1), &[8; 4], 3, 1));
        let commands = mailbox.take();
        let (bgra, damage) = frame(&commands[0]);
        assert_eq!((&bgra[..4], &bgra[8..]), (&[7u8; 4][..], &[8u8; 4][..]));
        assert_eq!(damage, &Some(vec![rect(0, 1), rect(2, 1)]));
    }

    #[test]
    fn a_dropped_buffer_comes_back_as_scratch() {
        let mailbox = SurfaceMailbox::default();
        mailbox.submit(1, owned(1), None, None);
        mailbox.submit(1, owned(2), None, None);
        assert_eq!(mailbox.take_spare(1).len(), 4);
        assert_eq!(mailbox.take_spare(1).len(), 0);
    }
}
