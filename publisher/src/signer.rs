//! Signs Leo struct values exactly as `leo account sign -m` does and as the contract's
//! `signature::verify(sig, signer, value)` checks: Schnorr over `Value::to_fields()`.

use std::str::FromStr;

use anyhow::{Context, Result};
use snarkvm_console::{
    account::{Address, PrivateKey, Signature},
    network::TestnetV0,
    program::{ToFields, Value},
};

pub type Net = TestnetV0;

pub struct Signer {
    key: PrivateKey<Net>,
    address: Address<Net>,
}

impl Signer {
    pub fn from_private_key(s: &str) -> Result<Self> {
        let key = PrivateKey::<Net>::from_str(s.trim()).context("invalid Aleo private key")?;
        let address = Address::try_from(&key)?;
        Ok(Self { key, address })
    }

    pub fn address(&self) -> String {
        self.address.to_string()
    }

    /// Signs an Aleo plaintext value such as `{ version: 1u8, ... }`; returns `sign1...`.
    pub fn sign_value(&self, value: &str) -> Result<String> {
        let fields = Value::<Net>::from_str(value)
            .with_context(|| format!("not an Aleo value: {value}"))?
            .to_fields()?;
        let sig = self.key.sign(&fields, &mut rand::rng())?;
        Ok(sig.to_string())
    }
}

/// Verifies `sig` by `address` over an Aleo plaintext value.
pub fn verify_value(address: &str, sig: &str, value: &str) -> Result<bool> {
    let address = Address::<Net>::from_str(address)?;
    let sig = Signature::<Net>::from_str(sig)?;
    let fields = Value::<Net>::from_str(value)?.to_fields()?;
    Ok(sig.verify(&address, &fields))
}

/// The address for a private key, without keeping the key around.
pub fn address_of(private_key: &str) -> Result<String> {
    Ok(Signer::from_private_key(private_key)?.address())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Throwaway test key (seed 4242), same as contracts/flight_markets/tests/gen_tests.py.
    const PK: &str = "APrivateKey1zkp6aZoQuQH3JYaJ4x69xy6e5aZGuRKHTUmcsccVucTaKuA";
    const ADDR: &str = "aleo1txgqtngdpak0grxl359gt52ng73axuhm0kjsvdsz4mf55dh8rcrsrl7p33";
    const REG: &str = "{ version: 1u8, flight_key: 123field, kind: 1u8, scheduled_time: 1000u64, close_height: 100u32, deadline_height: 200u32 }";

    #[test]
    fn address_matches_leo() {
        assert_eq!(address_of(PK).unwrap(), ADDR);
    }

    #[test]
    fn sign_then_verify_and_tamper() {
        let s = Signer::from_private_key(PK).unwrap();
        let sig = s.sign_value(REG).unwrap();
        assert!(verify_value(ADDR, &sig, REG).unwrap());
        let tampered = REG.replace("1000u64", "1001u64");
        assert!(!verify_value(ADDR, &sig, &tampered).unwrap());
    }

    /// Cross-check against the Leo CLI in both directions. Skipped when `leo` isn't on PATH.
    #[test]
    fn interoperates_with_leo_cli() {
        let Ok(out) = std::process::Command::new("leo")
            .args(["account", "sign", "--private-key", PK, "-m", REG])
            .output()
        else {
            eprintln!("leo not found; skipping");
            return;
        };
        let leo_sig = String::from_utf8_lossy(&out.stdout)
            .split_whitespace()
            .find(|w| w.starts_with("sign1"))
            .expect("leo printed a signature")
            .to_string();
        assert!(verify_value(ADDR, &leo_sig, REG).unwrap(), "Rust rejects Leo's signature");

        let ours = Signer::from_private_key(PK).unwrap().sign_value(REG).unwrap();
        let out = std::process::Command::new("leo")
            .args(["account", "verify", "-a", ADDR, "-s", &ours, "-m", REG])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_lowercase()
            + &String::from_utf8_lossy(&out.stderr).to_lowercase();
        assert!(out.status.success() && !text.contains("invalid") && !text.contains("fail"),
                "Leo rejects our signature: {text}");
    }
}
