//! Core behaviour: feed ingestion, registration, resolution and the transaction queue.
//!
//! Every on-chain write goes through one sequential queue (one `leo execute` at a time) and is
//! confirmed by reading the mapping it writes, which makes retries idempotent:
//!   register_flight -> `flights[key]` exists
//!   resolve_flight  -> `results[key]` exists
//!   settle_market   -> `markets[id].state != OPEN`

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// How long to wait before settling the same market again after a try.
pub const SETTLE_RETRY: Duration = Duration::from_secs(600);

use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use sqlx::SqlitePool;
use tokio::sync::{RwLock, mpsc};

use crate::{
    chain::{BlockClock, Chain, height_for, literal_u64, struct_member},
    config::Config,
    db::{self, DetailsRow, FlightRow, MarketRow, ResultRow},
    encoding::{FlightDetails, FlightRegistration, FlightResult, MARKET_DELAY, STAGE_BASELINE, STAGE_FINAL, STATUS_COMPLETED, evidence_hash},
    feed::{self, FeedFlight},
    signer::Signer,
};

pub fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Job {
    Register(String),
    Resolve(String),
    Settle(i64),
}

#[derive(Debug, Clone, Serialize)]
pub struct FeedStatus {
    pub fetched_at: i64,
    pub rows: usize,
    pub parse_errors: usize,
    pub sha256: String,
    pub error: Option<String>,
}

pub struct App {
    pub cfg: Config,
    pub pool: SqlitePool,
    pub chain: Arc<dyn Chain>,
    /// None on a read-only mirror: it shows the feed and the on-chain markets, and never signs.
    pub signer: Option<Signer>,
    pub clock: BlockClock,
    pub http: reqwest::Client,
    pub feed_status: RwLock<Option<FeedStatus>>,
    /// How long to wait for a tx's effect to appear on-chain before retrying.
    pub confirm_timeout: Duration,
    pub poll_interval: Duration,
    jobs: mpsc::UnboundedSender<Job>,
    queued: Mutex<HashSet<Job>>,
    unknown_remarks: Mutex<HashSet<String>>,
    settle_tried: Mutex<HashMap<i64, Instant>>,
}

impl App {
    pub fn new(cfg: Config, pool: SqlitePool, chain: Arc<dyn Chain>, signer: Option<Signer>, http: reqwest::Client) -> (Arc<Self>, mpsc::UnboundedReceiver<Job>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let clock = BlockClock::new(Duration::from_secs(600), 100, cfg.fallback_block_secs, cfg.block_secs);
        let app = Arc::new(Self {
            cfg,
            pool,
            chain,
            signer,
            clock,
            http,
            feed_status: RwLock::new(None),
            confirm_timeout: Duration::from_secs(180),
            poll_interval: Duration::from_secs(5),
            jobs: tx,
            queued: Mutex::new(HashSet::new()),
            unknown_remarks: Mutex::new(HashSet::new()),
            settle_tried: Mutex::new(HashMap::new()),
        });
        (app, rx)
    }

    pub fn read_only(&self) -> bool {
        self.signer.is_none()
    }

    /// The address this publisher signs as; on a read-only mirror, the verifier the contract trusts.
    pub async fn verifier_address(&self) -> Option<String> {
        match &self.signer {
            Some(s) => Some(s.address()),
            None => self.chain.mapping("config", "0u8").await.ok().flatten(),
        }
    }

    fn signer(&self) -> Result<&Signer> {
        self.signer.as_ref().ok_or_else(|| anyhow!("read-only mirror: no verifier key"))
    }

    fn enqueue(&self, job: Job) {
        if self.queued.lock().unwrap().insert(job.clone()) {
            let _ = self.jobs.send(job);
        }
    }

    fn enqueue_later(self: &Arc<Self>, job: Job, after: Duration) {
        let app = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            app.enqueue(job);
        });
    }

    pub fn enqueue_register(&self, flight_key: &str) {
        self.enqueue(Job::Register(flight_key.to_string()));
    }
    pub fn enqueue_resolve(&self, flight_key: &str) {
        self.enqueue(Job::Resolve(flight_key.to_string()));
    }
    pub fn enqueue_settle(&self, market_id: i64) {
        self.enqueue(Job::Settle(market_id));
    }

    // ------------------------------------------------------------------ feed

    /// One poll: fetch, upsert every row, resolve registered flights that reached a final state.
    pub async fn ingest_once(self: &Arc<Self>) -> Result<usize> {
        let fetched_at = now();
        let raw = match feed::fetch(&self.http, &self.cfg.feed_url).await {
            Ok(raw) => raw,
            Err(e) => {
                *self.feed_status.write().await = Some(FeedStatus { fetched_at, rows: 0, parse_errors: 0, sha256: String::new(), error: Some(format!("{e:#}")) });
                return Err(e);
            }
        };
        self.ingest_body(&raw, fetched_at).await
    }

    pub async fn ingest_body(self: &Arc<Self>, raw: &[u8], fetched_at: i64) -> Result<usize> {
        let (flights, errors) = feed::parse(raw)?;
        for e in &errors {
            tracing::warn!(error = %e, "skipping feed row");
        }
        let (_, sha) = evidence_hash(raw);
        for f in &flights {
            db::upsert_flight(&self.pool, f, fetched_at).await?;
            if !feed::is_known_remark(&f.remarks) && self.unknown_remarks.lock().unwrap().insert(f.remarks.clone()) {
                tracing::warn!(remarks = %f.remarks, flight = %f.canonical_id, "unknown feed remark (treated as not final)");
            }
        }
        *self.feed_status.write().await = Some(FeedStatus { fetched_at, rows: flights.len(), parse_errors: errors.len(), sha256: sha, error: None });

        self.resolve_from_feed(raw, &flights, fetched_at).await?;
        Ok(flights.len())
    }

    async fn resolve_from_feed(self: &Arc<Self>, raw: &[u8], flights: &[FeedFlight], fetched_at: i64) -> Result<()> {
        if self.read_only() {
            return Ok(());
        }
        for row in db::awaiting_result(&self.pool).await? {
            if db::result(&self.pool, &row.flight_key).await?.is_some() {
                continue;
            }
            if let Some(f) = flights.iter().find(|f| f.canonical_id == row.canonical_id)
                && let Some(result) = decide(f) {
                    self.sign_and_store_result(&row, f, result, raw, fetched_at).await?;
                    continue;
                }
            if fetched_at > row.scheduled_time + self.cfg.deadline_hours * 3600 {
                tracing::warn!(flight = %row.canonical_id, "no final state before the deadline; giving up (markets will be voided)");
                db::set_resolve_state(&self.pool, &row.flight_key, "gave_up").await?;
            }
        }
        Ok(())
    }

    async fn sign_and_store_result(self: &Arc<Self>, row: &FlightRow, f: &FeedFlight, decided: Decided, raw: &[u8], fetched_at: i64) -> Result<()> {
        let (ev_field, ev_sha) = evidence_hash(raw);
        db::insert_snapshot(&self.pool, &ev_sha, raw, fetched_at).await?;
        let result = FlightResult { flight_key: row.flight_key.clone(), status: decided.status, actual_time: decided.actual_time, evidence_hash: ev_field.clone() };
        let value = result.to_plaintext();
        let signature = self.signer()?.sign_value(&value)?;
        let stored = ResultRow {
            flight_key: row.flight_key.clone(),
            status: decided.status as i64,
            actual_time: decided.actual_time as i64,
            evidence_hash: ev_field,
            evidence_sha256: ev_sha,
            value,
            signature,
            tx_id: None,
            tx_status: "pending".into(),
            tx_error: None,
            signed_at: fetched_at,
        };
        // Insert first: the primary key guarantees we never sign two results for one flight.
        if db::insert_result(&self.pool, &stored).await? {
            tracing::info!(flight = %row.canonical_id, status = decided.status, actual_time = decided.actual_time, "signed result");
            // Gate and carousel as the feed shows them with the final status, for carousel and
            // gate-change markets. Signed once, like the result.
            self.store_details(&row.flight_key, STAGE_FINAL, &f.gate, &f.bags, fetched_at).await?;
            self.enqueue_resolve(&row.flight_key);
        }
        Ok(())
    }

    /// Signs the flight's gate and carousel for `stage` and stores them, unless already stored.
    async fn store_details(&self, key: &str, stage: u8, gate: &str, bags: &str, at: i64) -> Result<()> {
        let d = FlightDetails::new(key, stage, gate, bags);
        let value = d.to_plaintext();
        let signature = self.signer()?.sign_value(&value)?;
        let row = DetailsRow {
            flight_key: key.to_string(),
            stage: stage as i64,
            gate: d.gate as i64,
            carousel: d.carousel as i64,
            value,
            signature,
            tx_id: None,
            tx_status: "pending".into(),
            tx_error: None,
            signed_at: at,
        };
        if db::insert_details(&self.pool, &row).await? {
            tracing::info!(flight_key = %key, stage, gate = d.gate, carousel = d.carousel, "signed details");
        }
        Ok(())
    }

    // ---------------------------------------------------------- registration

    /// Registers a flight on-chain (idempotent). Returns the flight row immediately; the tx
    /// is submitted in the background and `reg_status` moves pending -> submitted -> confirmed.
    pub async fn register(self: &Arc<Self>, canonical_id: &str) -> Result<FlightRow, RegisterError> {
        let Some(signer) = self.signer.as_ref() else {
            return Err(RegisterError::ReadOnly);
        };
        let row = db::flight_by_canonical(&self.pool, canonical_id).await?.ok_or(RegisterError::NotFound)?;
        if row.reg_value.is_some() {
            if row.reg_status.as_deref() == Some("failed") {
                self.enqueue_register(&row.flight_key);
            }
            return Ok(row);
        }
        let t = now();
        if row.feed_state != "pending" {
            return Err(RegisterError::Invalid(format!("flight is already {}", row.feed_state)));
        }
        if row.last_seen_at < t - 30 * 60 {
            return Err(RegisterError::Invalid("flight is no longer in the feed".into()));
        }
        if row.scheduled_time < t + self.cfg.min_lead_min * 60 {
            return Err(RegisterError::Invalid(format!("too close to the scheduled time (need {} min lead)", self.cfg.min_lead_min)));
        }

        let height = self.chain.height().await.map_err(|e| RegisterError::Chain(format!("{e:#}")))?;
        let avg = self.clock.avg_block_secs(self.chain.as_ref()).await;
        let close_height = height_for(height, t, row.scheduled_time - self.cfg.close_buffer_min * 60, avg);
        let deadline_height = height_for(height, t, row.scheduled_time + self.cfg.deadline_hours * 3600, avg).max(close_height + 1);
        let reg = FlightRegistration { flight_key: row.flight_key.clone(), kind: row.kind as u8, scheduled_time: row.scheduled_time as u64, close_height, deadline_height };
        let value = reg.to_plaintext();
        let sig = signer.sign_value(&value)?;
        if db::set_registration(&self.pool, &row.flight_key, close_height, deadline_height, &value, &sig).await? {
            tracing::info!(flight = %canonical_id, close_height, deadline_height, avg_block_secs = avg, "signed registration");
            // The gate right now is the baseline gate-change markets compare against.
            self.store_details(&row.flight_key, STAGE_BASELINE, &row.gate, &row.bags, t).await?;
            self.enqueue_register(&row.flight_key);
        }
        Ok(db::flight(&self.pool, &row.flight_key).await?.expect("row exists"))
    }

    // ---------------------------------------------------------------- queue

    /// Requeues anything left unconfirmed by a previous run (crash safety).
    pub async fn recover(self: &Arc<Self>) -> Result<()> {
        for f in db::unconfirmed_registrations(&self.pool).await? {
            self.enqueue_register(&f.flight_key);
        }
        for r in db::unconfirmed_results(&self.pool).await? {
            self.enqueue_resolve(&r.flight_key);
        }
        for d in db::unconfirmed_details(&self.pool).await? {
            if d.stage == STAGE_BASELINE as i64 {
                self.enqueue_register(&d.flight_key);
            } else {
                self.enqueue_resolve(&d.flight_key);
            }
        }
        Ok(())
    }

    pub async fn run_queue(self: Arc<Self>, mut rx: mpsc::UnboundedReceiver<Job>) {
        while let Some(job) = rx.recv().await {
            self.queued.lock().unwrap().remove(&job);
            let outcome = match &job {
                Job::Register(k) => self.process_register(k).await,
                Job::Resolve(k) => self.process_resolve(k).await,
                Job::Settle(id) => self.process_settle(*id).await,
            };
            if let Err(e) = outcome {
                tracing::warn!(?job, error = %format!("{e:#}"), "job failed");
            }
        }
    }

    async fn on_chain(&self, mapping: &str, key: &str) -> Result<Option<String>> {
        self.chain.mapping(mapping, key).await
    }

    /// Polls `check` until it returns true or the confirm timeout passes.
    async fn wait_for<F, Fut>(&self, mut check: F) -> Result<bool>
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = Result<bool>>,
    {
        let deadline = tokio::time::Instant::now() + self.confirm_timeout;
        loop {
            match check().await {
                Ok(true) => return Ok(true),
                Ok(false) => {}
                Err(e) => tracing::debug!(error = %e, "confirmation check failed; retrying"),
            }
            if tokio::time::Instant::now() >= deadline {
                return Ok(false);
            }
            tokio::time::sleep(self.poll_interval).await;
        }
    }

    async fn process_register(self: &Arc<Self>, key: &str) -> Result<()> {
        let row = db::flight(&self.pool, key).await?.ok_or_else(|| anyhow!("unknown flight {key}"))?;
        if row.reg_status.as_deref() == Some("confirmed") {
            return self.process_baseline(key).await;
        }
        let field_key = format!("{key}field");
        if self.on_chain("flights", &field_key).await?.is_some() {
            db::set_reg_status(&self.pool, key, "confirmed", None, None).await?;
            return self.process_baseline(key).await;
        }
        let close = row.close_height.unwrap_or(0) as u32;
        if self.chain.height().await? >= close {
            db::set_reg_status(&self.pool, key, "failed", None, Some("betting close height passed before registration")).await?;
            return Ok(());
        }
        let (value, sig) = (row.reg_value.clone().context("no signed registration")?, row.reg_signature.clone().context("no signature")?);
        let inputs = [value, sig, self.signer()?.address()];
        let attempt = self.chain.execute("register_flight", &inputs).await;
        match &attempt {
            Ok(tx) => db::set_reg_status(&self.pool, key, "submitted", Some(tx), None).await?,
            Err(e) => tracing::warn!(flight = %row.canonical_id, error = %format!("{e:#}"), "register_flight submit failed"),
        }
        let app = self.clone();
        let fk = field_key.clone();
        if self.wait_for(|| { let app = app.clone(); let fk = fk.clone(); async move { Ok(app.on_chain("flights", &fk).await?.is_some()) } }).await? {
            db::set_reg_status(&self.pool, key, "confirmed", None, None).await?;
            tracing::info!(flight = %row.canonical_id, "registration confirmed");
            self.process_baseline(key).await?;
        } else {
            let msg = attempt.err().map(|e| format!("{e:#}")).unwrap_or_else(|| "not confirmed in time".into());
            db::set_reg_status(&self.pool, key, "failed", None, Some(&msg)).await?;
            // Registration is time-sensitive (betting closes); retry once more shortly.
            if self.chain.height().await.unwrap_or(u32::MAX) < close {
                self.enqueue_later(Job::Register(key.to_string()), Duration::from_secs(30));
            }
        }
        Ok(())
    }

    async fn process_resolve(self: &Arc<Self>, key: &str) -> Result<()> {
        let res = db::result(&self.pool, key).await?.ok_or_else(|| anyhow!("no stored result for {key}"))?;
        let row = db::flight(&self.pool, key).await?.ok_or_else(|| anyhow!("unknown flight {key}"))?;
        let field_key = format!("{key}field");
        if res.tx_status != "confirmed" {
            if self.on_chain("results", &field_key).await?.is_none() {
                let close = row.close_height.unwrap_or(0) as u32;
                let height = self.chain.height().await?;
                if height < close {
                    let avg = self.clock.avg_block_secs(self.chain.as_ref()).await;
                    let mut wait = Duration::from_secs_f64(((close - height) as f64 * avg).clamp(10.0, 3600.0));
                    // A devnode's height can be advanced by hand, so look again soon.
                    if self.cfg.aleo_devnet {
                        wait = wait.min(Duration::from_secs(15));
                    }
                    tracing::info!(flight = %row.canonical_id, height, close, ?wait, "result ready before close height; waiting");
                    self.enqueue_later(Job::Resolve(key.to_string()), wait);
                    return Ok(());
                }
                // Always the same signed payload: never re-sign.
                let inputs = [res.value.clone(), res.signature.clone(), self.signer()?.address()];
                match self.chain.execute("resolve_flight", &inputs).await {
                    Ok(tx) => db::set_result_status(&self.pool, key, "submitted", Some(&tx), None).await?,
                    Err(e) => tracing::warn!(flight = %row.canonical_id, error = %format!("{e:#}"), "resolve_flight submit failed"),
                }
                let app = self.clone();
                let fk = field_key.clone();
                if !self.wait_for(|| { let app = app.clone(); let fk = fk.clone(); async move { Ok(app.on_chain("results", &fk).await?.is_some()) } }).await? {
                    db::set_result_status(&self.pool, key, "submitted", None, Some("not confirmed yet; retrying")).await?;
                    self.enqueue_later(Job::Resolve(key.to_string()), Duration::from_secs(60));
                    return Ok(());
                }
            }
            db::set_result_status(&self.pool, key, "confirmed", None, None).await?;
            db::set_resolve_state(&self.pool, key, "done").await?;
            tracing::info!(flight = %row.canonical_id, "result confirmed on-chain");
        }
        let details_done = self.process_final_details(key).await?;
        if self.cfg.auto_settle {
            self.refresh_markets().await?;
            for m in db::markets_for(&self.pool, key).await? {
                if m.state == 0 && (m.kind == MARKET_DELAY as i64 || details_done) {
                    self.enqueue_settle(m.market_id);
                }
            }
        }
        Ok(())
    }

    /// Puts the baseline gate on-chain while the flight is still open; gate-change markets
    /// need it. Flights registered before market types existed have none.
    async fn process_baseline(self: &Arc<Self>, key: &str) -> Result<()> {
        let Some(d) = db::details(&self.pool, key, STAGE_BASELINE as i64).await? else { return Ok(()) };
        if d.tx_status == "confirmed" {
            return Ok(());
        }
        let field_key = format!("{key}field");
        if self.on_chain("baselines", &field_key).await?.is_some() {
            return db::set_details_status(&self.pool, key, d.stage, "confirmed", None, None).await;
        }
        let close = db::flight(&self.pool, key).await?.and_then(|f| f.close_height).unwrap_or(0) as u32;
        if self.chain.height().await? >= close {
            return db::set_details_status(&self.pool, key, d.stage, "failed", None, Some("close height passed before the baseline")).await;
        }
        let attempt = self.chain.execute("register_baseline", &[d.value.clone(), d.signature.clone(), self.signer()?.address()]).await;
        match &attempt {
            Ok(tx) => db::set_details_status(&self.pool, key, d.stage, "submitted", Some(tx), None).await?,
            Err(e) => tracing::warn!(flight_key = %key, error = %format!("{e:#}"), "register_baseline submit failed"),
        }
        let app = self.clone();
        let fk = field_key.clone();
        if self.wait_for(|| { let app = app.clone(); let fk = fk.clone(); async move { Ok(app.on_chain("baselines", &fk).await?.is_some()) } }).await? {
            db::set_details_status(&self.pool, key, d.stage, "confirmed", None, None).await?;
            tracing::info!(flight_key = %key, "baseline confirmed");
        } else {
            let msg = attempt.err().map(|e| format!("{e:#}")).unwrap_or_else(|| "not confirmed in time".into());
            db::set_details_status(&self.pool, key, d.stage, "failed", None, Some(&msg)).await?;
            if self.chain.height().await.unwrap_or(u32::MAX) < close {
                self.enqueue_later(Job::Register(key.to_string()), Duration::from_secs(30));
            }
        }
        Ok(())
    }

    /// Puts the final gate and carousel on-chain after the result. Returns whether they are
    /// there; carousel and gate-change markets settle only then. Retries itself on failure.
    async fn process_final_details(self: &Arc<Self>, key: &str) -> Result<bool> {
        let Some(d) = db::details(&self.pool, key, STAGE_FINAL as i64).await? else { return Ok(false) };
        if d.tx_status == "confirmed" {
            return Ok(true);
        }
        let field_key = format!("{key}field");
        if self.on_chain("details", &field_key).await?.is_some() {
            db::set_details_status(&self.pool, key, d.stage, "confirmed", None, None).await?;
            return Ok(true);
        }
        let attempt = self.chain.execute("resolve_details", &[d.value.clone(), d.signature.clone(), self.signer()?.address()]).await;
        match &attempt {
            Ok(tx) => db::set_details_status(&self.pool, key, d.stage, "submitted", Some(tx), None).await?,
            Err(e) => tracing::warn!(flight_key = %key, error = %format!("{e:#}"), "resolve_details submit failed"),
        }
        let app = self.clone();
        let fk = field_key.clone();
        if self.wait_for(|| { let app = app.clone(); let fk = fk.clone(); async move { Ok(app.on_chain("details", &fk).await?.is_some()) } }).await? {
            db::set_details_status(&self.pool, key, d.stage, "confirmed", None, None).await?;
            tracing::info!(flight_key = %key, "details confirmed on-chain");
            Ok(true)
        } else {
            let msg = attempt.err().map(|e| format!("{e:#}")).unwrap_or_else(|| "not confirmed in time".into());
            db::set_details_status(&self.pool, key, d.stage, "failed", None, Some(&msg)).await?;
            self.enqueue_later(Job::Resolve(key.to_string()), Duration::from_secs(60));
            Ok(false)
        }
    }

    async fn process_settle(self: &Arc<Self>, id: i64) -> Result<()> {
        if self.refresh_market(id).await?.is_some_and(|m| m.state != 0) {
            return Ok(());
        }
        let tx = self.chain.execute_market("settle_market", &[format!("{id}u64")]).await?;
        db::set_market_settle_tx(&self.pool, id, &tx).await?;
        let app = self.clone();
        let settled = self.wait_for(|| { let app = app.clone(); async move { Ok(app.refresh_market(id).await?.is_some_and(|m| m.state != 0)) } }).await?;
        if !settled {
            bail!("settle_market {id} not confirmed in time");
        }
        tracing::info!(market = id, "market settled");
        Ok(())
    }

    // -------------------------------------------------------------- markets

    /// Reads one market from chain (the market program) into the local mirror.
    pub async fn refresh_market(&self, id: i64) -> Result<Option<MarketRow>> {
        let Some(v) = self.chain.market_mapping("markets", &format!("{id}u64")).await? else { return Ok(None) };
        let fk = struct_member(&v, "flight_key")?;
        let threshold_minutes = literal_u64(&struct_member(&v, "threshold_minutes")?)? as i64;
        let (kind, param) = match db::market(&self.pool, id).await? {
            Some(known) => (known.kind, known.param),
            None => match self.chain.market_mapping("market_types", &format!("{id}u64")).await? {
                Some(t) => (literal_u64(&struct_member(&t, "kind")?)? as i64, literal_u64(&struct_member(&t, "param")?)? as i64),
                None => (MARKET_DELAY as i64, threshold_minutes),
            },
        };
        let m = MarketRow {
            market_id: id,
            flight_key: fk.trim_end_matches("field").to_string(),
            threshold_minutes,
            kind,
            param,
            yes_pool: literal_u64(&struct_member(&v, "yes_pool")?)? as i64,
            no_pool: literal_u64(&struct_member(&v, "no_pool")?)? as i64,
            state: literal_u64(&struct_member(&v, "state")?)? as i64,
            creator: struct_member(&v, "creator")?,
            settle_tx_id: None,
            updated_at: now(),
        };
        db::upsert_market(&self.pool, &m).await?;
        db::market(&self.pool, id).await
    }

    /// Settles open markets whose flight this publisher has resolved: settling right after the
    /// result can be missed (a restart in between) or rejected. One try per market per SETTLE_RETRY.
    pub async fn settle_pending(self: &Arc<Self>) -> Result<()> {
        if self.read_only() || !self.cfg.auto_settle {
            return Ok(());
        }
        for m in db::markets(&self.pool).await?.into_iter().filter(|m| m.state == 0) {
            if !db::result(&self.pool, &m.flight_key).await?.is_some_and(|r| r.tx_status == "confirmed") {
                continue;
            }
            if m.kind != MARKET_DELAY as i64
                && !db::details(&self.pool, &m.flight_key, STAGE_FINAL as i64).await?.is_some_and(|d| d.tx_status == "confirmed")
            {
                continue;
            }
            let due = {
                let mut tried = self.settle_tried.lock().unwrap();
                let due = tried.get(&m.market_id).is_none_or(|at| at.elapsed() >= SETTLE_RETRY);
                if due {
                    tried.insert(m.market_id, Instant::now());
                }
                due
            };
            if due {
                self.enqueue_settle(m.market_id);
            }
        }
        Ok(())
    }

    /// Picks up new markets and refreshes open ones.
    pub async fn refresh_markets(&self) -> Result<()> {
        let count = match self.chain.market_mapping("market_count", "0u8").await? {
            Some(v) => literal_u64(&v)? as i64,
            None => 0,
        };
        let known = db::market_count(&self.pool).await?;
        let open: Vec<i64> = db::markets(&self.pool).await?.into_iter().filter(|m| m.state == 0).map(|m| m.market_id).collect();
        for id in (known..count).chain(open) {
            if let Err(e) = self.refresh_market(id).await {
                tracing::debug!(market = id, error = %e, "market refresh failed");
            }
        }
        Ok(())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RegisterError {
    #[error("this publisher is a read-only mirror; flights are registered by the operator's publisher")]
    ReadOnly,
    #[error("flight not found in the feed")]
    NotFound,
    #[error("{0}")]
    Invalid(String),
    #[error("chain unavailable: {0}")]
    Chain(String),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sqlx::Error> for RegisterError {
    fn from(e: sqlx::Error) -> Self {
        RegisterError::Internal(e.into())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decided {
    pub status: u8,
    pub actual_time: u64,
}

/// Decision table: only a final feed state produces a result. A completed flight without
/// a time can't be resolved (it would fail the contract's checks), so it waits.
pub fn decide(f: &FeedFlight) -> Option<Decided> {
    let status = f.state.result_status()?;
    if status == STATUS_COMPLETED {
        let t = f.actual_time.filter(|t| *t > 0)?;
        return Some(Decided { status, actual_time: t as u64 });
    }
    Some(Decided { status, actual_time: 0 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        encoding::{STATUS_CANCELLED, STATUS_DIVERTED},
        feed::FeedState,
    };

    fn flight(state: FeedState, actual: Option<i64>) -> FeedFlight {
        FeedFlight {
            canonical_id: "MSY:A:DL1:2026-12-15".into(),
            feed_id: None,
            kind: 1,
            international: false,
            airline: "DL".into(),
            flight_number: "1".into(),
            city: "Atlanta".into(),
            gate: "C8".into(),
            bags: "1".into(),
            date: "2026-12-15".into(),
            scheduled_time: 1_000_000,
            actual_time: actual,
            remarks: String::new(),
            state,
        }
    }

    #[test]
    fn decision_table() {
        assert_eq!(decide(&flight(FeedState::Pending, Some(1_000_600))), None, "estimates never resolve");
        assert_eq!(decide(&flight(FeedState::Completed, Some(1_002_400))), Some(Decided { status: STATUS_COMPLETED, actual_time: 1_002_400 }));
        assert_eq!(decide(&flight(FeedState::Completed, Some(999_000))), Some(Decided { status: STATUS_COMPLETED, actual_time: 999_000 }), "early");
        assert_eq!(decide(&flight(FeedState::Completed, None)), None, "completed without a time waits");
        assert_eq!(decide(&flight(FeedState::Cancelled, Some(1_000_000))), Some(Decided { status: STATUS_CANCELLED, actual_time: 0 }));
        assert_eq!(decide(&flight(FeedState::Diverted, None)), Some(Decided { status: STATUS_DIVERTED, actual_time: 0 }));
    }
}
