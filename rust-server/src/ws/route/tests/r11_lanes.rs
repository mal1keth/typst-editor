//! D-219: the small-frame lane. A frame of at most `small_frame_bytes` takes its in-flight
//! permits from small semaphores, so big frames waiting for the main lane cannot delay it.

use super::rf02_socket::{fake, Mode};
use super::*;

const MIB: usize = 1024 * 1024;

/// A JSON frame of exactly `len` bytes.
fn frame_of(len: usize) -> String {
    let f = format!(r#"{{"type":"x","p":"{}"}}"#, "a".repeat(len - 19));
    assert_eq!(f.len(), len);
    f
}

/// Three sockets: A holds a 7 MiB frame, B's second 7 MiB frame waits for the main lane, then
/// C (another user) sends a 100-byte frame. Returns the Fake, to read what was delivered.
async fn crowded(limits: &str) -> super::rf02_socket::Fake {
    let f = fake(&format!("memory_budget_bytes={},process_inflight_bytes=8388608{limits}", 512 * MIB), Mode::Hold).await;
    let a = f.attached("main.typ", "owner").await;
    let b = f.attached("main.typ", "writer").await;
    let c = f.attached("main.typ", "owner").await;
    a.send(&frame_of(7 * MIB));
    f.wait_frames(1).await;
    b.send(&frame_of(7 * MIB));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(f.frames(), 1, "B waits behind A");
    c.send(&frame_of(100));
    // Keep the sockets alive until the caller is done with the fake.
    std::mem::forget((a, b, c));
    f
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r11_a_small_frame_passes_big_ones_waiting() {
    let f = crowded("").await;
    f.wait_frames(2).await;
    assert_eq!(f.frames(), 2, "C's small frame was delivered; B's is still waiting");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r11_without_the_lane_the_small_frame_waits() {
    let f = crowded(",small_frame_bytes=0").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(f.frames(), 1, "no lane: C waits behind B");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r11_a_frame_over_the_small_limit_uses_the_main_lane() {
    let f = crowded("").await;
    f.wait_frames(2).await;
    let d = f.attached("main.typ", "owner").await;
    d.send(&frame_of(65_536 + 1));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(f.frames(), 2, "a 64 KiB + 1 frame waits behind B on the main lane");
    std::mem::forget(d);
}

/// D-216, D-222: a 1 MiB binary frame in flight counts 8 x 4 MiB in the ledger; a 1 MiB text
/// frame 8 MiB.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r11_a_binary_frame_is_charged_the_factor() {
    let f = fake("", Mode::Hold).await;
    let mut v3 = f.open_v3("main.typ", "owner").await;
    v3.text().await;
    let before = f.collab.ledger().total();
    v3.send_raw(Ok(Message::Binary(vec![0u8; MIB].into())));
    f.wait_frames(1).await;
    assert_eq!(f.collab.ledger().total() - before, 8 * 4 * MIB as u64, "a binary frame counts 4 x 8 x its bytes");
    f.release();
    assert_eq!(f.collab.ledger().total(), before);
    let a = f.attached("main.typ", "owner").await;
    a.send(&frame_of(MIB));
    f.wait_frames(2).await;
    assert_eq!(f.collab.ledger().total() - before, 8 * MIB as u64, "a text frame counts 8 x its bytes");
    std::mem::forget((v3, a));
}

/// D-222 amendment: a binary frame waiting for its permits counts 1 x its length in the ledger, not the factor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r11_a_waiting_binary_frame_counts_its_length() {
    let f = fake(&format!("memory_budget_bytes={},process_inflight_bytes=8388608", 512 * MIB), Mode::Hold).await;
    let mut v3 = f.open_v3("main.typ", "owner").await;
    v3.text().await;
    v3.send_raw(Ok(Message::Binary(vec![0u8; MIB * 3 / 2].into())));
    f.wait_frames(1).await;
    v3.send_raw(Ok(Message::Binary(vec![0u8; MIB].into())));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(f.frames(), 1, "the second binary frame waits for permits");
    assert_eq!(f.collab.ledger().waiting_bytes(), MIB as u64, "a waiting binary frame counts its real length, not 4 x");
    f.release();
    f.wait_frames(2).await;
    assert_eq!(f.collab.ledger().waiting_bytes(), 0);
    std::mem::forget(v3);
}
