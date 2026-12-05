//! The threat database: exact fingerprints of known malware files (from ClamAV's public
//! signatures, rebuilt daily). A file is only ever reported when its fingerprint and size match a
//! known sample, so ordinary programs and scripts are never flagged because of what they are.
use flate2::read::GzDecoder;
use std::collections::HashSet;
use std::io::Read;

pub const ANY_SIZE: u32 = 0xFFFF_FFFF;

#[derive(Default)]
pub struct Section {
    keys: Vec<u64>,
    sizes: Vec<u32>,
    names: Vec<u32>,
    pub known_sizes: HashSet<u32>,
    pub any_size: bool,
}

impl Section {
    pub fn len(&self) -> usize {
        self.keys.len()
    }

    /// Does this section need the file hashed at all, given its size?
    pub fn wants(&self, size: u64) -> bool {
        !self.keys.is_empty() && (self.any_size || (size < ANY_SIZE as u64 && self.known_sizes.contains(&(size as u32))))
    }

    fn find(&self, hash: &[u8], size: u64) -> Option<u32> {
        if hash.len() < 8 {
            return None;
        }
        let key = u64::from_be_bytes(hash[..8].try_into().ok()?);
        let mut i = self.keys.partition_point(|k| *k < key);
        while i < self.keys.len() && self.keys[i] == key {
            if self.sizes[i] == ANY_SIZE || self.sizes[i] as u64 == size {
                return Some(self.names[i]);
            }
            i += 1;
        }
        None
    }
}

pub struct Db {
    pub version: u32,
    names: Vec<String>,
    pub md5: Section,
    pub sha1: Section,
    pub sha256: Section,
}

impl Db {
    pub fn total(&self) -> usize {
        self.md5.len() + self.sha1.len() + self.sha256.len()
    }

    pub fn lookup(&self, md5: Option<&[u8]>, sha1: Option<&[u8]>, sha256: Option<&[u8]>, size: u64) -> Option<String> {
        let hit = md5
            .and_then(|h| self.md5.find(h, size))
            .or_else(|| sha1.and_then(|h| self.sha1.find(h, size)))
            .or_else(|| sha256.and_then(|h| self.sha256.find(h, size)))?;
        self.names.get(hit as usize).cloned()
    }

    pub fn parse_gz(gz: &[u8]) -> Result<Db, String> {
        let mut raw = Vec::new();
        GzDecoder::new(gz).read_to_end(&mut raw).map_err(|e| format!("database is damaged: {e}"))?;
        Db::parse(&raw)
    }

    fn parse(b: &[u8]) -> Result<Db, String> {
        let bad = || "database is damaged".to_string();
        if b.len() < 16 || &b[..8] != b"FFSHLD01" {
            return Err(bad());
        }
        let u32_at = |o: usize| -> Result<u32, String> {
            b.get(o..o + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]])).ok_or_else(bad)
        };
        let version = u32_at(8)?;
        let name_count = u32_at(12)? as usize;
        let mut o = 16;
        let mut names = Vec::with_capacity(name_count);
        for _ in 0..name_count {
            let l = b.get(o..o + 2).map(|s| u16::from_le_bytes([s[0], s[1]]) as usize).ok_or_else(bad)?;
            let s = b.get(o + 2..o + 2 + l).ok_or_else(bad)?;
            names.push(String::from_utf8_lossy(s).into_owned());
            o += 2 + l;
        }
        let mut sections = Vec::new();
        for _ in 0..3 {
            let n = u32_at(o)? as usize;
            o += 4;
            let mut sec = Section { keys: Vec::with_capacity(n), sizes: Vec::with_capacity(n), names: Vec::with_capacity(n), ..Default::default() };
            let recs = b.get(o..o + n * 16).ok_or_else(bad)?;
            for r in recs.chunks_exact(16) {
                sec.keys.push(u64::from_be_bytes(r[..8].try_into().unwrap()));
                let size = u32::from_le_bytes(r[8..12].try_into().unwrap());
                sec.sizes.push(size);
                sec.names.push(u32::from_le_bytes(r[12..16].try_into().unwrap()));
                if size == ANY_SIZE {
                    sec.any_size = true;
                } else {
                    sec.known_sizes.insert(size);
                }
            }
            o += n * 16;
            sections.push(sec);
        }
        let sha256 = sections.pop().unwrap();
        let sha1 = sections.pop().unwrap();
        let md5 = sections.pop().unwrap();
        Ok(Db { version, names, md5, sha1, sha256 })
    }
}
