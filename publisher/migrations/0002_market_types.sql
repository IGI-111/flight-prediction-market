-- Market types: baggage carousel and gate-change markets next to the delay markets.
ALTER TABLE flights ADD COLUMN bags TEXT NOT NULL DEFAULT '';

-- Signed gate and carousel per flight: stage 1 when it is registered (the baseline for
-- gate-change markets), stage 2 with its final status. One row per stage, ever; retries
-- resubmit the same signed value.
CREATE TABLE details (
    flight_key       TEXT NOT NULL REFERENCES flights (flight_key),
    stage            INTEGER NOT NULL,          -- 1 baseline, 2 final
    gate             INTEGER NOT NULL,          -- encoding::gate_code
    carousel         INTEGER NOT NULL,          -- encoding::carousel_code
    value            TEXT NOT NULL,             -- signed Leo plaintext
    signature        TEXT NOT NULL,
    tx_id            TEXT,
    tx_status        TEXT NOT NULL,             -- pending | submitted | confirmed | failed
    tx_error         TEXT,
    signed_at        INTEGER NOT NULL,
    PRIMARY KEY (flight_key, stage)
);

-- What each mirrored market asks: kind 1 late by `param` minutes, 2 bags on carousel `param`,
-- 3 gate change before departure.
ALTER TABLE markets ADD COLUMN kind INTEGER NOT NULL DEFAULT 1;
ALTER TABLE markets ADD COLUMN param INTEGER NOT NULL DEFAULT 0;
UPDATE markets SET param = threshold_minutes WHERE kind = 1;
