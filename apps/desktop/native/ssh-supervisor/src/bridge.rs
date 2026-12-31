//! Bounded, non-blocking length-prefixed frame bridge between Electron Main and
//! `-W` child stdin/stdout pipes over one Unix domain socket.
//!
//! Backpressure / bounded memory invariants:
//! - At most one incomplete frame (`<= 64 KiB + 9 B`) sits in `FrameDecoder`.
//! - Per-channel `in_buf` (Main -> child stdin) is bounded by `MAX_CHANNEL_INBUF`
//!   (256 KiB). High-water marks pause reading the data socket before buffers fill;
//!   low-water marks resume. Socket read chunks are bounded so in_buf can never
//!   overshoot its cap.
//! - `sock_out` (child stdout -> Main frames) stops reading child stdout above
//!   `SOCK_OUT_HIGH_WATER` (2 MiB) and resumes below `SOCK_OUT_LOW_WATER` (1 MiB).
//!   When reading stops, kernel pipe buffers fill and `ssh -W` naturally pauses,
//!   propagating TCP backpressure through the SSH master.
//! - Unknown `channelHandle` frames are ignored as late frames (never kill other
//!   channels). Malformed headers/kinds drop the data socket (stream framing cannot
//!   safely resync after a bad header).

use std::collections::HashMap;
use std::io;
use std::time::{Duration, Instant};

use crate::frames::{encode_frame, FrameDecoder, FrameKind, HEADER_LEN};
use crate::sys::{close_fd, configure_fd, read_nonblocking, write_nonblocking};

pub const MAX_CHANNEL_INBUF: usize = 256 * 1024;
pub const CHANNEL_INBUF_HIGH_WATER: usize = 192 * 1024;
pub const CHANNEL_INBUF_LOW_WATER: usize = 64 * 1024;
pub const GLOBAL_INBUF_HIGH_WATER: usize = 8 * 1024 * 1024;
pub const GLOBAL_INBUF_LOW_WATER: usize = 4 * 1024 * 1024;

pub const SOCK_OUT_HIGH_WATER: usize = 2 * 1024 * 1024;
pub const SOCK_OUT_LOW_WATER: usize = 1024 * 1024;
pub const SOCK_OUT_HARD_CAP: usize = SOCK_OUT_HIGH_WATER + 512 * 1024;

const CLIENT_READ_BUF: usize = 16 * 1024;
const MAX_CLIENT_READ_PER_TICK: usize = 256 * 1024;
const MAX_CLIENT_WRITE_PER_TICK: usize = 512 * 1024;
const MAX_STDIN_WRITE_PER_TICK: usize = 16 * 1024;
const MAX_STDOUT_READ_PER_TICK: usize = 32 * 1024;

pub const STDOUT_EOF_LINGER_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeNotice {
    ClientAuthenticated,
    ClientDisconnected,
    ClientProtocolError,
    ChannelCloseRequested { handle: u32 },
    ChannelIoFinished { handle: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BridgeSource {
    ClientSocket,
    ChannelStdin(u32),
    ChannelStdout(u32),
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct BridgeStats {
    pub frames_in: u64,
    pub frames_out: u64,
    pub dropped_late_frames: u64,
    pub bytes_in: u64,
    pub bytes_out: u64,
}

struct ChannelIo {
    handle: u32,
    stdin_fd: Option<libc::c_int>,
    stdout_fd: Option<libc::c_int>,
    in_buf: Vec<u8>,
    in_pos: usize,
    stdin_open: bool,
    stdout_eof: bool,
    eof_frame_sent: bool,
    stdout_eof_at: Option<Instant>,
}

impl ChannelIo {
    fn in_len(&self) -> usize {
        self.in_buf.len() - self.in_pos
    }

    fn close_stdin(&mut self) {
        if let Some(fd) = self.stdin_fd.take() {
            close_fd(fd);
        }
        self.in_buf.clear();
        self.in_pos = 0;
    }

    fn close_stdout(&mut self) {
        if let Some(fd) = self.stdout_fd.take() {
            close_fd(fd);
        }
    }

    fn compact_in(&mut self) {
        if self.in_pos == self.in_buf.len() {
            self.in_buf.clear();
            self.in_pos = 0;
        } else if self.in_pos >= 64 * 1024 {
            self.in_buf.drain(..self.in_pos);
            self.in_pos = 0;
        }
    }
}

impl Drop for ChannelIo {
    fn drop(&mut self) {
        self.close_stdin();
        self.close_stdout();
    }
}

pub struct DataBridge {
    expected_token: Vec<u8>,
    client_fd: Option<libc::c_int>,
    authenticated: bool,
    handshake_deadline: Option<Instant>,
    decoder: FrameDecoder,
    sock_out: Vec<u8>,
    sock_out_pos: usize,
    channels: HashMap<u32, ChannelIo>,
    stdout_read_paused: bool,
    inbound_paused: bool,
    pub stats: BridgeStats,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

impl DataBridge {
    pub fn new(token: String) -> Self {
        Self {
            expected_token: token.into_bytes(),
            client_fd: None,
            authenticated: false,
            handshake_deadline: None,
            decoder: FrameDecoder::new(),
            sock_out: Vec::with_capacity(64 * 1024),
            sock_out_pos: 0,
            channels: HashMap::new(),
            stdout_read_paused: false,
            inbound_paused: false,
            stats: BridgeStats::default(),
        }
    }

    pub fn is_connected(&self) -> bool {
        self.client_fd.is_some()
    }

    pub fn is_ready(&self) -> bool {
        self.client_fd.is_some() && self.authenticated
    }

    pub fn has_channel(&self, handle: u32) -> bool {
        self.channels.contains_key(&handle)
    }

    pub fn handles(&self) -> Vec<u32> {
        self.channels.keys().copied().collect()
    }

    pub fn sock_out_pending(&self) -> usize {
        self.sock_out.len() - self.sock_out_pos
    }

    pub fn attach_client(
        &mut self,
        fd: libc::c_int,
        now: Instant,
        handshake_timeout: Duration,
    ) -> io::Result<()> {
        if self.client_fd.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "data client exists",
            ));
        }
        configure_fd(fd)?;
        self.client_fd = Some(fd);
        self.authenticated = false;
        self.handshake_deadline = Some(now + handshake_timeout);
        self.decoder.reset();
        self.sock_out.clear();
        self.sock_out_pos = 0;
        self.inbound_paused = false;
        self.stdout_read_paused = false;
        Ok(())
    }

    fn close_client_socket_only(&mut self) {
        if let Some(fd) = self.client_fd.take() {
            close_fd(fd);
        }
        self.authenticated = false;
        self.handshake_deadline = None;
        self.decoder.reset();
        self.sock_out.clear();
        self.sock_out_pos = 0;
        self.inbound_paused = false;
        self.stdout_read_paused = false;
    }

    pub fn drop_client_and_channels(&mut self) {
        self.close_client_socket_only();
        let handles: Vec<u32> = self.channels.keys().copied().collect();
        for h in handles {
            self.remove_channel(h, false);
        }
    }

    pub fn add_channel(
        &mut self,
        handle: u32,
        stdin_fd: libc::c_int,
        stdout_fd: libc::c_int,
    ) -> io::Result<()> {
        if self.channels.contains_key(&handle) {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "handle in use",
            ));
        }
        if let Err(e) = configure_fd(stdin_fd).and_then(|()| configure_fd(stdout_fd)) {
            close_fd(stdin_fd);
            close_fd(stdout_fd);
            return Err(e);
        }
        self.channels.insert(
            handle,
            ChannelIo {
                handle,
                stdin_fd: Some(stdin_fd),
                stdout_fd: Some(stdout_fd),
                in_buf: Vec::with_capacity(4096),
                in_pos: 0,
                stdin_open: true,
                stdout_eof: false,
                eof_frame_sent: false,
                stdout_eof_at: None,
            },
        );
        Ok(())
    }

    pub fn remove_channel(&mut self, handle: u32, send_close: bool) {
        if let Some(mut ch) = self.channels.remove(&handle) {
            ch.close_stdin();
            ch.close_stdout();
            if send_close && self.is_ready() {
                let _ = encode_frame(FrameKind::Close, handle, &[], &mut self.sock_out);
                self.stats.frames_out += 1;
            }
        }
    }

    pub fn send_error_frame(&mut self, handle: u32, code: &str) {
        if !self.is_ready() || handle == 0 {
            return;
        }
        let bytes = code.as_bytes();
        if bytes.len() <= crate::frames::MAX_ERROR_PAYLOAD
            && encode_frame(FrameKind::Error, handle, bytes, &mut self.sock_out).is_ok()
        {
            self.stats.frames_out += 1;
        }
    }

    pub fn append_pollfds(&self, pollfds: &mut Vec<libc::pollfd>, sources: &mut Vec<BridgeSource>) {
        if let Some(fd) = self.client_fd {
            let mut events = 0i16;
            if !self.inbound_paused {
                events |= libc::POLLIN;
            }
            if self.sock_out_pending() > 0 {
                events |= libc::POLLOUT;
            }
            pollfds.push(libc::pollfd {
                fd,
                events,
                revents: 0,
            });
            sources.push(BridgeSource::ClientSocket);
        }

        for ch in self.channels.values() {
            if let Some(fd) = ch.stdin_fd {
                if ch.in_len() > 0 {
                    pollfds.push(libc::pollfd {
                        fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    });
                    sources.push(BridgeSource::ChannelStdin(ch.handle));
                }
            }
            if let Some(fd) = ch.stdout_fd {
                if self.is_ready() && !self.stdout_read_paused {
                    pollfds.push(libc::pollfd {
                        fd,
                        events: libc::POLLIN,
                        revents: 0,
                    });
                    sources.push(BridgeSource::ChannelStdout(ch.handle));
                }
            }
        }
    }

    pub fn check_timeouts(&mut self, now: Instant) -> Vec<BridgeNotice> {
        let mut notices = Vec::new();
        if self.client_fd.is_some() && !self.authenticated {
            if let Some(deadline) = self.handshake_deadline {
                if now >= deadline {
                    self.close_client_socket_only();
                    notices.push(BridgeNotice::ClientDisconnected);
                }
            }
        }

        let linger_handles: Vec<u32> = self
            .channels
            .values()
            .filter(|ch| {
                if ch.stdout_eof {
                    if let Some(at) = ch.stdout_eof_at {
                        return now.duration_since(at) >= STDOUT_EOF_LINGER_TIMEOUT;
                    }
                }
                false
            })
            .map(|ch| ch.handle)
            .collect();

        for h in linger_handles {
            self.remove_channel(h, true);
            notices.push(BridgeNotice::ChannelIoFinished { handle: h });
        }
        notices
    }

    pub fn flush_client_writes(&mut self) -> bool {
        if self.client_fd.is_none() {
            self.sock_out.clear();
            self.sock_out_pos = 0;
            return true;
        }
        let mut written_this_call = 0usize;
        while self.sock_out_pending() > 0 && written_this_call < MAX_CLIENT_WRITE_PER_TICK {
            let fd = match self.client_fd {
                Some(fd) => fd,
                None => break,
            };
            let end = self.sock_out.len();
            let pos = self.sock_out_pos;
            let chunk_end = end.min(pos + (MAX_CLIENT_WRITE_PER_TICK - written_this_call));
            match write_nonblocking(fd, &self.sock_out[pos..chunk_end]) {
                Ok(0) => break,
                Ok(n) => {
                    self.sock_out_pos += n;
                    written_this_call += n;
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => return false,
            }
        }
        if self.sock_out_pos == self.sock_out.len() {
            self.sock_out.clear();
            self.sock_out_pos = 0;
        } else if self.sock_out_pos >= 64 * 1024 {
            self.sock_out.drain(..self.sock_out_pos);
            self.sock_out_pos = 0;
        }
        self.update_watermarks();
        self.sock_out.len() <= SOCK_OUT_HARD_CAP
    }

    pub fn handle_client_revents(&mut self, revents: i16) -> Vec<BridgeNotice> {
        let mut notices = Vec::new();
        if self.client_fd.is_none() {
            return notices;
        }

        if revents & libc::POLLOUT != 0 && !self.flush_client_writes() {
            self.close_client_socket_only();
            notices.push(BridgeNotice::ClientDisconnected);
            return notices;
        }

        if revents & (libc::POLLIN | libc::POLLHUP) != 0 {
            self.handle_client_read(&mut notices);
            if notices.iter().any(|n| {
                matches!(
                    n,
                    BridgeNotice::ClientDisconnected | BridgeNotice::ClientProtocolError
                )
            }) {
                return notices;
            }
        }

        if revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
            self.close_client_socket_only();
            notices.push(BridgeNotice::ClientDisconnected);
            return notices;
        }

        notices.extend(self.collect_finished());
        notices
    }

    fn handle_client_read(&mut self, notices: &mut Vec<BridgeNotice>) {
        let mut total_read = 0usize;
        let mut tmp = [0u8; CLIENT_READ_BUF];
        loop {
            if total_read >= MAX_CLIENT_READ_PER_TICK {
                break;
            }
            self.update_watermarks();
            if self.authenticated && self.inbound_paused {
                break;
            }
            let fd = match self.client_fd {
                Some(fd) => fd,
                None => break,
            };
            match read_nonblocking(fd, &mut tmp) {
                Ok(0) => {
                    self.close_client_socket_only();
                    notices.push(BridgeNotice::ClientDisconnected);
                    return;
                }
                Ok(n) => {
                    total_read += n;
                    self.decoder.push(&tmp[..n]);
                    loop {
                        match self.decoder.next_frame() {
                            Ok(Some(frame)) => {
                                self.stats.frames_in += 1;
                                match self.process_frame(frame) {
                                    Ok(Some(notice)) => notices.push(notice),
                                    Ok(None) => {}
                                    Err(fatal) => {
                                        self.close_client_socket_only();
                                        notices.push(fatal);
                                        return;
                                    }
                                }
                            }
                            Ok(None) => break,
                            Err(_) => {
                                self.close_client_socket_only();
                                notices.push(BridgeNotice::ClientProtocolError);
                                return;
                            }
                        }
                    }
                    self.close_drained_stdin_pipes();
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    self.close_client_socket_only();
                    notices.push(BridgeNotice::ClientDisconnected);
                    return;
                }
            }
        }
        self.update_watermarks();
    }

    fn process_frame(
        &mut self,
        frame: crate::frames::Frame,
    ) -> Result<Option<BridgeNotice>, BridgeNotice> {
        if !self.authenticated {
            if frame.kind == FrameKind::Hello
                && constant_time_eq(&frame.payload, &self.expected_token)
            {
                self.authenticated = true;
                self.handshake_deadline = None;
                if encode_frame(FrameKind::HelloAck, 0, &[], &mut self.sock_out).is_ok() {
                    self.stats.frames_out += 1;
                }
                let _ = self.flush_client_writes();
                return Ok(Some(BridgeNotice::ClientAuthenticated));
            }
            return Err(BridgeNotice::ClientProtocolError);
        }

        match frame.kind {
            FrameKind::Data => {
                let mut overflow = false;
                if let Some(ch) = self.channels.get_mut(&frame.channel) {
                    if ch.stdin_open && ch.stdin_fd.is_some() {
                        if ch.in_len() + frame.payload.len() > MAX_CHANNEL_INBUF {
                            overflow = true;
                        } else {
                            ch.in_buf.extend_from_slice(&frame.payload);
                            self.stats.bytes_in += frame.payload.len() as u64;
                        }
                    } else {
                        self.stats.dropped_late_frames += 1;
                    }
                } else {
                    self.stats.dropped_late_frames += 1;
                }
                if overflow {
                    return Err(BridgeNotice::ClientProtocolError);
                }
            }
            FrameKind::Eof => {
                if let Some(ch) = self.channels.get_mut(&frame.channel) {
                    ch.stdin_open = false;
                } else {
                    self.stats.dropped_late_frames += 1;
                }
            }
            FrameKind::Close | FrameKind::Error => {
                if self.channels.contains_key(&frame.channel) {
                    let handle = frame.channel;
                    self.remove_channel(handle, true);
                    return Ok(Some(BridgeNotice::ChannelCloseRequested { handle }));
                }
                self.stats.dropped_late_frames += 1;
            }
            FrameKind::Hello | FrameKind::HelloAck => {
                return Err(BridgeNotice::ClientProtocolError);
            }
        }
        self.update_watermarks();
        Ok(None)
    }

    fn close_drained_stdin_pipes(&mut self) {
        for ch in self.channels.values_mut() {
            if !ch.stdin_open && ch.in_len() == 0 && ch.stdin_fd.is_some() {
                ch.close_stdin();
            }
        }
    }

    fn collect_finished(&mut self) -> Vec<BridgeNotice> {
        self.close_drained_stdin_pipes();
        self.update_watermarks();
        let finished: Vec<u32> = self
            .channels
            .values()
            .filter(|ch| ch.stdin_fd.is_none() && ch.stdout_fd.is_none())
            .map(|ch| ch.handle)
            .collect();
        let mut notices = Vec::new();
        for h in finished {
            self.remove_channel(h, true);
            notices.push(BridgeNotice::ChannelIoFinished { handle: h });
        }
        notices
    }

    fn update_watermarks(&mut self) {
        let pending = self.sock_out.len() - self.sock_out_pos;
        if pending >= SOCK_OUT_HIGH_WATER {
            self.stdout_read_paused = true;
        } else if pending <= SOCK_OUT_LOW_WATER {
            self.stdout_read_paused = false;
        }

        let mut total_in = 0usize;
        let mut any_high = false;
        let mut any_above_low = false;
        for ch in self.channels.values() {
            let l = ch.in_len();
            total_in += l;
            if l >= CHANNEL_INBUF_HIGH_WATER {
                any_high = true;
            }
            if l >= CHANNEL_INBUF_LOW_WATER {
                any_above_low = true;
            }
        }
        if any_high || total_in >= GLOBAL_INBUF_HIGH_WATER {
            self.inbound_paused = true;
        } else if self.inbound_paused && (any_above_low || total_in >= GLOBAL_INBUF_LOW_WATER) {
            // Hysteresis: keep paused until below low water marks.
        } else {
            self.inbound_paused = false;
        }
    }

    pub fn handle_channel_stdin(&mut self, handle: u32, revents: i16) -> Vec<BridgeNotice> {
        let mut broken = false;
        if let Some(ch) = self.channels.get_mut(&handle) {
            if revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
                broken = true;
            } else if revents & libc::POLLOUT != 0 && ch.in_len() > 0 {
                if let Some(fd) = ch.stdin_fd {
                    let end = ch.in_buf.len().min(ch.in_pos + MAX_STDIN_WRITE_PER_TICK);
                    match write_nonblocking(fd, &ch.in_buf[ch.in_pos..end]) {
                        Ok(0) => {}
                        Ok(n) => {
                            ch.in_pos += n;
                            ch.compact_in();
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                        Err(_) => broken = true,
                    }
                }
            }
            if broken {
                ch.stdin_open = false;
                ch.close_stdin();
            } else if !ch.stdin_open && ch.in_len() == 0 {
                ch.close_stdin();
            }
        }
        self.update_watermarks();
        self.collect_finished()
    }

    pub fn handle_channel_stdout(&mut self, handle: u32, revents: i16) -> Vec<BridgeNotice> {
        let is_ready = self.is_ready();
        let mut read_total = 0usize;
        let mut tmp = [0u8; 16 * 1024];
        if let Some(ch) = self.channels.get_mut(&handle) {
            if revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
                ch.close_stdout();
                ch.stdout_eof = true;
                ch.stdout_eof_at = Some(Instant::now());
            } else if revents & (libc::POLLIN | libc::POLLHUP) != 0 {
                loop {
                    if ch.stdout_fd.is_none() || !is_ready {
                        break;
                    }
                    if read_total >= MAX_STDOUT_READ_PER_TICK {
                        break;
                    }
                    let pending = self.sock_out.len() - self.sock_out_pos;
                    let budget = SOCK_OUT_HIGH_WATER.saturating_sub(pending);
                    if budget == 0 {
                        self.stdout_read_paused = true;
                        break;
                    }
                    let want = tmp.len().min(budget);
                    let fd = ch.stdout_fd.unwrap();
                    match read_nonblocking(fd, &mut tmp[..want]) {
                        Ok(0) => {
                            ch.close_stdout();
                            ch.stdout_eof = true;
                            ch.stdout_eof_at = Some(Instant::now());
                            break;
                        }
                        Ok(n) => {
                            if encode_frame(FrameKind::Data, handle, &tmp[..n], &mut self.sock_out)
                                .is_ok()
                            {
                                self.stats.frames_out += 1;
                                self.stats.bytes_out += n as u64;
                                read_total += n;
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(_) => {
                            ch.close_stdout();
                            ch.stdout_eof = true;
                            ch.stdout_eof_at = Some(Instant::now());
                            break;
                        }
                    }
                }
            }
            if ch.stdout_eof
                && !ch.eof_frame_sent
                && is_ready
                && encode_frame(FrameKind::Eof, handle, &[], &mut self.sock_out).is_ok()
            {
                self.stats.frames_out += 1;
                ch.eof_frame_sent = true;
            }
        }

        self.update_watermarks();
        let mut notices = self.collect_finished();
        if !self.flush_client_writes() {
            self.close_client_socket_only();
            notices.push(BridgeNotice::ClientDisconnected);
        }
        notices
    }

    /// Called when the child process has already exited (reaped via try_wait) while
    /// stdout fd is still open in the bridge. Kernel pipe holds every byte written
    /// before exit, so draining until EOF/0/EAGAIN guarantees no truncation.
    pub fn drain_channel_stdout_final(&mut self, handle: u32) {
        let is_ready = self.is_ready();
        let mut tmp = [0u8; 16 * 1024];
        let mut drained = 0usize;
        if let Some(ch) = self.channels.get_mut(&handle) {
            while let Some(fd) = ch.stdout_fd {
                if drained >= 256 * 1024 {
                    break; // Hard bound; normal kernel pipe is far smaller.
                }
                match read_nonblocking(fd, &mut tmp) {
                    Ok(0) => break,
                    Ok(n) => {
                        drained += n;
                        if is_ready
                            && encode_frame(FrameKind::Data, handle, &tmp[..n], &mut self.sock_out)
                                .is_ok()
                        {
                            self.stats.frames_out += 1;
                            self.stats.bytes_out += n as u64;
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
            ch.close_stdout();
            if is_ready
                && !ch.eof_frame_sent
                && encode_frame(FrameKind::Eof, handle, &[], &mut self.sock_out).is_ok()
            {
                self.stats.frames_out += 1;
                ch.eof_frame_sent = true;
            }
        }
    }

    pub fn pump(&mut self) -> Vec<BridgeNotice> {
        let mut notices = Vec::new();
        if self.client_fd.is_some() && !self.flush_client_writes() {
            self.close_client_socket_only();
            notices.push(BridgeNotice::ClientDisconnected);
            return notices;
        }
        notices.extend(self.collect_finished());
        notices
    }
}

impl Drop for DataBridge {
    fn drop(&mut self) {
        self.drop_client_and_channels();
        let _ = HEADER_LEN;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frames::HEADER_LEN;
    use crate::sys::create_nonblocking_pipe;
    use std::io::{Read, Write};
    use std::os::unix::io::{FromRawFd, IntoRawFd, RawFd};
    use std::os::unix::net::UnixStream;

    fn write_framed(stream: &mut UnixStream, kind: FrameKind, handle: u32, payload: &[u8]) {
        let mut out = Vec::new();
        encode_frame(kind, handle, payload, &mut out).unwrap();
        stream.write_all(&out).unwrap();
    }

    fn read_framed(stream: &mut UnixStream) -> crate::frames::Frame {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut header = [0u8; HEADER_LEN];
        stream.read_exact(&mut header).unwrap();
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let handle = u32::from_be_bytes([header[4], header[5], header[6], header[7]]);
        let kind = FrameKind::from_u8(header[8]).unwrap();
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).unwrap();
        crate::frames::Frame {
            kind,
            channel: handle,
            payload,
        }
    }

    struct BridgeFixture {
        bridge: DataBridge,
        client: UnixStream,
    }

    fn authenticated_bridge() -> BridgeFixture {
        let (server, mut client) = UnixStream::pair().unwrap();
        let sfd = server.into_raw_fd();
        let mut bridge = DataBridge::new("test-token-0123456789abcdef".into());
        bridge
            .attach_client(sfd, Instant::now(), Duration::from_secs(5))
            .unwrap();

        write_framed(
            &mut client,
            FrameKind::Hello,
            0,
            b"test-token-0123456789abcdef",
        );
        let notices = bridge.handle_client_revents(libc::POLLIN);
        assert_eq!(notices, vec![BridgeNotice::ClientAuthenticated]);
        assert!(bridge.is_ready());
        assert_eq!(read_framed(&mut client).kind, FrameKind::HelloAck);
        BridgeFixture { bridge, client }
    }

    fn owned_fd_from_raw(fd: RawFd) -> std::fs::File {
        unsafe { std::fs::File::from_raw_fd(fd) }
    }

    #[test]
    fn wrong_token_and_pre_auth_channel_frames_drop_only_socket() {
        let (server, mut client) = UnixStream::pair().unwrap();
        let sfd = server.into_raw_fd();
        let mut bridge = DataBridge::new("right-token".into());
        bridge
            .attach_client(sfd, Instant::now(), Duration::from_secs(5))
            .unwrap();

        write_framed(&mut client, FrameKind::Data, 5, b"must-not-pass");
        let n = bridge.handle_client_revents(libc::POLLIN);
        assert_eq!(n, vec![BridgeNotice::ClientProtocolError]);
        assert!(!bridge.is_connected());

        let (server2, mut client2) = UnixStream::pair().unwrap();
        bridge
            .attach_client(
                server2.into_raw_fd(),
                Instant::now(),
                Duration::from_secs(5),
            )
            .unwrap();
        write_framed(&mut client2, FrameKind::Hello, 0, b"wrong-token");
        let n = bridge.handle_client_revents(libc::POLLIN);
        assert_eq!(n, vec![BridgeNotice::ClientProtocolError]);
        assert!(!bridge.is_connected());
    }

    #[test]
    fn data_eof_half_close_and_close_ordering_preserved() {
        let mut f = authenticated_bridge();
        let (stdin_r, stdin_w) = create_nonblocking_pipe().unwrap();
        let (stdout_r, stdout_w) = create_nonblocking_pipe().unwrap();
        f.bridge.add_channel(42, stdin_w, stdout_r).unwrap();

        write_framed(&mut f.client, FrameKind::Data, 42, b"part1-");
        write_framed(&mut f.client, FrameKind::Data, 42, b"part2\0\xff");
        write_framed(&mut f.client, FrameKind::Eof, 42, b"");
        let n = f.bridge.handle_client_revents(libc::POLLIN);
        assert!(n.is_empty(), "channel still has stdout open: {n:?}");
        // Reactor would receive POLLOUT on child stdin; flush in_buf to pipe now.
        let n = f.bridge.handle_channel_stdin(42, libc::POLLOUT);
        assert!(n.is_empty());

        // Child stdin should receive exact bytes then EOF (half-close).
        let mut stdin_file = owned_fd_from_raw(stdin_r);
        let mut got = Vec::new();
        let mut buf = [0u8; 64];
        loop {
            let mut got_eof = false;
            match stdin_file.read(&mut buf) {
                Ok(0) => {
                    got_eof = true;
                }
                Ok(k) => got.extend_from_slice(&buf[..k]),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(2));
                    continue;
                }
                Err(e) => panic!("read child stdin failed: {e}"),
            }
            if got_eof {
                break;
            }
        }
        assert_eq!(got, b"part1-part2\0\xff");

        // Child writes response then closes stdout (stdout_w dropped).
        let mut stdout_file = owned_fd_from_raw(stdout_w);
        stdout_file.write_all(b"response-bytes").unwrap();
        stdout_file.flush().unwrap();
        drop(stdout_file);

        let n = f.bridge.handle_channel_stdout(42, libc::POLLIN);
        assert_eq!(n, vec![BridgeNotice::ChannelIoFinished { handle: 42 }]);
        assert!(!f.bridge.has_channel(42));
        // ChannelIoFinished already removed channel and queued Close. Flush anything left.
        let _ = f.bridge.pump();

        assert_eq!(read_framed(&mut f.client).payload, b"response-bytes");
        assert_eq!(read_framed(&mut f.client).kind, FrameKind::Eof);
        assert_eq!(read_framed(&mut f.client).kind, FrameKind::Close);
    }

    #[test]
    fn unknown_handle_frames_ignored_and_bad_header_drops_bridge_and_channels_cleanly() {
        let mut f = authenticated_bridge();
        let (stdin_r, stdin_w) = create_nonblocking_pipe().unwrap();
        let (stdout_r, stdout_w) = create_nonblocking_pipe().unwrap();
        f.bridge.add_channel(7, stdin_w, stdout_r).unwrap();

        write_framed(&mut f.client, FrameKind::Data, 999, b"late-unknown");
        write_framed(&mut f.client, FrameKind::Close, 998, b"");
        let n = f.bridge.handle_client_revents(libc::POLLIN);
        assert!(n.is_empty());
        assert!(f.bridge.is_ready());
        assert!(f.bridge.has_channel(7));

        // Corrupted length header -> drop entire bridge socket.
        let mut bad = Vec::new();
        bad.extend_from_slice(&999_999u32.to_be_bytes());
        bad.extend_from_slice(&7u32.to_be_bytes());
        bad.push(FrameKind::Data as u8);
        f.client.write_all(&bad).unwrap();
        let n = f.bridge.handle_client_revents(libc::POLLIN);
        assert_eq!(n, vec![BridgeNotice::ClientProtocolError]);
        assert!(!f.bridge.is_connected());

        f.bridge.drop_client_and_channels();
        assert!(!f.bridge.has_channel(7));
        // Bridge closed its write end of child stdin -> reader sees EOF (0).
        let mut stdin_file = owned_fd_from_raw(stdin_r);
        let mut b = [0u8; 8];
        let r = stdin_file.read(&mut b).unwrap();
        assert_eq!(r, 0);
        drop(owned_fd_from_raw(stdout_w));
    }

    #[test]
    fn backpressure_watermarks_pause_child_stdout_reads() {
        let (server, mut client) = UnixStream::pair().unwrap();
        let sfd = server.into_raw_fd();
        // Small socket send buffer so outbound socket fills before our 2 MiB high water.
        unsafe {
            let sz: libc::c_int = 16 * 1024;
            libc::setsockopt(
                sfd,
                libc::SOL_SOCKET,
                libc::SO_SNDBUF,
                (&sz as *const libc::c_int).cast(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            );
        }
        let mut bridge = DataBridge::new("bp-token".into());
        bridge
            .attach_client(sfd, Instant::now(), Duration::from_secs(5))
            .unwrap();
        write_framed(&mut client, FrameKind::Hello, 0, b"bp-token");
        bridge.handle_client_revents(libc::POLLIN);
        assert!(bridge.is_ready());
        // Drain HELLO_ACK bytes from client so only DATA frames accumulate.
        let _ = read_framed(&mut client);
        let mut f = BridgeFixture { bridge, client };
        let (_stdin_r, stdin_w) = create_nonblocking_pipe().unwrap();
        let (stdout_r, mut stdout_w_file) = {
            let (r, w) = create_nonblocking_pipe().unwrap();
            (r, unsafe { std::fs::File::from_raw_fd(w) })
        };
        f.bridge.add_channel(1, stdin_w, stdout_r).unwrap();

        // Keep pushing stdout data while client does NOT read frames off client socket.
        // Socketpair client receive buffer + kernel pipe buffer + sock_out stay bounded.
        let chunk = vec![0xABu8; 16 * 1024];
        let mut rounds = 0;
        loop {
            rounds += 1;
            // Write into child stdout pipe until it blocks (pipe full).
            loop {
                match stdout_w_file.write(&chunk) {
                    Ok(_) => continue,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => break,
                }
            }
            // Simulate readable stdout and pump non-blocking flush.
            let _ = f.bridge.handle_channel_stdout(1, libc::POLLIN);
            let _ = f.bridge.pump();
            assert!(f.bridge.sock_out_pending() <= SOCK_OUT_HARD_CAP);

            let mut pollfds = Vec::new();
            let mut sources = Vec::new();
            f.bridge.append_pollfds(&mut pollfds, &mut sources);
            let stdout_polled = sources
                .iter()
                .any(|s| matches!(s, BridgeSource::ChannelStdout(1)));
            if !stdout_polled {
                assert!(f.bridge.sock_out_pending() >= SOCK_OUT_LOW_WATER);
                break;
            }
            assert!(rounds < 5000, "stdout should hit backpressure pause");
            // Drain a bit on client side occasionally so kernel socket buffer fills and pauses
            // rather than never reaching high water? Actually reading here would drain sock_out;
            // do NOT read client: kernel client socket buffer (~128KB+) fills, then sock_out grows
            // to high water and pauses.
        }

        // While paused, no ChannelStdout POLLOUT/POLLIN should be requested.
        let mut pollfds = Vec::new();
        let mut sources = Vec::new();
        f.bridge.append_pollfds(&mut pollfds, &mut sources);
        assert!(!sources
            .iter()
            .any(|s| matches!(s, BridgeSource::ChannelStdout(1))));
    }
}
