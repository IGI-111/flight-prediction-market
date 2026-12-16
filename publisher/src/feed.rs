//! The MSY flight-status feed (`https://flymsy.com/wp-json/flight-status/flights`).
//!
//! A JSON array covering a rolling window (~2 h back to ~5 h ahead). Times are MSY local
//! (America/Chicago) without an offset. `actual_time` is the current estimate until the
//! flight is final; `remarks` carries the state (`On Time`, `Now  9:47P`, `Arrived`, ...).

use anyhow::{Context, Result, anyhow};
use chrono::{NaiveDateTime, TimeZone};
use chrono_tz::America::Chicago;
use serde::{Deserialize, Serialize};

use crate::encoding::{KIND_ARRIVAL, KIND_DEPARTURE, STATUS_CANCELLED, STATUS_COMPLETED, STATUS_DIVERTED};

#[derive(Debug, Clone, Deserialize)]
struct RawRow {
    #[serde(default)]
    id: Option<String>,
    type1: String,
    #[serde(default)]
    type2: Option<String>,
    airline: String,
    flight_number: String,
    #[serde(default)]
    city: Option<String>,
    date: String,
    scheduled_time: String,
    #[serde(default)]
    actual_time: Option<String>,
    #[serde(default)]
    gate: Option<String>,
    /// Baggage carousel for arrivals ("1".."6", "INT"), filled a few hours before landing.
    #[serde(default)]
    bags: Option<String>,
    #[serde(default)]
    remarks: Option<String>,
}

/// What the feed says about a flight's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FeedState {
    /// Not final yet (scheduled, on time, estimated, boarding, landed-but-not-at-gate...).
    Pending,
    Completed,
    Cancelled,
    Diverted,
}

impl FeedState {
    pub fn result_status(self) -> Option<u8> {
        match self {
            FeedState::Pending => None,
            FeedState::Completed => Some(STATUS_COMPLETED),
            FeedState::Cancelled => Some(STATUS_CANCELLED),
            FeedState::Diverted => Some(STATUS_DIVERTED),
        }
    }
}

/// Final remark prefixes (lowercase). Everything else is Pending. Tune here as we learn
/// the feed's vocabulary (`publisher record-feed` collects samples).
const FINAL_REMARKS: &[(&str, FeedState)] = &[
    ("arrived", FeedState::Completed),
    ("departed", FeedState::Completed),
    ("cancel", FeedState::Cancelled),
    ("canceled", FeedState::Cancelled),
    ("divert", FeedState::Diverted),
];

/// Remarks we know to be non-final; anything not here or in FINAL_REMARKS gets logged once.
const KNOWN_PENDING: &[&str] = &["on time", "now", "delayed", "early", "boarding", "landed", "gate", "final", "scheduled", ""];

pub fn classify(remarks: &str) -> FeedState {
    let r = remarks.trim().to_lowercase();
    FINAL_REMARKS
        .iter()
        .find(|(prefix, _)| r.starts_with(prefix))
        .map(|(_, s)| *s)
        .unwrap_or(FeedState::Pending)
}

pub fn is_known_remark(remarks: &str) -> bool {
    let r = remarks.trim().to_lowercase();
    classify(&r) != FeedState::Pending || KNOWN_PENDING.iter().any(|p| if p.is_empty() { r.is_empty() } else { r.starts_with(p) })
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FeedFlight {
    /// `MSY:{A|D}:{airline}{flight_number}:{date}`
    pub canonical_id: String,
    pub feed_id: Option<String>,
    pub kind: u8,
    pub international: bool,
    pub airline: String,
    pub flight_number: String,
    pub city: String,
    pub gate: String,
    /// Baggage carousel, "" until the feed shows one.
    pub bags: String,
    pub date: String,
    /// unix seconds
    pub scheduled_time: i64,
    /// unix seconds; the estimate until final, then the actual time
    pub actual_time: Option<i64>,
    pub remarks: String,
    pub state: FeedState,
}

impl FeedFlight {
    /// Minutes late per the current estimate/actual (negative = early).
    pub fn delay_minutes(&self) -> Option<i64> {
        self.actual_time.map(|a| (a - self.scheduled_time).div_euclid(60))
    }
}

/// Parses `YYYY-MM-DD HH:MM:SS` in MSY local time into unix seconds.
/// Ambiguous times (DST fall-back hour) resolve to the earlier instant; nonexistent ones
/// (spring-forward gap) shift forward an hour.
pub fn local_to_unix(s: &str) -> Result<i64> {
    let naive = NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%d %H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%d %H:%M"))
        .with_context(|| format!("bad feed time {s:?}"))?;
    let dt = match Chicago.from_local_datetime(&naive) {
        chrono::LocalResult::Single(t) => t,
        chrono::LocalResult::Ambiguous(a, _) => a,
        chrono::LocalResult::None => Chicago
            .from_local_datetime(&(naive + chrono::Duration::hours(1)))
            .earliest()
            .ok_or_else(|| anyhow!("unrepresentable local time {s:?}"))?,
    };
    Ok(dt.timestamp())
}

fn parse_row(row: RawRow) -> Result<FeedFlight> {
    let kind = match row.type1.trim() {
        "A" => KIND_ARRIVAL,
        "D" => KIND_DEPARTURE,
        other => return Err(anyhow!("unknown type1 {other:?}")),
    };
    let airline = row.airline.trim().to_uppercase();
    let flight_number = row.flight_number.trim().to_string();
    let date = row.date.trim().to_string();
    let remarks = row.remarks.unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ");
    let actual_time = match row.actual_time.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() && !t.starts_with("0000") => Some(local_to_unix(t)?),
        _ => None,
    };
    Ok(FeedFlight {
        canonical_id: format!("MSY:{}:{}{}:{}", row.type1.trim(), airline, flight_number, date),
        feed_id: row.id,
        kind,
        international: row.type2.as_deref() == Some("I"),
        airline,
        flight_number,
        city: row.city.unwrap_or_default().trim().to_string(),
        gate: row.gate.unwrap_or_default().trim().to_string(),
        bags: row.bags.unwrap_or_default().trim().to_string(),
        date,
        scheduled_time: local_to_unix(&row.scheduled_time)?,
        actual_time,
        state: classify(&remarks),
        remarks,
    })
}

/// Parses a raw feed body. Rows that fail to parse are skipped and reported.
pub fn parse(raw: &[u8]) -> Result<(Vec<FeedFlight>, Vec<String>)> {
    let rows: Vec<RawRow> = serde_json::from_slice(raw).context("feed is not a JSON array of flights")?;
    let mut flights = Vec::with_capacity(rows.len());
    let mut errors = Vec::new();
    for row in rows {
        let label = format!("{}{} {}", row.airline, row.flight_number, row.date);
        match parse_row(row) {
            Ok(f) => flights.push(f),
            Err(e) => errors.push(format!("{label}: {e:#}")),
        }
    }
    Ok((flights, errors))
}

/// Fetches the feed and returns the exact body bytes (the evidence).
pub async fn fetch(client: &reqwest::Client, url: &str) -> Result<Vec<u8>> {
    let resp = client.get(url).send().await?.error_for_status()?;
    Ok(resp.bytes().await?.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &[u8] = include_bytes!("../tests/fixtures/msy-2026-12-15T2152Z.json");

    #[test]
    fn classify_remarks() {
        assert_eq!(classify("Arrived"), FeedState::Completed);
        assert_eq!(classify("Departed"), FeedState::Completed);
        assert_eq!(classify("On Time"), FeedState::Pending);
        assert_eq!(classify("Now  9:47P"), FeedState::Pending);
        assert_eq!(classify("Cancelled"), FeedState::Cancelled);
        assert_eq!(classify("CANCELED"), FeedState::Cancelled);
        assert_eq!(classify("Diverted"), FeedState::Diverted);
        assert_eq!(classify("Landed"), FeedState::Pending);
        assert_eq!(classify(""), FeedState::Pending);
        assert!(is_known_remark("Now 4:43P"));
        assert!(!is_known_remark("Something New"));
    }

    #[test]
    fn local_times_convert_to_utc() {
        // CST (UTC-6)
        assert_eq!(local_to_unix("2026-12-15 20:45:00").unwrap(), 1_797_389_100);
        // CDT (UTC-5)
        assert_eq!(local_to_unix("2026-07-01 12:00:00").unwrap(), 1_782_925_200);
        // Spring-forward gap (02:30 doesn't exist on 2026-03-08) shifts to 03:30 CDT.
        assert_eq!(local_to_unix("2026-03-08 02:30:00").unwrap(), local_to_unix("2026-03-08 03:30:00").unwrap());
        // Fall-back (01:30 happens twice on 2026-11-01): earlier instant (CDT).
        assert_eq!(local_to_unix("2026-11-01 01:30:00").unwrap(), 1_793_514_600);
        assert!(local_to_unix("garbage").is_err());
    }

    #[test]
    fn parses_recorded_feed() {
        let (flights, errors) = parse(FIXTURE).unwrap();
        assert!(errors.is_empty(), "{errors:?}");
        assert_eq!(flights.len(), 87);
        assert!(flights.iter().any(|f| f.kind == KIND_ARRIVAL));
        assert!(flights.iter().any(|f| f.kind == KIND_DEPARTURE));

        let wn = flights.iter().find(|f| f.canonical_id == "MSY:D:WN3173:2026-12-15").unwrap();
        assert_eq!(wn.city, "Orlando");
        assert_eq!(wn.remarks, "Now 9:47P");
        assert_eq!(wn.state, FeedState::Pending);
        assert_eq!(wn.delay_minutes(), Some(62));

        let dl = flights.iter().find(|f| f.canonical_id == "MSY:A:DL2695:2026-12-15").unwrap();
        assert_eq!(dl.state, FeedState::Completed);
        assert_eq!(dl.delay_minutes(), Some(-21));

        let departed: Vec<_> = flights.iter().filter(|f| f.remarks == "Departed").collect();
        assert!(departed.iter().all(|f| f.state == FeedState::Completed && f.kind == KIND_DEPARTURE));
    }

    #[test]
    fn rows_with_bad_times_are_reported_not_fatal() {
        let raw = br#"[{"type1":"A","airline":"DL","flight_number":"1","date":"2026-12-15","scheduled_time":"nope"},
                       {"type1":"D","airline":"WN","flight_number":"2","date":"2026-12-15","scheduled_time":"2026-12-15 10:00:00","actual_time":"","remarks":"On Time"}]"#;
        let (flights, errors) = parse(raw).unwrap();
        assert_eq!(flights.len(), 1);
        assert_eq!(errors.len(), 1);
        assert_eq!(flights[0].actual_time, None);
    }
}
