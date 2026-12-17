//! HTTP API for the Runway UI, the static UI itself, and the cached adsb.fi proxy.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::Mutex as AsyncMutex;
use tower_http::{services::ServeFile, set_header::SetResponseHeader};

use crate::{
    chain::{literal_u64, struct_member},
    db::{self, FlightRow, MarketRow, ResultRow},
    keys::position_key,
    service::{App, RegisterError, now},
};

pub struct HttpState {
    pub app: Arc<App>,
    limiter: Mutex<HashMap<IpAddr, Vec<Instant>>>,
    adsb: AsyncMutex<AdsbCache>,
    lookups: Mutex<HashMap<String, (Instant, serde_json::Value)>>,
    /// Every adsb.fi request, area feed and callsign lookups alike, goes through this gate.
    adsb_gate: AsyncMutex<AdsbGate>,
    /// Set when adsb.fi answers 429: the area feed and callsign lookups share its rate limit,
    /// so neither calls it again before then.
    limited_until: Mutex<Option<Instant>>,
}

/// How long to leave adsb.fi alone after it answers 429 Too Many Requests.
const RATE_LIMIT_PAUSE: Duration = Duration::from_secs(30);

fn rate_limited(e: &anyhow::Error) -> bool {
    e.downcast_ref::<reqwest::Error>().and_then(|e| e.status()) == Some(StatusCode::TOO_MANY_REQUESTS)
}

impl HttpState {
    /// Time left before adsb.fi may be called again, if it rate-limited us.
    fn adsb_pause(&self) -> Option<Duration> {
        self.limited_until.lock().unwrap().and_then(|t| t.checked_duration_since(Instant::now()))
    }
    fn adsb_limited(&self) {
        *self.limited_until.lock().unwrap() = Some(Instant::now() + RATE_LIMIT_PAUSE);
    }
}

/// adsb.fi allows about one request a second per address: requests go one at a time, each
/// at least this long after the previous one finished.
const ADSB_SPACING: Duration = Duration::from_millis(1100);

/// Holder of the adsb.fi gate: `wait` before a request, `done` once it has finished.
#[derive(Default)]
struct AdsbGate {
    last: Option<Instant>,
}

impl AdsbGate {
    async fn wait(&self) {
        if let Some(last) = self.last {
            tokio::time::sleep(ADSB_SPACING.saturating_sub(last.elapsed())).await;
        }
    }
    fn done(&mut self) {
        self.last = Some(Instant::now());
    }
}

#[derive(Default)]
struct AdsbCache {
    snapshot: Option<(Instant, serde_json::Value)>,
    retry_at: Option<Instant>,
}

/// Files of the Runway UI served from STATIC_DIR. Explicit, so nothing else there leaks.
const STATIC_FILES: &[(&str, &str)] = &[
    ("/", "index.html"),
    ("/index.html", "index.html"),
    ("/runway.css", "runway.css"),
    ("/runway.js", "runway.js"),
    ("/chain.js", "chain.js"),
    ("/runway-chain.js", "runway-chain.js"),
    ("/runway-chain-math.mjs", "runway-chain-math.mjs"),
    ("/flight-map-data.js", "flight-map-data.js"),
    ("/runway.svg", "runway.svg"),
];

pub fn router(app: Arc<App>) -> Router {
    let static_dir = app.cfg.static_dir.clone();
    let state = Arc::new(HttpState { app, limiter: Mutex::new(HashMap::new()), adsb: AsyncMutex::new(AdsbCache::default()), lookups: Mutex::new(HashMap::new()), adsb_gate: AsyncMutex::new(AdsbGate::default()), limited_until: Mutex::new(None) });
    let mut r = Router::new()
        .route("/health", get(health))
        .route("/api/config", get(config))
        .route("/api/flights", get(flights))
        .route("/api/flights/register", post(register))
        .route("/flights/register", post(register))
        .route("/api/flights/{flight_key}", get(flight))
        .route("/api/flights/{flight_key}/evidence", get(evidence))
        .route("/api/markets", get(markets))
        .route("/api/markets/{id}", get(market))
        .route("/api/account/{address}", get(account))
        .route("/api/arrivals", get(arrivals))
        .route("/api/aircraft", get(aircraft));
    // Revalidate on every load, so a browser never runs an old script against a new page.
    for (route, file) in STATIC_FILES {
        let file = ServeFile::new(static_dir.join(file));
        r = r.route_service(route, SetResponseHeader::overriding(file, header::CACHE_CONTROL, HeaderValue::from_static("no-cache")));
    }
    r.with_state(state)
}

type St = State<Arc<HttpState>>;

struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        tracing::error!(error = %format!("{e:#}"), "request failed");
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, "internal error".into())
    }
}

type ApiResult<T> = Result<Json<T>, ApiError>;

// ------------------------------------------------------------------- views

#[derive(Serialize)]
struct FlightView {
    #[serde(flatten)]
    flight: FlightRow,
    route: String,
    /// Minutes late per the current estimate or actual time (negative = early).
    delay_minutes: Option<i64>,
    /// scheduled | on_time | delayed | early | departed | arrived | cancelled | diverted
    status: &'static str,
    result: Option<ResultView>,
    markets: Vec<MarketRow>,
    reg_tx_url: Option<String>,
    /// The gate signed when the flight was registered; gate-change markets compare against it.
    baseline_gate: Option<String>,
}

#[derive(Serialize)]
struct ResultView {
    status: i64,
    actual_time: i64,
    evidence_hash: String,
    evidence_sha256: String,
    tx_id: Option<String>,
    tx_status: String,
    tx_url: Option<String>,
}

fn status_of(f: &FlightRow) -> &'static str {
    match f.feed_state.as_str() {
        "completed" if f.kind == 1 => "arrived",
        "completed" => "departed",
        "cancelled" => "cancelled",
        "diverted" => "diverted",
        _ => match f.actual_time.map(|a| (a - f.scheduled_time) / 60) {
            Some(d) if d >= 5 => "delayed",
            Some(d) if d <= -5 => "early",
            Some(_) => "on_time",
            None => "scheduled",
        },
    }
}

async fn view(app: &App, f: FlightRow) -> anyhow::Result<FlightView> {
    let result = db::result(&app.pool, &f.flight_key).await?.map(|r: ResultRow| ResultView {
        tx_url: r.tx_id.as_ref().map(|t| format!("{}{t}", app.cfg.explorer_tx_url)),
        status: r.status,
        actual_time: r.actual_time,
        evidence_hash: r.evidence_hash,
        evidence_sha256: r.evidence_sha256,
        tx_id: r.tx_id,
        tx_status: r.tx_status,
    });
    let markets = db::markets_for(&app.pool, &f.flight_key).await?;
    let baseline_gate = db::details(&app.pool, &f.flight_key, crate::encoding::STAGE_BASELINE as i64)
        .await?
        .and_then(|d| crate::encoding::gate_name(d.gate as u32));
    Ok(FlightView {
        baseline_gate,
        route: if f.kind == 1 { format!("{} → MSY", f.city) } else { format!("MSY → {}", f.city) },
        delay_minutes: f.actual_time.map(|a| (a - f.scheduled_time).div_euclid(60)),
        status: status_of(&f),
        reg_tx_url: f.reg_tx_id.as_ref().map(|t| format!("{}{t}", app.cfg.explorer_tx_url)),
        result,
        markets,
        flight: f,
    })
}

// ------------------------------------------------------------------ routes

async fn health(State(s): St) -> Json<serde_json::Value> {
    let app = &s.app;
    let height = app.chain.height().await.ok();
    let feed = app.feed_status.read().await.clone();
    let lag = feed.as_ref().map(|f| now() - f.fetched_at);
    Json(json!({ "ok": feed.as_ref().is_some_and(|f| f.error.is_none()), "height": height, "feed": feed, "feed_lag_secs": lag }))
}

async fn config(State(s): St) -> Json<serde_json::Value> {
    let c = &s.app.cfg;
    Json(json!({
        // The verifier feed (flights, results, details) and the program the markets live in.
        "program_id": c.program_id,
        "market_program_id": c.market_program_id,
        // What the markets are paid in: one share pays one base unit (10^-decimals) if it wins.
        "token": {
            "program": c.market_token_program,
            "symbol": c.market_token_symbol,
            "decimals": 6,
            "freezelist": c.market_token_freezelist,
        },
        "network": c.aleo_network,
        "endpoint": c.aleo_endpoint,
        "devnet": c.aleo_devnet,
        "verifier": s.app.verifier_address().await,
        "read_only": s.app.read_only(),
        "explorer_tx_url": c.explorer_tx_url,
        "thresholds": [15, 30, 45, 60, 120, 180],
        // kind 1: late by `param` minutes; 2: bags on carousel `param` (10 = INT); 3: gate change before departure.
        "market_kinds": [
            { "kind": 1, "name": "delay", "flights": "both", "params": [15, 30, 45, 60, 120, 180] },
            { "kind": 2, "name": "carousel", "flights": "arrivals", "params": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
            { "kind": 3, "name": "gate_change", "flights": "departures", "params": [0] },
        ],
        "close_buffer_min": c.close_buffer_min,
        "min_lead_min": c.min_lead_min,
        "trust": "One verifier key signs what the MSY airport flight-status feed reports. The contract checks the signature and computes outcomes on-chain; the raw feed snapshot behind every result is published as evidence.",
    }))
}

#[derive(Deserialize)]
struct BoardQuery {
    kind: Option<String>,
}

async fn flights(State(s): St, Query(q): Query<BoardQuery>) -> ApiResult<Vec<FlightView>> {
    let kind = match q.kind.as_deref() {
        Some("A") | Some("a") | Some("arrivals") => Some(1),
        Some("D") | Some("d") | Some("departures") => Some(2),
        None | Some("") => None,
        Some(_) => return Err(ApiError(StatusCode::BAD_REQUEST, "kind must be A or D".into())),
    };
    let mut out = Vec::new();
    for f in db::board(&s.app.pool, kind, now() - 15 * 60, now() - 3 * 3600).await? {
        out.push(view(&s.app, f).await?);
    }
    Ok(Json(out))
}

async fn flight(State(s): St, Path(key): Path<String>) -> ApiResult<FlightView> {
    let f = db::flight(&s.app.pool, &key).await?.ok_or(ApiError(StatusCode::NOT_FOUND, "unknown flight".into()))?;
    Ok(Json(view(&s.app, f).await?))
}

async fn evidence(State(s): St, Path(key): Path<String>) -> Result<Response, ApiError> {
    let r = db::result(&s.app.pool, &key).await?.ok_or(ApiError(StatusCode::NOT_FOUND, "no result for this flight".into()))?;
    let raw = db::snapshot(&s.app.pool, &r.evidence_sha256).await?.ok_or(ApiError(StatusCode::NOT_FOUND, "snapshot missing".into()))?;
    let parsed: serde_json::Value = serde_json::from_slice(&raw).unwrap_or(serde_json::Value::Null);
    Ok(Json(json!({
        "evidence_sha256": r.evidence_sha256,
        "evidence_hash": r.evidence_hash,
        "signed_value": r.value,
        "signature": r.signature,
        "verifier": s.app.verifier_address().await,
        "raw": parsed,
        "note": "evidence_hash = first 31 bytes (big-endian) of SHA-256 over the exact feed response bytes",
    }))
    .into_response())
}

#[derive(Deserialize)]
struct RegisterBody {
    canonical_id: String,
}

async fn register(State(s): St, ConnectInfo(peer): ConnectInfo<SocketAddr>, Json(body): Json<RegisterBody>) -> Result<(StatusCode, Json<FlightView>), ApiError> {
    if !s.allow(peer.ip()) {
        return Err(ApiError(StatusCode::TOO_MANY_REQUESTS, "too many registrations from this address; try later".into()));
    }
    match s.app.register(&body.canonical_id).await {
        Ok(f) => {
            let code = if f.reg_status.as_deref() == Some("confirmed") { StatusCode::OK } else { StatusCode::ACCEPTED };
            Ok((code, Json(view(&s.app, f).await?)))
        }
        Err(e @ RegisterError::ReadOnly) => Err(ApiError(StatusCode::FORBIDDEN, e.to_string())),
        Err(RegisterError::NotFound) => Err(ApiError(StatusCode::NOT_FOUND, "flight not found in the feed".into())),
        Err(RegisterError::Invalid(m)) => Err(ApiError(StatusCode::UNPROCESSABLE_ENTITY, m)),
        Err(RegisterError::Chain(m)) => Err(ApiError(StatusCode::SERVICE_UNAVAILABLE, m)),
        Err(RegisterError::Internal(e)) => Err(e.into()),
    }
}

impl HttpState {
    fn allow(&self, ip: IpAddr) -> bool {
        let limit = self.app.cfg.register_rate_per_ip_per_hour;
        let mut map = self.limiter.lock().unwrap();
        let hits = map.entry(ip).or_default();
        hits.retain(|t| t.elapsed() < Duration::from_secs(3600));
        if hits.len() >= limit {
            return false;
        }
        hits.push(Instant::now());
        true
    }
}

async fn markets(State(s): St) -> ApiResult<Vec<MarketRow>> {
    Ok(Json(db::markets(&s.app.pool).await?))
}

async fn market(State(s): St, Path(id): Path<i64>) -> ApiResult<MarketRow> {
    // Read through to chain so the UI sees fresh pools right after a bet.
    let m = s.app.refresh_market(id).await?.ok_or(ApiError(StatusCode::NOT_FOUND, "unknown market".into()))?;
    Ok(Json(m))
}

#[derive(Serialize)]
struct PositionView {
    market_id: i64,
    flight_key: String,
    threshold_minutes: i64,
    yes_amount: u64,
    no_amount: u64,
    claimed: bool,
    market_state: i64,
}

async fn account(State(s): St, Path(address): Path<String>) -> ApiResult<serde_json::Value> {
    if !address.starts_with("aleo1") || address.len() != 63 {
        return Err(ApiError(StatusCode::BAD_REQUEST, "not an Aleo address".into()));
    }
    let chain = &s.app.chain;
    let balance = match chain.mapping("balances", &address).await? {
        Some(v) => literal_u64(&v)?,
        None => 0,
    };
    let mut positions = Vec::new();
    for m in db::markets(&s.app.pool).await? {
        let key = position_key(m.market_id as u64, &address)?;
        if let Some(v) = chain.mapping("positions", &key).await? {
            positions.push(PositionView {
                market_id: m.market_id,
                flight_key: m.flight_key.clone(),
                threshold_minutes: m.threshold_minutes,
                yes_amount: literal_u64(&struct_member(&v, "yes_amount")?)?,
                no_amount: literal_u64(&struct_member(&v, "no_amount")?)?,
                claimed: struct_member(&v, "claimed")? == "true",
                market_state: m.state,
            });
        }
    }
    Ok(Json(json!({ "address": address, "balance": balance, "positions": positions })))
}

/// Cached proxy of adsb.fi aircraft around MSY (30 s cache, 45 s backoff on errors, 30 s
/// pause after a 429).
async fn arrivals(State(s): St) -> Response {
    const TTL: Duration = Duration::from_secs(30);
    let mut cache = s.adsb.lock().await;
    if let Some((at, v)) = &cache.snapshot
        && at.elapsed() < TTL {
            return ([(header::CACHE_CONTROL, "no-store")], Json(v.clone())).into_response();
        }
    let stale = |c: &AdsbCache| match &c.snapshot {
        Some((_, v)) => {
            let mut v = v.clone();
            v["stale"] = json!(true);
            ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response()
        }
        None => (StatusCode::SERVICE_UNAVAILABLE, [(header::CACHE_CONTROL, "no-store")], Json(json!({ "error": "Aircraft feed unavailable" }))).into_response(),
    };
    if cache.retry_at.is_some_and(|t| Instant::now() < t) || s.adsb_pause().is_some() {
        return stale(&cache);
    }
    let mut gate = s.adsb_gate.lock().await;
    if s.adsb_pause().is_some() {
        return stale(&cache);
    }
    gate.wait().await;
    let fetched = fetch_adsb(&s.app.http, &s.app.cfg.adsb_url).await;
    gate.done();
    drop(gate);
    match fetched {
        Ok(v) => {
            cache.snapshot = Some((Instant::now(), v.clone()));
            cache.retry_at = None;
            ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response()
        }
        Err(e) => {
            tracing::warn!(error = %e, "adsb.fi fetch failed");
            if rate_limited(&e) {
                s.adsb_limited();
            }
            // With nothing to show yet, try again on the page's next poll rather than backing
            // off (the rate-limit pause above still applies).
            let backoff = if cache.snapshot.is_some() { 45 } else { 5 };
            cache.retry_at = Some(Instant::now() + Duration::from_secs(backoff));
            stale(&cache)
        }
    }
}

async fn fetch_adsb(http: &reqwest::Client, url: &str) -> anyhow::Result<serde_json::Value> {
    let payload: serde_json::Value = http.get(url).timeout(Duration::from_secs(20)).send().await?.error_for_status()?.json().await?;
    // adsb.fi lists aircraft under "aircraft" for an area and "ac" for callsigns (adsb.lol: "ac").
    let ac = ["ac", "aircraft"]
        .iter()
        .find_map(|k| payload.get(*k).and_then(|a| a.as_array()))
        .ok_or_else(|| anyhow::anyhow!("adsb.fi did not return aircraft"))?;
    const KEEP: &[&str] = &["hex", "flight", "lon", "lat", "alt_baro", "dst", "dir", "track", "gs", "seen_pos", "baro_rate", "geom_rate"];
    let aircraft: Vec<serde_json::Value> = ac
        .iter()
        .map(|row| serde_json::Value::Object(KEEP.iter().filter_map(|k| row.get(*k).map(|v| (k.to_string(), v.clone()))).collect()))
        .collect();
    Ok(json!({ "aircraft": aircraft, "fetchedAt": chrono::Utc::now().timestamp_millis() }))
}

/// `DAL3146,EDV3146` → the callsigns, if there are 1 to 8 of 3 to 8 capitals and digits.
fn parse_callsigns(raw: &str) -> Option<Vec<String>> {
    let list: Vec<String> = raw.split(',').map(|c| c.trim().to_string()).collect();
    let valid = |c: &String| (3..=8).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    (!list.is_empty() && list.len() <= 8 && list.iter().all(valid)).then_some(list)
}

#[derive(Deserialize)]
struct AircraftQuery {
    callsigns: String,
}

/// Aircraft flying under any of the given callsigns, wherever they are (adsb.fi, 30 s cache).
async fn aircraft(State(s): St, Query(q): Query<AircraftQuery>) -> Response {
    const TTL: Duration = Duration::from_secs(30);
    let Some(list) = parse_callsigns(&q.callsigns) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "callsigns must be 1 to 8 of A-Z and 0-9, 3 to 8 long" }))).into_response();
    };
    let key = list.join(",");
    let cached = |s: &HttpState| {
        s.lookups.lock().unwrap().get(&key).filter(|(at, _)| at.elapsed() < TTL).map(|(_, v)| v.clone())
    };
    let ok = |v: serde_json::Value| ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response();
    let busy = |secs: u64| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CACHE_CONTROL, "no-store".to_string()), (header::RETRY_AFTER, secs.max(1).to_string())],
            Json(json!({ "error": "Aircraft feed busy, retry shortly" })),
        )
            .into_response()
    };
    if let Some(v) = cached(&s) {
        return ok(v);
    }
    let mut gate = s.adsb_gate.lock().await;
    // Another request may have looked the same flight up while this one waited.
    if let Some(v) = cached(&s) {
        return ok(v);
    }
    if let Some(left) = s.adsb_pause() {
        return busy(left.as_secs() + 1);
    }
    gate.wait().await;
    let url = format!("{}/{}", s.app.cfg.adsb_callsign_url.trim_end_matches('/'), key);
    let fetched = fetch_adsb(&s.app.http, &url).await;
    // The gate stays held until the answer is cached, so a request for the same callsigns
    // waiting behind this one finds it in the cache.
    gate.done();
    match fetched {
        Ok(v) => {
            let mut lookups = s.lookups.lock().unwrap();
            lookups.retain(|_, (at, _)| at.elapsed() < TTL);
            lookups.insert(key, (Instant::now(), v.clone()));
            ok(v)
        }
        Err(e) => {
            tracing::warn!(error = %e, "adsb.fi callsign lookup failed");
            if rate_limited(&e) {
                s.adsb_limited();
                return busy(RATE_LIMIT_PAUSE.as_secs());
            }
            busy(5)
        }
    }
}

#[cfg(test)]
mod callsign_tests {
    use super::parse_callsigns;

    #[test]
    fn callsigns_are_validated() {
        assert_eq!(parse_callsigns("DAL3146,EDV3146"), Some(vec!["DAL3146".into(), "EDV3146".into()]));
        assert_eq!(parse_callsigns(""), None);
        assert_eq!(parse_callsigns("dal3146"), None);
        assert_eq!(parse_callsigns("DAL/../x"), None);
        assert_eq!(parse_callsigns("AB"), None);
        assert_eq!(parse_callsigns("ABCDEFGHI"), None);
        assert_eq!(parse_callsigns(&["DAL1"; 9].join(",")), None);
    }
}
