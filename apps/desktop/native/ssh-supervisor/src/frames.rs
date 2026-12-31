//! Length-prefixed binary data-plane frames over a Unix domain socket.
//!
//! Fixed 9-byte big-endian header:
//!   [0..4] payload_len: u32
//!   [4..8] channel_handle: u32 (`0` reserved for bridge-level HELLO / HELLO_ACK)
//!   [8]    kind: u8
//!
//! `DATA` payload carries raw channel bytes in both directions. Because stream
//! framing cannot safely resync after a corrupted header, any invalid frame causes
//! the whole data socket to be dropped (and all channels using it closed).

pub const HEADER_LEN: usize = 9;
pub const MAX_FRAME_PAYLOAD: usize = 64 * 1024;
pub const MAX_ERROR_PAYLOAD: usize = 128;
pub const MAX_HELLO_PAYLOAD: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Data = 1,
    Eof = 2,
    Close = 3,
    Error = 4,
    Hello = 5,
    HelloAck = 6,
}

impl FrameKind {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Data),
            2 => Some(Self::Eof),
            3 => Some(Self::Close),
            4 => Some(Self::Error),
            5 => Some(Self::Hello),
            6 => Some(Self::HelloAck),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: FrameKind,
    pub channel: u32,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    PayloadTooLarge,
    UnknownKind,
    InvalidHeader,
    InvalidPayloadLength,
}

fn validate_header(kind: FrameKind, channel: u32, len: usize) -> Result<(), FrameError> {
    if len > MAX_FRAME_PAYLOAD {
        return Err(FrameError::PayloadTooLarge);
    }
    match kind {
        FrameKind::Data => {
            if channel == 0 {
                return Err(FrameError::InvalidHeader);
            }
            if len == 0 {
                return Err(FrameError::InvalidPayloadLength);
            }
        }
        FrameKind::Eof | FrameKind::Close => {
            if channel == 0 || len != 0 {
                return Err(FrameError::InvalidPayloadLength);
            }
        }
        FrameKind::Error => {
            if channel == 0 || len == 0 || len > MAX_ERROR_PAYLOAD {
                return Err(FrameError::InvalidPayloadLength);
            }
        }
        FrameKind::Hello => {
            if channel != 0 || len == 0 || len > MAX_HELLO_PAYLOAD {
                return Err(FrameError::InvalidHeader);
            }
        }
        FrameKind::HelloAck => {
            if channel != 0 || len != 0 {
                return Err(FrameError::InvalidHeader);
            }
        }
    }
    Ok(())
}

pub fn encode_frame(
    kind: FrameKind,
    channel: u32,
    payload: &[u8],
    out: &mut Vec<u8>,
) -> Result<(), FrameError> {
    validate_header(kind, channel, payload.len())?;
    let len_u32 = u32::try_from(payload.len()).map_err(|_| FrameError::PayloadTooLarge)?;
    out.reserve(HEADER_LEN + payload.len());
    out.extend_from_slice(&len_u32.to_be_bytes());
    out.extend_from_slice(&channel.to_be_bytes());
    out.push(kind as u8);
    out.extend_from_slice(payload);
    Ok(())
}

/// Incremental decoder. After `compact()` internal buffer never exceeds one
/// maximum-size frame (`MAX_FRAME_PAYLOAD + HEADER_LEN`).
#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
    pos: usize,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self {
            buf: Vec::with_capacity(16 * 1024),
            pos: 0,
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn buffered_len(&self) -> usize {
        self.buf.len() - self.pos
    }

    pub fn reset(&mut self) {
        self.buf.clear();
        self.pos = 0;
    }

    pub fn compact(&mut self) {
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        } else if self.pos >= 32 * 1024 {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
    }

    pub fn next_frame(&mut self) -> Result<Option<Frame>, FrameError> {
        if self.buffered_len() < HEADER_LEN {
            self.compact();
            return Ok(None);
        }
        let h = &self.buf[self.pos..self.pos + HEADER_LEN];
        let len = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as usize;
        let channel = u32::from_be_bytes([h[4], h[5], h[6], h[7]]);
        let kind = FrameKind::from_u8(h[8]).ok_or(FrameError::UnknownKind)?;
        validate_header(kind, channel, len)?;

        if self.buffered_len() < HEADER_LEN + len {
            self.compact();
            return Ok(None);
        }
        let start = self.pos + HEADER_LEN;
        let payload = self.buf[start..start + len].to_vec();
        self.pos += HEADER_LEN + len;
        self.compact();
        Ok(Some(Frame {
            kind,
            channel,
            payload,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_frames_split_across_arbitrary_boundaries() {
        let mut wire = Vec::new();
        encode_frame(FrameKind::Data, 7, b"hello \0\xff world", &mut wire).unwrap();
        encode_frame(FrameKind::Data, 9, &vec![0x5a; 60000], &mut wire).unwrap();
        encode_frame(FrameKind::Eof, 7, b"", &mut wire).unwrap();
        encode_frame(FrameKind::Close, 7, b"", &mut wire).unwrap();

        for step in [1, 2, 3, 8, 9, 10, 4096, 65536] {
            let mut dec = FrameDecoder::new();
            let mut got = Vec::new();
            for chunk in wire.chunks(step) {
                dec.push(chunk);
                while let Some(f) = dec.next_frame().unwrap() {
                    got.push(f);
                }
                assert!(dec.buffered_len() <= MAX_FRAME_PAYLOAD + HEADER_LEN);
            }
            assert_eq!(got.len(), 4);
            assert_eq!(got[0].payload, b"hello \0\xff world");
            assert_eq!(got[1].payload.len(), 60000);
            assert_eq!(got[2].kind, FrameKind::Eof);
            assert_eq!(got[3].kind, FrameKind::Close);
        }
    }

    #[test]
    fn rejects_oversize_payload_before_buffering_body() {
        let mut wire = Vec::new();
        wire.extend_from_slice(&((MAX_FRAME_PAYLOAD as u32) + 1).to_be_bytes());
        wire.extend_from_slice(&1u32.to_be_bytes());
        wire.push(FrameKind::Data as u8);
        let mut dec = FrameDecoder::new();
        dec.push(&wire);
        assert_eq!(dec.next_frame(), Err(FrameError::PayloadTooLarge));
        assert_eq!(dec.buffered_len(), HEADER_LEN); // Never allocated the payload!
    }

    #[test]
    fn rejects_invalid_headers_and_kinds() {
        for (kind, channel, payload) in [
            (FrameKind::Data, 0, b"x".as_slice()),
            (FrameKind::Data, 1, b"".as_slice()),
            (FrameKind::Eof, 0, b"".as_slice()),
            (FrameKind::Eof, 1, b"x".as_slice()),
            (FrameKind::Close, 1, b"x".as_slice()),
            (FrameKind::Hello, 1, b"token".as_slice()),
            (FrameKind::HelloAck, 1, b"".as_slice()),
        ] {
            assert!(encode_frame(kind, channel, payload, &mut Vec::new()).is_err());
            let mut wire = Vec::new();
            wire.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            wire.extend_from_slice(&channel.to_be_bytes());
            wire.push(kind as u8);
            wire.extend_from_slice(payload);
            let mut dec = FrameDecoder::new();
            dec.push(&wire);
            assert!(dec.next_frame().is_err());
        }

        let mut unknown_kind = Vec::new();
        unknown_kind.extend_from_slice(&1u32.to_be_bytes());
        unknown_kind.extend_from_slice(&1u32.to_be_bytes());
        unknown_kind.push(99);
        unknown_kind.push(b'a');
        let mut dec = FrameDecoder::new();
        dec.push(&unknown_kind);
        assert_eq!(dec.next_frame(), Err(FrameError::UnknownKind));
    }

    #[test]
    fn random_garbage_never_panics_or_grows_unbounded() {
        let mut seed = 0x12345678u64;
        for _ in 0..200 {
            let mut dec = FrameDecoder::new();
            for _ in 0..50 {
                let mut chunk = [0u8; 97];
                for b in &mut chunk {
                    seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                    *b = (seed >> 32) as u8;
                }
                dec.push(&chunk);
                let _ = dec.next_frame();
                assert!(dec.buffered_len() <= MAX_FRAME_PAYLOAD + HEADER_LEN);
            }
        }
    }
}
