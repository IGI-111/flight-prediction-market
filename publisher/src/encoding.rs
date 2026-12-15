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
    }
}
