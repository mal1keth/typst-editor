//! D-215: what the scan and the cost estimate of a frame hold is counted in the ledger while the frame is admitted.

use super::*;
use crate::ws::cost;
use crate::ws::doc::frames::LAST_SCAN_CHARGE;
use crate::ws::scan::{Reduced, StructHead};

/// No cost cap in the way of `storm`.
const ROOMY: &str =
    "max_integration_steps=1000000000,max_covered=1000000000,max_bytes_moved=1000000000000,max_merge_moves=1000000000";
const STRUCTS: u64 = 10_000;

/// Types 10,000 characters, each before the last, and sends them: they never merge.
fn storm(tx: &Tx, a: &Tab) {
    for _ in 0..STRUCTS {
        a.t.insert(&mut a.d.transact_mut(), 0, "x");
    }
    a.send_state(tx, 1);
}

/// What the scan of `storm` holds at least, and what is announced for its estimate.
fn parts() -> (u64, u64) {
    let estimate = cost::working_bytes(&Reduced { new_structs: STRUCTS as u32, ..Reduced::default() });
    (STRUCTS * std::mem::size_of::<StructHead>() as u64, estimate)
}

/// The charge of the one frame document `gen` admitted or refused.
fn charge(gen: u64) -> u64 {
    let all = LAST_SCAN_CHARGE.lock().unwrap_or_else(|e| e.into_inner());
    let own: Vec<u64> = all.iter().filter(|(g, _)| *g == gen).map(|(_, b)| *b).collect();
    assert_eq!(own.len(), 1);
    own[0]
}

/// Has a tab send `storm` to a document with `ledger`, and requires that it is applied and saved.
/// Returns what the ledger counts then.
async fn accepted(gen: u64, ledger: MemoryLedger) -> u64 {
    let w = world();
    let others = ledger.scan_bytes();
    let tx = start_main(gen, DocDeps { ledger: ledger.clone(), ..deps(&w, 200, 60_000, ROOMY) }, w.reg.clone());
    let mut a = open(&tx, 1, "u", 11).await;
    storm(&tx, &a);
    let m = a.next().await; let Out::Applied(_) = m else { panic!("applied first: {m:?}") };
    let Out::Saved(_) = a.next().await else { panic!("then saved") };
    assert_eq!(ledger.scan_bytes(), others, "the charge leaves when admit returns");
    let total = ledger.total();
    shutdown(&tx).await;
    total
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_frames_scan_and_estimate_are_charged_then_released() {
    accepted(1101, MemoryLedger::new(1 << 30)).await;
    let (scan, estimate) = parts();
    assert!(charge(1101) >= scan + estimate, "charge {} for 10,000 structs", charge(1101));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_frames_charge_is_released_too() {
    let (scan, estimate) = parts();
    let too_many = format!("{ROOMY},max_new_structs=9999");
    let too_costly = "max_covered=1,max_integration_steps=1";
    for (gen, limits, refused, estimated) in
        [(1102, too_many.as_str(), 1013, false), (1103, too_costly, 1013, true), (1104, ROOMY, 1008, false)]
    {
        let w = world();
        let deps = deps(&w, 200, 60_000, limits);
        let ledger = deps.ledger.clone();
        let tx = start_main(gen, deps, w.reg.clone());
        let mut a = open(&tx, 1, "u", 11).await;
        if refused == 1008 {
            // Two structs announced, one sent: an error in the middle of the scan.
            send(&tx, &a, frame(&[1, 2, 9, 0, 0x81, 1, 0, 1], Some(1), None, None));
        } else {
            storm(&tx, &a);
        }
        assert_eq!(a.next_of("applied").await.unwrap_err().0, refused, "gen {gen}");
        assert_eq!(ledger.scan_bytes(), 0, "gen {gen}");
        if refused == 1013 {
            assert!(charge(gen) >= scan, "gen {gen}: {}", charge(gen));
            assert_eq!(charge(gen) >= scan + estimate, estimated, "gen {gen}: {}", charge(gen));
        }
        shutdown(&tx).await;
    }
}

/// D-089: the charge alone refuses nothing. The same edit, in a ledger with room for the document but not for the charge,
/// while another document's frame holds as much as the whole budget.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_ledger_near_its_limit_still_takes_the_edit() {
    let document = accepted(1105, MemoryLedger::new(1 << 30)).await;
    let slack = 64 << 10;
    let ledger = MemoryLedger::new(document + slack);
    let mut other = ledger.scan_charge();
    other.add(document + slack);
    accepted(1106, ledger).await;
    assert!(charge(1106) > slack);
}
