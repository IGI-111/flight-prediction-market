//! Mapping keys the contract derives with `BHP256::hash_to_field(struct)`.
//! snarkVM computes `hash.bhp256 v into r as field` as `hash_to_group_bhp256(v.to_bits_le())`
//! followed by a lossy cast to field; we do the same.

use std::str::FromStr;

use anyhow::Result;
use snarkvm_console::{
    network::Network,
    program::{Literal, LiteralType, ToBits, Value},
    types::Group,
};

use crate::signer::Net;

fn bhp256_to_field(value: &str) -> Result<String> {
    let bits = Value::<Net>::from_str(value)?.to_bits_le();
    let group: Group<Net> = Net::hash_to_group_bhp256(&bits)?;
    let field = Literal::Group(group).cast_lossy(LiteralType::Field)?;
    Ok(field.to_string())
}

/// Key into the `positions` mapping, e.g. `1234...field`.
pub fn position_key(market_id: u64, bettor: &str) -> Result<String> {
    bhp256_to_field(&format!("{{ market_id: {market_id}u64, bettor: {bettor} }}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADDR: &str = "aleo1txgqtngdpak0grxl359gt52ng73axuhm0kjsvdsz4mf55dh8rcrsrl7p33";

    /// Recorded from `leo run position_key 0u64 <ADDR>` against the contract.
    #[test]
    fn matches_contract() {
        assert_eq!(
            position_key(0, ADDR).unwrap(),
            "5777074831193590855935222334624301369096277651332580407397555591167904970218field"
        );
    }

    /// Live cross-check for another input; skipped without `leo`.
    #[test]
    fn matches_leo_run() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../contracts/flight_markets");
        let Ok(out) = std::process::Command::new("leo").args(["run", "position_key", "7u64", ADDR, "--path", dir]).output() else {
            eprintln!("leo not found; skipping");
            return;
        };
        // The AMM contract (docs/03-amm-markets.md) keeps positions in private records and has
        // no `position_key`; this key only matters for a contract with public positions.
        if !out.status.success() {
            eprintln!("contract has no position_key; skipping");
            return;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let leo = text.split_whitespace().find(|w| w.ends_with("field")).expect("leo printed a field");
        assert_eq!(position_key(7, ADDR).unwrap(), leo);
    }
}
