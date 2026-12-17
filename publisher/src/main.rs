use std::{net::SocketAddr, path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use publisher::{
    chain::{AleoChain, Chain},
    config::Config,
    db, feed,
    http::router,
    service::{App, now},
    signer::{Signer, verify_value},
};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(about = "MSY flight-market publisher")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the HTTP server, feed poller, resolver and tx queue.
    Serve(Box<Config>),
    /// Save raw feed snapshots periodically (to learn remark vocabulary / make fixtures).
    RecordFeed {
        #[arg(long, env = "FEED_URL", default_value = "https://flymsy.com/wp-json/flight-status/flights")]
        feed_url: String,
        #[arg(long, default_value = "tests/fixtures/recorded")]
        out: PathBuf,
        /// Minutes between snapshots; 0 = once.
        #[arg(long, default_value_t = 10)]
        every_min: u64,
    },
    /// Sign a dummy registration and check it with the contract's `verify_only` via `leo run`
    /// (valid must pass, tampered must fail). Offline; needs `leo` and the contract source.
    Roundtrip {
        #[arg(long, env = "VERIFIER_PRIVATE_KEY", hide_env_values = true)]
        verifier_private_key: String,
        #[arg(long, default_value = "../contracts/flight_markets")]
        contract_dir: PathBuf,
        #[arg(long, env = "LEO_BIN", default_value = "leo")]
        leo_bin: PathBuf,
    },
    /// Sign an Aleo value with the verifier key (debug helper).
    Sign {
        #[arg(long, env = "VERIFIER_PRIVATE_KEY", hide_env_values = true)]
        verifier_private_key: String,
        value: String,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,sqlx=warn"))).init();
    match Cli::parse().cmd {
        Cmd::Serve(cfg) => serve(*cfg).await,
        Cmd::RecordFeed { feed_url, out, every_min } => record_feed(&feed_url, &out, every_min).await,
        Cmd::Roundtrip { verifier_private_key, contract_dir, leo_bin } => roundtrip(&verifier_private_key, &contract_dir, &leo_bin).await,
        Cmd::Sign { verifier_private_key, value } => {
            let s = Signer::from_private_key(&verifier_private_key)?;
            println!("{}\n{}", s.sign_value(&value)?, s.address());
            Ok(())
        }
    }
}

fn http_client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().user_agent("msy-flight-markets/0.1").timeout(Duration::from_secs(20)).build()?)
}

async fn serve(cfg: Config) -> Result<()> {
    let http = http_client()?;
    let signer = cfg.verifier_key().map(|k| Signer::from_private_key(k.expose())).transpose()?;
    let pool = db::connect(&cfg.database_url).await?;
    let chain: Arc<dyn Chain> = Arc::new(AleoChain::new(
        http.clone(),
        &cfg.aleo_endpoint,
        &cfg.aleo_network,
        &cfg.program_id,
        &cfg.market_program_id,
        cfg.aleo_devnet,
        cfg.leo_bin.clone(),
        cfg.fee_payer(),
    ));
    let bind = cfg.bind;
    let poll = Duration::from_secs(cfg.feed_poll_secs.max(30));
    match &signer {
        Some(signer) => tracing::info!(verifier = %signer.address(), program = %cfg.program_id, markets = %cfg.market_program_id, endpoint = %cfg.aleo_endpoint, %bind, "starting publisher"),
        None => tracing::info!(program = %cfg.program_id, markets = %cfg.market_program_id, endpoint = %cfg.aleo_endpoint, %bind, "starting read-only mirror (no VERIFIER_PRIVATE_KEY): nothing is signed or submitted"),
    }
    if db::follow_markets(&pool, &cfg.market_program_id).await? {
        tracing::info!(markets = %cfg.market_program_id, "market program changed: mirroring its markets from scratch");
    }
    let (app, rx) = App::new(cfg, pool, chain, signer, http);

    app.recover().await?;
    tokio::spawn(app.clone().run_queue(rx));

    let poller = app.clone();
    tokio::spawn(async move {
        loop {
            match poller.ingest_once().await {
                Ok(n) => tracing::debug!(rows = n, "feed ingested"),
                Err(e) => tracing::warn!(error = %format!("{e:#}"), "feed poll failed"),
            }
            tokio::time::sleep(poll).await;
        }
    });

    let markets = app.clone();
    tokio::spawn(async move {
        loop {
            if let Err(e) = markets.refresh_markets().await {
                tracing::debug!(error = %e, "market refresh failed");
            }
            if let Err(e) = markets.settle_pending().await {
                tracing::warn!(error = %format!("{e:#}"), "settle retry failed");
            }
            tokio::time::sleep(Duration::from_secs(15)).await;
        }
    });

    let listener = tokio::net::TcpListener::bind(bind).await.with_context(|| format!("bind {bind}"))?;
    tracing::info!("UI and API on http://{bind}/");
    axum::serve(listener, router(app).into_make_service_with_connect_info::<SocketAddr>()).await?;
    Ok(())
}

async fn record_feed(url: &str, out: &PathBuf, every_min: u64) -> Result<()> {
    std::fs::create_dir_all(out)?;
    let http = http_client()?;
    loop {
        match feed::fetch(&http, url).await {
            Ok(raw) => {
                let ts = chrono::Utc::now().format("%Y-%m-%dT%H%MZ");
                let path = out.join(format!("msy-{ts}.json"));
                std::fs::write(&path, &raw)?;
                let (flights, errors) = feed::parse(&raw)?;
                let mut remarks: Vec<_> = flights.iter().map(|f| f.remarks.as_str()).filter(|r| !feed::is_known_remark(r)).collect();
                remarks.sort();
                remarks.dedup();
                println!("{} rows={} errors={} unknown_remarks={remarks:?}", path.display(), flights.len(), errors.len());
            }
            Err(e) => eprintln!("fetch failed: {e:#}"),
        }
        if every_min == 0 {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(every_min * 60)).await;
    }
}

async fn roundtrip(key: &str, contract_dir: &PathBuf, leo: &PathBuf) -> Result<()> {
    use publisher::encoding::{FlightRegistration, flight_key};
    let signer = Signer::from_private_key(key)?;
    let reg = FlightRegistration { flight_key: flight_key("MSY:A:TEST1:2026-01-01"), kind: 1, scheduled_time: now() as u64, close_height: 1000, deadline_height: 2000 };
    let value = reg.to_plaintext();
    let sig = signer.sign_value(&value)?;
    anyhow::ensure!(verify_value(&signer.address(), &sig, &value)?, "local verify failed");

    let run = |v: String| {
        let (sig, addr) = (sig.clone(), signer.address());
        async move {
            let out = tokio::process::Command::new(leo)
                .args(["run", "verify_only"])
                .arg(&v)
                .arg(&sig)
                .arg(&addr)
                .arg("--path")
                .arg(contract_dir)
                .output()
                .await?;
            anyhow::Ok(out.status.success())
        }
    };
    let ok = run(value.clone()).await?;
    let tampered = run(FlightRegistration { scheduled_time: reg.scheduled_time + 1, ..reg }.to_plaintext()).await?;
    println!("verifier {}\nvalid signature accepted by contract: {ok}\ntampered value rejected by contract: {}", signer.address(), !tampered);
    anyhow::ensure!(ok && !tampered, "round-trip FAILED");
    println!("round-trip OK");
    Ok(())
}
