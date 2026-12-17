use std::{fmt, net::SocketAddr, path::PathBuf};

use clap::Args;

/// A secret string that never prints itself.
#[derive(Clone)]
pub struct Secret(String);

impl Secret {
    pub fn new(s: impl Into<String>) -> Self {
        Self(s.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

impl fmt::Display for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

impl std::str::FromStr for Secret {
    type Err = std::convert::Infallible;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Ok(Self(s.to_string()))
    }
}

#[derive(Debug, Clone, Args)]
pub struct Config {
    #[arg(long, env = "FEED_URL", default_value = "https://flymsy.com/wp-json/flight-status/flights")]
    pub feed_url: String,
    /// The feed is edge-cached for 10 min; polling faster than ~2 min buys little.
    #[arg(long, env = "FEED_POLL_SECS", default_value_t = 120)]
    pub feed_poll_secs: u64,

    /// Signs registrations and results. Never logged. Leave it unset to run a read-only mirror:
    /// the board and market mirror work, nothing is signed or submitted.
    #[arg(long, env = "VERIFIER_PRIVATE_KEY", hide_env_values = true)]
    pub verifier_private_key: Option<Secret>,
    /// Pays tx fees; defaults to the verifier key.
    #[arg(long, env = "FEE_PAYER_PRIVATE_KEY", hide_env_values = true)]
    pub fee_payer_private_key: Option<Secret>,

    #[arg(long, env = "ALEO_NETWORK", default_value = "testnet")]
    pub aleo_network: String,
    #[arg(long, env = "ALEO_ENDPOINT", default_value = "https://api.explorer.provable.com/v1")]
    pub aleo_endpoint: String,
    /// Set for a local `leo devnode`/devnet.
    #[arg(long, env = "ALEO_DEVNET", default_value_t = false)]
    pub aleo_devnet: bool,
    /// The verifier feed: flight registrations, results and gate/carousel details.
    #[arg(long, env = "PROGRAM_ID", default_value = "flight_markets.aleo")]
    pub program_id: String,
    /// Where the markets live. It reads the feed from PROGRAM_ID; the publisher mirrors and
    /// settles its markets.
    #[arg(long, env = "MARKET_PROGRAM_ID", default_value = "flight_markets_usdcx.aleo")]
    pub market_program_id: String,
    /// The token the markets are paid in, and the freeze list its private transfers prove
    /// they are not on (for the wallet).
    #[arg(long, env = "MARKET_TOKEN_PROGRAM", default_value = "test_usdcx_stablecoin.aleo")]
    pub market_token_program: String,
    #[arg(long, env = "MARKET_TOKEN_FREEZELIST", default_value = "test_usdcx_freezelist.aleo")]
    pub market_token_freezelist: String,
    #[arg(long, env = "MARKET_TOKEN_SYMBOL", default_value = "USDCx")]
    pub market_token_symbol: String,
    #[arg(long, env = "LEO_BIN", default_value = "leo")]
    pub leo_bin: PathBuf,
    /// Explorer link prefix for transactions in the UI, e.g. `https://testnet.explorer.provable.com/transaction/`.
    #[arg(long, env = "EXPLORER_TX_URL", default_value = "https://testnet.explorer.provable.com/transaction/")]
    pub explorer_tx_url: String,

    #[arg(long, env = "CLOSE_BUFFER_MIN", default_value_t = 30)]
    pub close_buffer_min: i64,
    #[arg(long, env = "MIN_LEAD_MIN", default_value_t = 45)]
    pub min_lead_min: i64,
    #[arg(long, env = "DEADLINE_HOURS", default_value_t = 24)]
    pub deadline_hours: i64,
    /// Used when the measured block time is implausible (e.g. a devnode whose genesis
    /// timestamp is far in the past).
    #[arg(long, env = "FALLBACK_BLOCK_SECS", default_value_t = 3.0)]
    pub fallback_block_secs: f64,
    /// Fixed seconds per block instead of measuring (for devnodes, which only make blocks on demand).
    #[arg(long, env = "BLOCK_SECS")]
    pub block_secs: Option<f64>,
    #[arg(long, env = "REGISTER_RATE_PER_IP_PER_HOUR", default_value_t = 20)]
    pub register_rate_per_ip_per_hour: usize,
    /// Call settle_market for open markets once a result is on-chain.
    #[arg(long, env = "AUTO_SETTLE", default_value_t = true, action = clap::ArgAction::Set)]
    pub auto_settle: bool,

    #[arg(long, env = "ADSB_URL", default_value = "https://opendata.adsb.fi/api/v2/lat/29.9934/lon/-90.258/dist/125")]
    pub adsb_url: String,
    /// adsb.fi lookup by callsign, anywhere; the radar uses it to find a selected flight.
    #[arg(long, env = "ADSB_CALLSIGN_URL", default_value = "https://opendata.adsb.fi/api/v2/callsign")]
    pub adsb_callsign_url: String,

    #[arg(long, env = "DATABASE_URL", default_value = "sqlite://publisher.db")]
    pub database_url: String,
    #[arg(long, env = "BIND", default_value = "127.0.0.1:4180")]
    pub bind: SocketAddr,
    /// Directory holding index.html, runway.js, ...
    #[arg(long, env = "STATIC_DIR", default_value = "..")]
    pub static_dir: PathBuf,
}

impl Config {
    /// The verifier key; None (also when set but empty) means a read-only mirror.
    pub fn verifier_key(&self) -> Option<&Secret> {
        self.verifier_private_key.as_ref().filter(|s| !s.expose().is_empty())
    }

    /// The fee-payer key, defaulting to the verifier key; None on a read-only mirror.
    pub fn fee_payer(&self) -> Option<Secret> {
        self.fee_payer_private_key.clone().filter(|s| !s.expose().is_empty()).or_else(|| self.verifier_key().cloned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_never_print() {
        let s = Secret::new("APrivateKey1zkpSECRET");
        assert_eq!(format!("{s}"), "[redacted]");
        assert_eq!(format!("{s:?}"), "[redacted]");
        assert_eq!(s.expose(), "APrivateKey1zkpSECRET");
    }
}
