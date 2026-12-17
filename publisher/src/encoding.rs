//! Shared formats from docs/00-overview.md §4: flight_key, evidence_hash and the signed
//! structs rendered as Leo plaintext (field order and type suffixes must match the contract).

use num_bigint::BigUint;
use serde::Serialize;
use sha2::{Digest, Sha256};

pub const VERSION: u8 = 1;

pub const KIND_ARRIVAL: u8 = 1;
pub const KIND_DEPARTURE: u8 = 2;

pub const STATUS_COMPLETED: u8 = 1;
pub const STATUS_CANCELLED: u8 = 2;
pub const STATUS_DIVERTED: u8 = 3;

/// First 31 bytes of SHA-256, big-endian, as a decimal field string (no `field` suffix).
pub fn field_from_sha256(bytes: &[u8]) -> (String, String) {
    let digest = Sha256::digest(bytes);
    let field = BigUint::from_bytes_be(&digest[..31]).to_string();
    (field, hex::encode(digest))
}

/// `flight_key` for a canonical id such as `MSY:A:DL1450:2026-12-15`.
pub fn flight_key(canonical_id: &str) -> String {
    field_from_sha256(canonical_id.as_bytes()).0
}

/// `(evidence_hash, full sha256 hex)` for raw feed response bytes.
pub fn evidence_hash(raw: &[u8]) -> (String, String) {
    field_from_sha256(raw)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FlightRegistration {
    pub flight_key: String,
    pub kind: u8,
    pub scheduled_time: u64,
    pub close_height: u32,
    pub deadline_height: u32,
}

impl FlightRegistration {
    pub fn to_plaintext(&self) -> String {
        format!(
            "{{ version: {VERSION}u8, flight_key: {}field, kind: {}u8, scheduled_time: {}u64, close_height: {}u32, deadline_height: {}u32 }}",
            self.flight_key, self.kind, self.scheduled_time, self.close_height, self.deadline_height
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FlightResult {
    pub flight_key: String,
    pub status: u8,
    pub actual_time: u64,
    pub evidence_hash: String,
}

impl FlightResult {
    pub fn to_plaintext(&self) -> String {
        format!(
            "{{ version: {VERSION}u8, flight_key: {}field, status: {}u8, actual_time: {}u64, evidence_hash: {}field }}",
            self.flight_key, self.status, self.actual_time, self.evidence_hash
        )
    }
}

/// `FlightDetails.stage`: taken when the flight is registered, or with its final status.
pub const STAGE_BASELINE: u8 = 1;
pub const STAGE_FINAL: u8 = 2;

/// Market kinds (`MarketType.kind` on-chain).
pub const MARKET_DELAY: u8 = 1;
pub const MARKET_CAROUSEL: u8 = 2;
pub const MARKET_GATE: u8 = 3;

/// Gate and baggage carousel as the contract's `FlightDetails` struct.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FlightDetails {
    pub flight_key: String,
    pub stage: u8,
    pub gate: u32,
    pub carousel: u8,
}

impl FlightDetails {
    pub fn new(flight_key: &str, stage: u8, gate: &str, bags: &str) -> Self {
        Self { flight_key: flight_key.to_string(), stage, gate: gate_code(gate), carousel: carousel_code(bags) }
    }

    pub fn to_plaintext(&self) -> String {
        format!(
            "{{ version: {VERSION}u8, flight_key: {}field, stage: {}u8, gate: {}u32, carousel: {}u8 }}",
            self.flight_key, self.stage, self.gate, self.carousel
        )
    }
}

/// Gate as a number: terminal letter (A = 1) times 1000 plus the gate number, so "B12" is 2012.
/// Empty is 0. Anything else gets a stable hash with the top bit set, which only needs to be
/// unequal to other gates.
pub fn gate_code(gate: &str) -> u32 {
    let g = gate.trim().to_ascii_uppercase();
    if g.is_empty() {
        return 0;
    }
    let mut chars = g.chars();
    let letter = chars.next().unwrap();
    let number = chars.as_str();
    if letter.is_ascii_uppercase() && !number.is_empty() && number.len() <= 3 && number.chars().all(|c| c.is_ascii_digit()) {
        return (letter as u32 - 'A' as u32 + 1) * 1000 + number.parse::<u32>().unwrap();
    }
    let hash = g.bytes().fold(0x811c9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x0100_0193));
    hash | 0x8000_0000
}

/// The gate a `gate_code` came from, when it is a plain letter-and-number gate.
pub fn gate_name(code: u32) -> Option<String> {
    let (letter, number) = (code / 1000, code % 1000);
    (1..=26).contains(&letter).then(|| format!("{}{number}", (b'A' + letter as u8 - 1) as char))
}

/// Baggage carousel as a number: "1".."9" as is, "INT" (the international hall) is 10, empty or
/// anything else is 0.
pub fn carousel_code(bags: &str) -> u8 {
    let b = bags.trim();
    match b.parse::<u8>() {
        Ok(n @ 1..=9) => n,
        _ if b.eq_ignore_ascii_case("INT") => 10,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Vector {
        input: String,
        field: String,
        sha256: String,
    }

    #[test]
    fn vectors() {
        let raw = include_str!("../tests/vectors.json");
        let vectors: Vec<Vector> = serde_json::from_str(raw).unwrap();
        assert!(vectors.len() >= 3);
        for v in vectors {
            let (field, sha) = field_from_sha256(v.input.as_bytes());
            assert_eq!(field, v.field, "field for {:?}", v.input);
            assert_eq!(sha, v.sha256, "sha256 for {:?}", v.input);
            assert_eq!(flight_key(&v.input), v.field);
        }
    }

    #[test]
    fn field_fits_in_248_bits() {
        let (f, _) = field_from_sha256(b"anything");
        assert!(BigUint::parse_bytes(f.as_bytes(), 10).unwrap().bits() <= 248);
    }

    #[test]
    fn plaintexts_parse_as_aleo_values() {
        use snarkvm_console::{network::TestnetV0, program::Value};
        use std::str::FromStr;
        let reg = FlightRegistration { flight_key: flight_key("MSY:A:DL1450:2026-12-15"), kind: 1, scheduled_time: 1_797_000_000, close_height: 10, deadline_height: 20 };
        let res = FlightResult { flight_key: reg.flight_key.clone(), status: 1, actual_time: 1_797_000_600, evidence_hash: evidence_hash(b"[]").0 };
        Value::<TestnetV0>::from_str(&reg.to_plaintext()).unwrap();
        Value::<TestnetV0>::from_str(&res.to_plaintext()).unwrap();
        let details = FlightDetails::new(&reg.flight_key, STAGE_FINAL, "B12", "INT");
        Value::<TestnetV0>::from_str(&details.to_plaintext()).unwrap();
        // Same member order and types as the contract's FlightDetails (and gen_tests.py's det()).
        assert_eq!(
            FlightDetails { flight_key: "2".into(), stage: 1, gate: 2005, carousel: 0 }.to_plaintext(),
            "{ version: 1u8, flight_key: 2field, stage: 1u8, gate: 2005u32, carousel: 0u8 }"
        );
    }

    #[test]
    fn gate_and_carousel_codes() {
        assert_eq!(gate_code("B12"), 2012);
        assert_eq!(gate_code(" a2 "), 1002);
        assert_eq!(gate_code("C14"), 3014);
        assert_eq!(gate_code(""), 0);
        assert_eq!(gate_name(2012).as_deref(), Some("B12"));
        assert_eq!(gate_name(0), None);
        let odd = gate_code("B12A");
        assert!(odd >= 0x8000_0000 && odd != gate_code("B12B") && odd == gate_code("b12a"));
        assert_eq!(gate_name(odd), None);
        assert_eq!(carousel_code("4"), 4);
        assert_eq!(carousel_code("INT"), 10);
        assert_eq!(carousel_code("int"), 10);
        assert_eq!(carousel_code(""), 0);
        assert_eq!(carousel_code("0"), 0);
        assert_eq!(carousel_code("12"), 0);
    }
}
