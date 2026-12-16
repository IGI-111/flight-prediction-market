//! Service flow against a mock chain: register -> confirm -> feed says final -> sign result ->
//! resolve -> confirm, plus idempotency and crash-recovery guarantees.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Result, bail};
use async_trait::async_trait;
use chrono::TimeZone;
use chrono_tz::America::Chicago;
use clap::Parser;
use publisher::{
    chain::{Chain, struct_member},
    config::Config,
    db,
    service::{App, RegisterError, now},
    signer::{Signer, verify_value},
};

const VERIFIER_PK: &str = "APrivateKey1zkp6aZoQuQH3JYaJ4x69xy6e5aZGuRKHTUmcsccVucTaKuA";

#[derive(Default)]
struct MockChain {
    height: AtomicU32,
    mappings: Mutex<HashMap<(String, String), String>>,
    calls: Mutex<Vec<(String, Vec<String>)>>,
    /// Number of upcoming execute calls that "broadcast" but never land on-chain.
    drop_next: AtomicUsize,
}

impl MockChain {
    fn calls(&self, function: &str) -> Vec<Vec<String>> {
        self.calls.lock().unwrap().iter().filter(|(f, _)| f == function).map(|(_, i)| i.clone()).collect()
    }
}

#[async_trait]
impl Chain for MockChain {
    async fn height(&self) -> Result<u32> {
        Ok(self.height.load(Ordering::SeqCst))
    }
    async fn block_timestamp(&self, height: u32) -> Result<i64> {
        Ok(height as i64 * 10) // 10 s blocks
    }
    async fn mapping(&self, mapping: &str, key: &str) -> Result<Option<String>> {
        Ok(self.mappings.lock().unwrap().get(&(mapping.to_string(), key.to_string())).cloned())
    }
    async fn execute(&self, function: &str, inputs: &[String]) -> Result<String> {
        self.calls.lock().unwrap().push((function.to_string(), inputs.to_vec()));
        if self.drop_next.load(Ordering::SeqCst) > 0 {
            self.drop_next.fetch_sub(1, Ordering::SeqCst);
            return Ok(format!("at1dropped{}", self.calls.lock().unwrap().len()));
        }
        // Mimic the contract: verify the signature, then write the mapping.
        let (value, sig, signer) = (&inputs[0], &inputs[1], &inputs[2]);
        if !verify_value(signer, sig, value)? {
            bail!("signature rejected");
        }
        let key = struct_member(value, "flight_key")?;
        let mapping = match function {
            "register_flight" => "flights",
            "resolve_flight" => "results",
            other => bail!("unexpected {other}"),
        };
        let mut m = self.mappings.lock().unwrap();
        if m.contains_key(&(mapping.to_string(), key.clone())) {
            bail!("already written");
        }
        m.insert((mapping.to_string(), key), value.clone());
        Ok(format!("at1tx{}", m.len()))
    }
}

#[derive(Parser)]
struct Wrap {
    #[command(flatten)]
    cfg: Config,
}

fn config(db: &str) -> Config {
    Wrap::parse_from(["test", "--verifier-private-key", VERIFIER_PK, "--database-url", db, "--auto-settle", "false"]).cfg
}

fn local(ts: i64) -> String {
    Chicago.timestamp_opt(ts, 0).unwrap().format("%Y-%m-%d %H:%M:%S").to_string()
}

/// A one-row feed body for DL100 arriving at `sched`.
fn feed(sched: i64, actual: i64, remarks: &str) -> Vec<u8> {
    let date = Chicago.timestamp_opt(sched, 0).unwrap().format("%Y-%m-%d").to_string();
    serde_json::to_vec(&serde_json::json!([{
        "id": "1", "type1": "A", "type2": "D", "airline": "DL", "flight_number": "100", "city": "Atlanta",
        "date": date, "scheduled_time": local(sched), "actual_time": local(actual), "gate": "C8",
        "remarks": remarks, "bags": "", "updated_at": local(now())
    }]))
    .unwrap()
}

async fn start(db_url: &str, chain: Arc<MockChain>) -> Arc<App> {
    let pool = db::connect(db_url).await.unwrap();
    let signer = Signer::from_private_key(VERIFIER_PK).unwrap();
    let (mut app, rx) = App::new(config(db_url), pool, chain, Some(signer), reqwest::Client::new());
    {
        let a = Arc::get_mut(&mut app).unwrap();
        a.confirm_timeout = Duration::from_millis(300);
        a.poll_interval = Duration::from_millis(20);
    }
    app.recover().await.unwrap();
    tokio::spawn(app.clone().run_queue(rx));
    app
}

async fn eventually<F: Fn() -> Fut, Fut: Future<Output = bool>>(what: &str, f: F) {
    for _ in 0..200 {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn register_resolve_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let db_url = format!("sqlite://{}", dir.path().join("t.db").display());
    let chain = Arc::new(MockChain::default());
    chain.height.store(1000, Ordering::SeqCst);
    let app = start(&db_url, chain.clone()).await;

    let sched = (now() / 60) * 60 + 3 * 3600;
    let canonical = format!("MSY:A:DL100:{}", Chicago.timestamp_opt(sched, 0).unwrap().format("%Y-%m-%d"));
    app.ingest_body(&feed(sched, sched, "On Time"), now()).await.unwrap();

    // Register twice: one signature, one transaction.
    let first = app.register(&canonical).await.unwrap();
    let second = app.register(&canonical).await.unwrap();
    assert_eq!(first.reg_value, second.reg_value);
    let key = first.flight_key.clone();
    eventually("registration confirmed", || async { db::flight(&app.pool, &key).await.unwrap().unwrap().reg_status.as_deref() == Some("confirmed") }).await;
    assert_eq!(chain.calls("register_flight").len(), 1);
    let reg = db::flight(&app.pool, &key).await.unwrap().unwrap();
    assert_eq!(reg.resolve_state.as_deref(), Some("waiting"));
    // close = sched - 30 min at 10 s blocks from height 1000 (block clock measured from the mock).
    let close = reg.close_height.unwrap();
    assert!((1000 + (sched - 1800 - now()) / 10 - 2..=1000 + (sched - 1800 - now()) / 10 + 2).contains(&close), "close {close}");
    assert!(reg.deadline_height.unwrap() > close);
    let _ = app.register(&canonical).await.unwrap();
    assert_eq!(chain.calls("register_flight").len(), 1, "no re-submission once confirmed");

    // Estimates never resolve.
    app.ingest_body(&feed(sched, sched + 2400, "Now 10:40P"), now()).await.unwrap();
    assert!(db::result(&app.pool, &key).await.unwrap().is_none());

    // Arrived 40 min late, after the close height: sign + resolve once.
    chain.height.store(close as u32 + 1, Ordering::SeqCst);
    let arrived = feed(sched, sched + 2400, "Arrived");
    app.ingest_body(&arrived, now()).await.unwrap();
    eventually("result confirmed", || async { db::flight(&app.pool, &key).await.unwrap().unwrap().resolve_state.as_deref() == Some("done") }).await;
    let res = db::result(&app.pool, &key).await.unwrap().unwrap();
    assert_eq!((res.status, res.actual_time), (1, sched + 2400));
    assert_eq!(res.tx_status, "confirmed");
    assert_eq!(db::snapshot(&app.pool, &res.evidence_sha256).await.unwrap().unwrap(), arrived, "evidence is the exact body");
    assert_eq!(chain.calls("resolve_flight").len(), 1);

    // Seeing the final state again never re-signs or re-submits.
    app.ingest_body(&arrived, now()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(db::result(&app.pool, &key).await.unwrap().unwrap().signature, res.signature);
    assert_eq!(chain.calls("resolve_flight").len(), 1);
}

#[tokio::test]
async fn crash_after_signing_resubmits_the_same_payload() {
    let dir = tempfile::tempdir().unwrap();
    let db_url = format!("sqlite://{}", dir.path().join("t.db").display());
    let chain = Arc::new(MockChain::default());
    chain.height.store(1000, Ordering::SeqCst);
    let sched = (now() / 60) * 60 + 3 * 3600;
    let canonical = format!("MSY:A:DL100:{}", Chicago.timestamp_opt(sched, 0).unwrap().format("%Y-%m-%d"));

    let key;
    let signature;
    {
        let app = start(&db_url, chain.clone()).await;
        app.ingest_body(&feed(sched, sched, "On Time"), now()).await.unwrap();
        key = app.register(&canonical).await.unwrap().flight_key;
        eventually("registration confirmed", || async { db::flight(&app.pool, &key).await.unwrap().unwrap().reg_status.as_deref() == Some("confirmed") }).await;
        let close = db::flight(&app.pool, &key).await.unwrap().unwrap().close_height.unwrap();
        chain.height.store(close as u32 + 1, Ordering::SeqCst);
        // The resolve tx is lost (broadcast but never included).
        chain.drop_next.store(1, Ordering::SeqCst);
        app.ingest_body(&feed(sched, 0, "Cancelled"), now()).await.unwrap();
        eventually("first resolve attempt", || async { !chain.calls("resolve_flight").is_empty() }).await;
        signature = db::result(&app.pool, &key).await.unwrap().unwrap().signature;
        // "Crash": stop using this instance (its 60 s retry timer won't fire during the test).
    }

    let app = start(&db_url, chain.clone()).await; // recover() requeues the unconfirmed result
    eventually("result confirmed after restart", || async { db::result(&app.pool, &key).await.unwrap().unwrap().tx_status == "confirmed" }).await;
    let calls = chain.calls("resolve_flight");
    assert!(calls.len() >= 2);
    assert!(calls.iter().all(|c| c[1] == signature), "every attempt carries the original signature");
    let res = db::result(&app.pool, &key).await.unwrap().unwrap();
    assert_eq!((res.status, res.actual_time), (2, 0), "cancelled => status 2, no time");
}

#[tokio::test]
async fn register_validation() {
    let dir = tempfile::tempdir().unwrap();
    let db_url = format!("sqlite://{}", dir.path().join("t.db").display());
    let chain = Arc::new(MockChain::default());
    let app = start(&db_url, chain.clone()).await;

    let soon = (now() / 60) * 60 + 20 * 60; // inside the 45 min lead time
    let canonical = format!("MSY:A:DL100:{}", Chicago.timestamp_opt(soon, 0).unwrap().format("%Y-%m-%d"));
    app.ingest_body(&feed(soon, soon, "On Time"), now()).await.unwrap();
    assert!(app.register(&canonical).await.is_err());
    assert!(app.register("MSY:A:XX1:2026-01-01").await.is_err());
    assert!(chain.calls("register_flight").is_empty());
}

#[tokio::test]
async fn read_only_mirror_never_signs() {
    let dir = tempfile::tempdir().unwrap();
    let db_url = format!("sqlite://{}", dir.path().join("t.db").display());
    let chain = Arc::new(MockChain::default());
    chain.height.store(1000, Ordering::SeqCst);
    // No VERIFIER_PRIVATE_KEY (an empty one counts as none): a mirror.
    let cfg = Wrap::parse_from(["test", "--verifier-private-key", "", "--database-url", &db_url]).cfg;
    assert!(cfg.verifier_key().is_none() && cfg.fee_payer().is_none());
    let pool = db::connect(&db_url).await.unwrap();
    let (app, rx) = App::new(cfg, pool, chain.clone(), None, reqwest::Client::new());
    app.recover().await.unwrap();
    tokio::spawn(app.clone().run_queue(rx));
    assert!(app.read_only());

    let sched = (now() / 60) * 60 + 3 * 3600;
    let canonical = format!("MSY:A:DL100:{}", Chicago.timestamp_opt(sched, 0).unwrap().format("%Y-%m-%d"));
    app.ingest_body(&feed(sched, sched, "On Time"), now()).await.unwrap();
    assert!(matches!(app.register(&canonical).await, Err(RegisterError::ReadOnly)));

    // It reports the verifier the contract trusts.
    chain.mappings.lock().unwrap().insert(("config".into(), "0u8".into()), "aleo1operator".into());
    assert_eq!(app.verifier_address().await.as_deref(), Some("aleo1operator"));

    // Even a flight its database thinks is registered is never resolved from here.
    let key = db::flight_by_canonical(&app.pool, &canonical).await.unwrap().unwrap().flight_key;
    db::set_registration(&app.pool, &key, 1100, 2000, "{}", "sign1").await.unwrap();
    db::set_reg_status(&app.pool, &key, "confirmed", None, None).await.unwrap();
    chain.height.store(1200, Ordering::SeqCst);
    app.ingest_body(&feed(sched, sched + 2400, "Arrived"), now()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(db::result(&app.pool, &key).await.unwrap().is_none());
    assert!(chain.calls.lock().unwrap().is_empty());
}
