//! What SQLite says nothing about: a write-ahead log it cannot replay.
//!
//! SQLite reads a log up to the first frame that does not verify and treats the
//! rest as if it had never been written. That is right after a crash, where the
//! tail was never confirmed, and it is also how a damaged log loses a saved
//! draft without an error.
use std::io::{BufReader, Read};
use std::path::Path;

const HEADER: usize = 32;
const FRAME_HEADER: usize = 24;

/// The running checksum of the log format, over whole pairs of words.
fn checksum(data: &[u8], big: bool, sum: &mut [u32; 2]) {
    let word = |bytes: &[u8]| {
        let bytes = bytes.try_into().expect("four bytes");
        if big { u32::from_be_bytes(bytes) } else { u32::from_le_bytes(bytes) }
    };
    for pair in data.chunks_exact(8) {
        sum[0] = sum[0].wrapping_add(word(&pair[..4])).wrapping_add(sum[1]);
        sum[1] = sum[1].wrapping_add(word(&pair[4..])).wrapping_add(sum[0]);
    }
}

fn stored(bytes: &[u8]) -> u32 {
    u32::from_be_bytes(bytes[..4].try_into().expect("four bytes"))
}

/// As much of `into` as the file still holds.
fn fill(file: &mut impl Read, into: &mut [u8]) -> std::io::Result<usize> {
    let mut read = 0;
    while read < into.len() {
        match file.read(&mut into[read..])? {
            0 => break,
            n => read += n,
        }
    }
    Ok(read)
}

/// Why part of the log at `path` cannot be replayed, or None when all of it can.
///
/// Two ordinary states are not damage. Frames with other salts are left from
/// before the last checkpoint, and none of this log's own frames follow them.
/// Frames that do not verify and are followed by no commit belong to a save that
/// never finished.
pub(crate) fn find(path: &Path) -> std::io::Result<Option<String>> {
    let mut file = BufReader::new(std::fs::File::open(path)?);
    let mut header = [0u8; HEADER];
    match fill(&mut file, &mut header)? {
        0 => return Ok(None),
        HEADER => {}
        _ => return Ok(Some("its header is cut off".into())),
    }
    let magic = stored(&header);
    let page = stored(&header[8..]) as usize;
    let big = magic & 1 == 1;
    let mut sum = [0u32; 2];
    checksum(&header[..24], big, &mut sum);
    if magic & !1 != 0x377f_0682
        || !(512..=65536).contains(&page)
        || !page.is_power_of_two()
        || sum != [stored(&header[24..]), stored(&header[28..])]
    {
        return Ok(Some("its header is damaged".into()));
    }
    let salts = &header[16..24];
    let mut frame = vec![0u8; FRAME_HEADER + page];
    let mut number = 0u64;
    let mut broken = None;
    loop {
        let read = fill(&mut file, &mut frame)?;
        if read < FRAME_HEADER {
            return Ok(None);
        }
        number += 1;
        let current = &frame[8..16] == salts;
        if broken.is_none() {
            checksum(&frame[..8], big, &mut sum);
            checksum(&frame[FRAME_HEADER..], big, &mut sum);
            let whole = read == frame.len() && sum == [stored(&frame[16..]), stored(&frame[20..])];
            if !whole || !current {
                broken = Some(number);
            }
            // The checksum leaves the salts out, so a frame that verifies here
            // and names another log is this log's own, with a damaged salt.
            if whole && !current {
                return Ok(Some(format!("entry {number} in it is damaged")));
            }
        }
        if let Some(first) = broken {
            if current && stored(&frame[4..]) != 0 {
                return Ok(Some(format!("entry {first} in it is damaged")));
            }
        }
        if read < frame.len() {
            return Ok(None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A log with three saves in it, and the size of one frame.
    fn log() -> (tempfile::TempDir, Vec<u8>, usize) {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("book.db");
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE t (x); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2);",
        )
        .unwrap();
        let bytes = std::fs::read(dir.path().join("book.db-wal")).unwrap();
        let page = stored(&bytes[8..]) as usize;
        (dir, bytes, FRAME_HEADER + page)
    }

    fn check(dir: &tempfile::TempDir, bytes: &[u8]) -> Option<String> {
        let path = dir.path().join("log");
        std::fs::write(&path, bytes).unwrap();
        find(&path).unwrap()
    }

    #[test]
    fn a_log_sqlite_reads_to_its_end_is_not_damaged() {
        let (dir, bytes, frame) = log();
        assert_eq!(check(&dir, &bytes), None);
        assert_eq!(check(&dir, &[]), None);
        // Left over from before a checkpoint: a header with new salts, whose
        // first frame is not written yet.
        let mut restarted = bytes.clone();
        restarted[16] ^= 1;
        let mut sum = [0; 2];
        checksum(&restarted[..24], stored(&bytes) & 1 == 1, &mut sum);
        restarted[24..28].copy_from_slice(&sum[0].to_be_bytes());
        restarted[28..32].copy_from_slice(&sum[1].to_be_bytes());
        assert_eq!(check(&dir, &restarted), None);
        // A save that never finished: its last frame has no commit mark.
        let last = bytes.len() - frame;
        let mut unfinished = bytes.clone();
        unfinished[last + 4..last + 8].fill(0);
        assert_eq!(check(&dir, &unfinished), None);
        assert_eq!(check(&dir, &bytes[..last + 10]), None);
    }

    #[test]
    fn a_log_that_loses_a_finished_save_is_damaged() {
        let (dir, bytes, frame) = log();
        for at in [0, 8, 17, 25] {
            let mut header = bytes.clone();
            header[at] ^= 0x10;
            assert_eq!(check(&dir, &header).as_deref(), Some("its header is damaged"), "{at}");
        }
        assert_eq!(check(&dir, &bytes[..20]).as_deref(), Some("its header is cut off"));
        let mut page = bytes.clone();
        page[HEADER + frame + FRAME_HEADER + 40] ^= 1;
        assert_eq!(check(&dir, &page).as_deref(), Some("entry 2 in it is damaged"));
        for salted in [frame, bytes.len() - HEADER - frame] {
            let mut salt = bytes.clone();
            salt[HEADER + salted + 9] ^= 1;
            assert!(check(&dir, &salt).is_some(), "{salted}");
        }
        // Damaged in the salt and in the page: the saves after it still show.
        let mut both = page.clone();
        both[HEADER + frame + 9] ^= 1;
        assert_eq!(check(&dir, &both).as_deref(), Some("entry 2 in it is damaged"));
        let cut = check(&dir, &bytes[..bytes.len() - 100]).unwrap();
        assert!(cut.contains("is damaged"), "{cut}");
    }
}
