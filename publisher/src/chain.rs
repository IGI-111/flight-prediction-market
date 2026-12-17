//! Aleo access: REST reads against the node API, and transaction execution through the
//! `leo execute` CLI (which handles proving, fees and broadcast).
//!
//! Confirmation is judged from on-chain state (mappings), not tx status: that's what
//! matters, it's idempotent across retries, and it sidesteps rejected-tx bookkeeping.

use std::{path::PathBuf, process::Stdio, str::FromStr, sync::Mutex, time::{Duration, Instant}};

use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use serde::Deserialize;
use snarkvm_console::program::{Identifier, Plaintext, Value};
use tokio::process::Command;

use crate::{config::Secret, signer::Net};

#[async_trait]
pub trait Chain: Send + Sync {
    async fn height(&self) -> Result<u32>;
    async fn block_timestamp(&self, height: u32) -> Result<i64>;
    /// A mapping value of the feed program (flights, results, details) as Aleo plaintext, or
    /// None when the key is absent.
    async fn mapping(&self, mapping: &str, key: &str) -> Result<Option<String>>;
    /// Executes `function` of the feed program with literal `inputs` from the fee-payer
    /// account; returns the tx id.
    async fn execute(&self, function: &str, inputs: &[String]) -> Result<String>;
    /// `mapping` in the program the markets live in. That program reads the feed program's
    /// flights and results; by default they are the same program.
    async fn market_mapping(&self, mapping: &str, key: &str) -> Result<Option<String>> {
        self.mapping(mapping, key).await
    }
    /// `execute` in the program the markets live in.
    async fn execute_market(&self, function: &str, inputs: &[String]) -> Result<String> {
        self.execute(function, inputs).await
    }
}

pub struct AleoChain {
    http: reqwest::Client,
    /// e.g. `https://api.explorer.provable.com/v1`
    endpoint: String,
    network: String,
    program_id: String,
    market_program_id: String,
    devnet: bool,
    leo_bin: PathBuf,
    /// None on a read-only mirror, which never submits.
    fee_payer_key: Option<Secret>,
}

impl AleoChain {
    #[allow(clippy::too_many_arguments)]
    pub fn new(http: reqwest::Client, endpoint: &str, network: &str, program_id: &str, market_program_id: &str, devnet: bool, leo_bin: PathBuf, fee_payer_key: Option<Secret>) -> Self {
        Self {
            http,
            endpoint: endpoint.trim_end_matches('/').to_string(),
            network: network.to_string(),
            program_id: program_id.to_string(),
            market_program_id: market_program_id.to_string(),
            devnet,
            leo_bin,
            fee_payer_key,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}/{}/{}", self.endpoint, self.network, path)
    }

    async fn get_json<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T> {
        let resp = self.http.get(self.url(path)).timeout(Duration::from_secs(15)).send().await?;
        let status = resp.status();
        let body = resp.text().await?;
        if !status.is_success() {
            bail!("GET {path}: {status}: {}", body.chars().take(200).collect::<String>());
        }
        serde_json::from_str(&body).with_context(|| format!("GET {path}: unexpected body {}", body.chars().take(200).collect::<String>()))
    }
}

#[derive(Deserialize)]
struct ExecuteOutput {
    transaction_id: String,
}

#[async_trait]
impl Chain for AleoChain {
    async fn height(&self) -> Result<u32> {
        self.get_json("block/height/latest").await
    }

    async fn block_timestamp(&self, height: u32) -> Result<i64> {
        let block: serde_json::Value = self.get_json(&format!("block/{height}")).await?;
        block.pointer("/header/metadata/timestamp").and_then(|t| t.as_i64()).ok_or_else(|| anyhow!("block {height} has no timestamp"))
    }

    async fn mapping(&self, mapping: &str, key: &str) -> Result<Option<String>> {
        self.mapping_in(&self.program_id, mapping, key).await
    }

    async fn execute(&self, function: &str, inputs: &[String]) -> Result<String> {
        self.execute_in(&self.program_id, function, inputs).await
    }

    async fn market_mapping(&self, mapping: &str, key: &str) -> Result<Option<String>> {
        self.mapping_in(&self.market_program_id, mapping, key).await
    }

    async fn execute_market(&self, function: &str, inputs: &[String]) -> Result<String> {
        self.execute_in(&self.market_program_id, function, inputs).await
    }
}

impl AleoChain {
    async fn mapping_in(&self, program: &str, mapping: &str, key: &str) -> Result<Option<String>> {
        let v: Option<String> = self.get_json(&format!("program/{program}/mapping/{mapping}/{key}")).await?;
        Ok(v)
    }

    async fn execute_in(&self, program: &str, function: &str, inputs: &[String]) -> Result<String> {
        let Some(fee_payer_key) = &self.fee_payer_key else {
            bail!("read-only mirror: no key to submit {function}");
        };
        let dir = tempfile_dir()?;
        let out = dir.join("execute.json");
        let mut cmd = Command::new(&self.leo_bin);
        cmd.arg("execute")
            .arg(format!("{program}::{function}"))
            .args(inputs)
            .args(["--broadcast", "-y", "--network", &self.network, "--endpoint", &self.endpoint])
            .arg(format!("--json-output={}", out.display()))
            // The key goes through the environment, never argv (visible in `ps`).
            .env("PRIVATE_KEY", fee_payer_key.expose())
            .current_dir(&dir)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        if self.devnet {
            cmd.arg("--devnet");
        }
        let started = Instant::now();
        let output = tokio::time::timeout(Duration::from_secs(600), cmd.output()).await.context("leo execute timed out")??;
        let log = String::from_utf8_lossy(&output.stderr).to_string() + &String::from_utf8_lossy(&output.stdout);
        let parsed = std::fs::read(&out).ok().and_then(|b| serde_json::from_slice::<ExecuteOutput>(&b).ok());
        let _ = std::fs::remove_dir_all(&dir);
        tracing::info!(function, secs = started.elapsed().as_secs(), ok = output.status.success(), "leo execute");
        match parsed {
            Some(o) if output.status.success() || !o.transaction_id.is_empty() => Ok(o.transaction_id),
            _ => Err(anyhow!("leo execute {function} failed ({}): {}", output.status, tail(&strip_ansi(&log), 1200))),
        }
    }
}

fn tempfile_dir() -> Result<PathBuf> {
    let dir = std::env::temp_dir().join(format!("publisher-leo-{}-{}", std::process::id(), rand::random::<u64>()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn tail(s: &str, n: usize) -> &str {
    let start = s.len().saturating_sub(n);
    let start = (start..s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(s.len());
    &s[start..]
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            for d in chars.by_ref() {
                if d.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Reads a member of an Aleo struct plaintext, e.g. `struct_member(v, "state") == "0u8"`.
pub fn struct_member(value: &str, member: &str) -> Result<String> {
    let v = Value::<Net>::from_str(value)?;
    let Value::Plaintext(Plaintext::Struct(members, _)) = v else { bail!("not a struct: {value}") };
    let id = Identifier::<Net>::from_str(member)?;
    members.get(&id).map(|m| m.to_string()).ok_or_else(|| anyhow!("no member {member} in {value}"))
}

/// Parses an Aleo integer literal such as `42u64` / `7u8`.
pub fn literal_u64(s: &str) -> Result<u64> {
    let digits: String = s.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().with_context(|| format!("not an integer literal: {s}"))
}

/// Average block time over the last `window` blocks, cached for `ttl`.
pub struct BlockClock {
    cache: Mutex<Option<(Instant, f64)>>,
    ttl: Duration,
    window: u32,
    fallback_secs: f64,
    fixed_secs: Option<f64>,
}

/// Measurements outside this range are treated as broken and replaced by the fallback.
const PLAUSIBLE_BLOCK_SECS: std::ops::RangeInclusive<f64> = 0.5..=120.0;

impl BlockClock {
    pub fn new(ttl: Duration, window: u32, fallback_secs: f64, fixed_secs: Option<f64>) -> Self {
        Self { cache: Mutex::new(None), ttl, window, fallback_secs, fixed_secs }
    }

    pub async fn avg_block_secs(&self, chain: &dyn Chain) -> f64 {
        if let Some(v) = self.fixed_secs {
            return v;
        }
        if let Some((at, v)) = *self.cache.lock().unwrap()
            && at.elapsed() < self.ttl {
                return v;
            }
        let measured = async {
            let h = chain.height().await?;
            let lo = h.saturating_sub(self.window);
            if h == lo {
                return Ok::<_, anyhow::Error>(None);
            }
            let (t1, t0) = (chain.block_timestamp(h).await?, chain.block_timestamp(lo).await?);
            Ok(Some((t1 - t0) as f64 / (h - lo) as f64))
        }
        .await;
        let v = match measured {
            Ok(Some(v)) if PLAUSIBLE_BLOCK_SECS.contains(&v) => v,
            Ok(Some(v)) => {
                tracing::warn!(measured = v, fallback = self.fallback_secs, "implausible block time; using fallback");
                self.fallback_secs
            }
            Ok(_) => self.fallback_secs,
            Err(e) => {
                tracing::warn!(error = %e, "block time measurement failed; using fallback");
                self.fallback_secs
            }
        };
        *self.cache.lock().unwrap() = Some((Instant::now(), v));
        v
    }
}

/// `height_for(t) = current_height + ceil((t - now) / avg_block_seconds)`, never below current + 1.
pub fn height_for(current_height: u32, now: i64, t: i64, avg_block_secs: f64) -> u32 {
    let blocks = ((t - now) as f64 / avg_block_secs).ceil();
    let blocks = blocks.clamp(1.0, u32::MAX as f64 / 2.0) as u32;
    current_height.saturating_add(blocks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_struct_members() {
        let v = "{\n  flight_key: 12field,\n  threshold_minutes: 30u32,\n  yes_pool: 100u64,\n  no_pool: 0u64,\n  state: 0u8,\n  creator: aleo1txgqtngdpak0grxl359gt52ng73axuhm0kjsvdsz4mf55dh8rcrsrl7p33\n}";
        assert_eq!(struct_member(v, "state").unwrap(), "0u8");
        assert_eq!(literal_u64(&struct_member(v, "yes_pool").unwrap()).unwrap(), 100);
        assert!(struct_member(v, "nope").is_err());
    }

    #[test]
    fn heights() {
        assert_eq!(height_for(1000, 0, 100, 10.0), 1010);
        assert_eq!(height_for(1000, 0, 101, 10.0), 1011);
        assert_eq!(height_for(1000, 100, 0, 10.0), 1001, "past times clamp to the next block");
    }

    #[test]
    fn strips_ansi() {
        assert_eq!(strip_ansi("\u{1b}[31mError\u{1b}[0m: x"), "Error: x");
        assert_eq!(tail("héllo", 3), "llo");
    }
}
