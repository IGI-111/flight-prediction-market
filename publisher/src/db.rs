use std::str::FromStr;

use anyhow::Result;
use serde::Serialize;
use sqlx::{
    FromRow, SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};

use crate::{encoding::flight_key, feed::FeedFlight};

pub async fn connect(url: &str) -> Result<SqlitePool> {
    let opts = SqliteConnectOptions::from_str(url)?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new().max_connections(8).connect_with(opts).await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    Ok(pool)
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct FlightRow {
    pub flight_key: String,
    pub canonical_id: String,
    pub kind: i64,
    pub airline: String,
    pub flight_number: String,
    pub city: String,
    pub gate: String,
    pub bags: String,
    pub international: bool,
    pub date: String,
    pub scheduled_time: i64,
    pub actual_time: Option<i64>,
    pub remarks: String,
    pub feed_state: String,
    pub first_seen_at: i64,
    pub last_seen_at: i64,
    pub close_height: Option<i64>,
    pub deadline_height: Option<i64>,
    #[serde(skip)]
    pub reg_value: Option<String>,
    #[serde(skip)]
    pub reg_signature: Option<String>,
    pub reg_tx_id: Option<String>,
    pub reg_status: Option<String>,
    pub reg_error: Option<String>,
    pub resolve_state: Option<String>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ResultRow {
    pub flight_key: String,
    pub status: i64,
    pub actual_time: i64,
    pub evidence_hash: String,
    pub evidence_sha256: String,
    pub value: String,
    pub signature: String,
    pub tx_id: Option<String>,
    pub tx_status: String,
    pub tx_error: Option<String>,
    pub signed_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct MarketRow {
    pub market_id: i64,
    pub flight_key: String,
    pub threshold_minutes: i64,
    /// 1 late by `param` minutes, 2 bags on carousel `param`, 3 gate change before departure.
    pub kind: i64,
    pub param: i64,
    pub yes_pool: i64,
    pub no_pool: i64,
    pub state: i64,
    pub creator: String,
    pub settle_tx_id: Option<String>,
    pub updated_at: i64,
}

fn state_str(f: &FeedFlight) -> &'static str {
    match f.state {
        crate::feed::FeedState::Pending => "pending",
        crate::feed::FeedState::Completed => "completed",
        crate::feed::FeedState::Cancelled => "cancelled",
        crate::feed::FeedState::Diverted => "diverted",
    }
}

/// Inserts or refreshes a feed row. Registration columns are never touched here.
pub async fn upsert_flight(pool: &SqlitePool, f: &FeedFlight, now: i64) -> Result<()> {
    sqlx::query(
        "INSERT INTO flights (flight_key, canonical_id, kind, airline, flight_number, city, gate, international, date,
                              scheduled_time, actual_time, remarks, feed_state, first_seen_at, last_seen_at, bags)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15)
         ON CONFLICT (flight_key) DO UPDATE SET
            city = excluded.city, gate = excluded.gate, bags = excluded.bags, scheduled_time = excluded.scheduled_time,
            actual_time = excluded.actual_time, remarks = excluded.remarks, feed_state = excluded.feed_state,
            last_seen_at = excluded.last_seen_at",
    )
    .bind(flight_key(&f.canonical_id))
    .bind(&f.canonical_id)
    .bind(f.kind as i64)
    .bind(&f.airline)
    .bind(&f.flight_number)
    .bind(&f.city)
    .bind(&f.gate)
    .bind(f.international)
    .bind(&f.date)
    .bind(f.scheduled_time)
    .bind(f.actual_time)
    .bind(&f.remarks)
    .bind(state_str(f))
    .bind(now)
    .bind(&f.bags)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn flight(pool: &SqlitePool, flight_key: &str) -> Result<Option<FlightRow>> {
    Ok(sqlx::query_as("SELECT * FROM flights WHERE flight_key = ?").bind(flight_key).fetch_optional(pool).await?)
}

pub async fn flight_by_canonical(pool: &SqlitePool, canonical_id: &str) -> Result<Option<FlightRow>> {
    Ok(sqlx::query_as("SELECT * FROM flights WHERE canonical_id = ?").bind(canonical_id).fetch_optional(pool).await?)
}

/// Flights for the board: seen recently, or registered and not yet finished.
/// The board: flights the feed lists now (seen since `seen_since`), and registered flights
/// still waiting for a result that the feed listed since `registered_since`. A flight the
/// feed dropped long ago (it can stop listing a late flight before it lands) stays off the
/// board, though its markets are still resolved or voided at the deadline.
pub async fn board(pool: &SqlitePool, kind: Option<u8>, seen_since: i64, registered_since: i64) -> Result<Vec<FlightRow>> {
    Ok(sqlx::query_as(
        "SELECT * FROM flights
         WHERE (?1 IS NULL OR kind = ?1)
           AND (last_seen_at >= ?2
                OR (reg_status IN ('pending', 'submitted', 'confirmed')
                    AND COALESCE(resolve_state, '') NOT IN ('done', 'gave_up')
                    AND last_seen_at >= ?3))
         ORDER BY scheduled_time",
    )
    .bind(kind.map(i64::from))
    .bind(seen_since)
    .bind(registered_since)
    .fetch_all(pool)
    .await?)
}

/// Registered flights still waiting for a result.
pub async fn awaiting_result(pool: &SqlitePool) -> Result<Vec<FlightRow>> {
    Ok(sqlx::query_as("SELECT * FROM flights WHERE reg_status = 'confirmed' AND resolve_state = 'waiting'").fetch_all(pool).await?)
}

pub async fn set_registration(pool: &SqlitePool, key: &str, close: u32, deadline: u32, value: &str, sig: &str) -> Result<bool> {
    // Only the first registration wins; a concurrent second request sees rows_affected == 0.
    let r = sqlx::query(
        "UPDATE flights SET close_height = ?2, deadline_height = ?3, reg_value = ?4, reg_signature = ?5,
                            reg_status = 'pending', reg_error = NULL
         WHERE flight_key = ?1 AND reg_value IS NULL",
    )
    .bind(key)
    .bind(close as i64)
    .bind(deadline as i64)
    .bind(value)
    .bind(sig)
    .execute(pool)
    .await?;
    Ok(r.rows_affected() == 1)
}

pub async fn set_reg_status(pool: &SqlitePool, key: &str, status: &str, tx_id: Option<&str>, error: Option<&str>) -> Result<()> {
    sqlx::query(
        "UPDATE flights SET reg_status = ?2, reg_tx_id = COALESCE(?3, reg_tx_id), reg_error = ?4,
                resolve_state = CASE WHEN ?2 = 'confirmed' AND resolve_state IS NULL THEN 'waiting' ELSE resolve_state END
         WHERE flight_key = ?1",
    )
    .bind(key)
    .bind(status)
    .bind(tx_id)
    .bind(error)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn set_resolve_state(pool: &SqlitePool, key: &str, state: &str) -> Result<()> {
    sqlx::query("UPDATE flights SET resolve_state = ?2 WHERE flight_key = ?1").bind(key).bind(state).execute(pool).await?;
    Ok(())
}

/// Registrations not yet confirmed (resubmitted on startup).
pub async fn unconfirmed_registrations(pool: &SqlitePool) -> Result<Vec<FlightRow>> {
    Ok(sqlx::query_as("SELECT * FROM flights WHERE reg_status IN ('pending', 'submitted')").fetch_all(pool).await?)
}

pub async fn insert_snapshot(pool: &SqlitePool, sha256: &str, body: &[u8], now: i64) -> Result<()> {
    sqlx::query("INSERT OR IGNORE INTO snapshots (sha256, fetched_at, body) VALUES (?, ?, ?)")
        .bind(sha256)
        .bind(now)
        .bind(body)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn snapshot(pool: &SqlitePool, sha256: &str) -> Result<Option<Vec<u8>>> {
    Ok(sqlx::query_scalar("SELECT body FROM snapshots WHERE sha256 = ?").bind(sha256).fetch_optional(pool).await?)
}

/// Inserts the signed result. Returns false if one already exists (never re-sign).
pub async fn insert_result(pool: &SqlitePool, r: &ResultRow) -> Result<bool> {
    let res = sqlx::query(
        "INSERT OR IGNORE INTO results (flight_key, status, actual_time, evidence_hash, evidence_sha256, value, signature,
                                        tx_id, tx_status, tx_error, signed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?)",
    )
    .bind(&r.flight_key)
    .bind(r.status)
    .bind(r.actual_time)
    .bind(&r.evidence_hash)
    .bind(&r.evidence_sha256)
    .bind(&r.value)
    .bind(&r.signature)
    .bind(r.signed_at)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() == 1)
}

pub async fn result(pool: &SqlitePool, key: &str) -> Result<Option<ResultRow>> {
    Ok(sqlx::query_as("SELECT * FROM results WHERE flight_key = ?").bind(key).fetch_optional(pool).await?)
}

pub async fn unconfirmed_results(pool: &SqlitePool) -> Result<Vec<ResultRow>> {
    Ok(sqlx::query_as("SELECT * FROM results WHERE tx_status IN ('pending', 'submitted')").fetch_all(pool).await?)
}

pub async fn set_result_status(pool: &SqlitePool, key: &str, status: &str, tx_id: Option<&str>, error: Option<&str>) -> Result<()> {
    sqlx::query("UPDATE results SET tx_status = ?2, tx_id = COALESCE(?3, tx_id), tx_error = ?4 WHERE flight_key = ?1")
        .bind(key)
        .bind(status)
        .bind(tx_id)
        .bind(error)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn upsert_market(pool: &SqlitePool, m: &MarketRow) -> Result<()> {
    sqlx::query(
        "INSERT INTO markets (market_id, flight_key, threshold_minutes, yes_pool, no_pool, state, creator, updated_at, kind, param)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (market_id) DO UPDATE SET yes_pool = excluded.yes_pool, no_pool = excluded.no_pool,
             state = excluded.state, updated_at = excluded.updated_at, kind = excluded.kind, param = excluded.param",
    )
    .bind(m.market_id)
    .bind(&m.flight_key)
    .bind(m.threshold_minutes)
    .bind(m.yes_pool)
    .bind(m.no_pool)
    .bind(m.state)
    .bind(&m.creator)
    .bind(m.updated_at)
    .bind(m.kind)
    .bind(m.param)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn set_market_settle_tx(pool: &SqlitePool, id: i64, tx: &str) -> Result<()> {
    sqlx::query("UPDATE markets SET settle_tx_id = ? WHERE market_id = ?").bind(tx).bind(id).execute(pool).await?;
    Ok(())
}

pub async fn markets(pool: &SqlitePool) -> Result<Vec<MarketRow>> {
    Ok(sqlx::query_as("SELECT * FROM markets ORDER BY market_id").fetch_all(pool).await?)
}

pub async fn markets_for(pool: &SqlitePool, flight_key: &str) -> Result<Vec<MarketRow>> {
    Ok(sqlx::query_as("SELECT * FROM markets WHERE flight_key = ? ORDER BY kind, param").bind(flight_key).fetch_all(pool).await?)
}

pub async fn market(pool: &SqlitePool, id: i64) -> Result<Option<MarketRow>> {
    Ok(sqlx::query_as("SELECT * FROM markets WHERE market_id = ?").bind(id).fetch_optional(pool).await?)
}

/// Points the market mirror at `program`. Rows mirrored from another program are dropped,
/// since market ids restart in every program; `refresh_markets` reads them in again.
pub async fn follow_markets(pool: &SqlitePool, program: &str) -> Result<bool> {
    let current: Option<String> = sqlx::query_scalar("SELECT value FROM mirror_meta WHERE key = 'market_program'").fetch_optional(pool).await?;
    if current.as_deref() == Some(program) {
        return Ok(false);
    }
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM markets").execute(&mut *tx).await?;
    sqlx::query("INSERT INTO mirror_meta (key, value) VALUES ('market_program', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .bind(program)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(current.is_some())
}

pub async fn market_count(pool: &SqlitePool) -> Result<i64> {
    Ok(sqlx::query_scalar("SELECT COALESCE(MAX(market_id) + 1, 0) FROM markets").fetch_one(pool).await?)
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct DetailsRow {
    pub flight_key: String,
    /// 1 baseline (at registration), 2 final (with the result)
    pub stage: i64,
    pub gate: i64,
    pub carousel: i64,
    #[serde(skip)]
    pub value: String,
    #[serde(skip)]
    pub signature: String,
    pub tx_id: Option<String>,
    pub tx_status: String,
    pub tx_error: Option<String>,
    pub signed_at: i64,
}

/// Inserts signed details. Returns false if this flight already has them for this stage.
pub async fn insert_details(pool: &SqlitePool, d: &DetailsRow) -> Result<bool> {
    let res = sqlx::query(
        "INSERT OR IGNORE INTO details (flight_key, stage, gate, carousel, value, signature, tx_id, tx_status, tx_error, signed_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?)",
    )
    .bind(&d.flight_key)
    .bind(d.stage)
    .bind(d.gate)
    .bind(d.carousel)
    .bind(&d.value)
    .bind(&d.signature)
    .bind(d.signed_at)
    .execute(pool)
    .await?;
    Ok(res.rows_affected() == 1)
}

pub async fn details(pool: &SqlitePool, key: &str, stage: i64) -> Result<Option<DetailsRow>> {
    Ok(sqlx::query_as("SELECT * FROM details WHERE flight_key = ? AND stage = ?").bind(key).bind(stage).fetch_optional(pool).await?)
}

pub async fn unconfirmed_details(pool: &SqlitePool) -> Result<Vec<DetailsRow>> {
    Ok(sqlx::query_as("SELECT * FROM details WHERE tx_status IN ('pending', 'submitted')").fetch_all(pool).await?)
}

pub async fn set_details_status(pool: &SqlitePool, key: &str, stage: i64, status: &str, tx_id: Option<&str>, error: Option<&str>) -> Result<()> {
    sqlx::query("UPDATE details SET tx_status = ?3, tx_id = COALESCE(?4, tx_id), tx_error = ?5 WHERE flight_key = ?1 AND stage = ?2")
        .bind(key)
        .bind(stage)
        .bind(status)
        .bind(tx_id)
        .bind(error)
        .execute(pool)
        .await?;
    Ok(())
}
