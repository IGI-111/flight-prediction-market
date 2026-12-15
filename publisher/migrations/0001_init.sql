-- Every flight seen in the MSY feed, plus its on-chain registration state.
CREATE TABLE flights (
    flight_key       TEXT PRIMARY KEY,          -- decimal field string
    canonical_id     TEXT NOT NULL UNIQUE,      -- MSY:{A|D}:{airline}{number}:{date}
    kind             INTEGER NOT NULL,          -- 1 arrival, 2 departure
    airline          TEXT NOT NULL,
    flight_number    TEXT NOT NULL,
    city             TEXT NOT NULL,
    gate             TEXT NOT NULL,
    international    INTEGER NOT NULL,
    date             TEXT NOT NULL,
    scheduled_time   INTEGER NOT NULL,          -- unix s
    actual_time      INTEGER,                   -- estimate until final
    remarks          TEXT NOT NULL,
    feed_state       TEXT NOT NULL,             -- pending | completed | cancelled | diverted
    first_seen_at    INTEGER NOT NULL,
    last_seen_at     INTEGER NOT NULL,
    -- registration (NULL until someone asks for a market on this flight)
    close_height     INTEGER,
    deadline_height  INTEGER,
    reg_value        TEXT,                      -- signed Leo plaintext
    reg_signature    TEXT,
    reg_tx_id        TEXT,
    reg_status       TEXT,                      -- pending | submitted | confirmed | failed
    reg_error        TEXT,
    resolve_state    TEXT                       -- NULL | waiting | done | gave_up
);
CREATE INDEX flights_scheduled ON flights (scheduled_time);
CREATE INDEX flights_reg ON flights (reg_status, resolve_state);

-- Hard rule: one signed result per flight, ever. Retries resubmit this exact row.
CREATE TABLE results (
    flight_key       TEXT PRIMARY KEY REFERENCES flights (flight_key),
    status           INTEGER NOT NULL,
    actual_time      INTEGER NOT NULL,
    evidence_hash    TEXT NOT NULL,             -- decimal field string
    evidence_sha256  TEXT NOT NULL REFERENCES snapshots (sha256),
    value            TEXT NOT NULL,             -- signed Leo plaintext
    signature        TEXT NOT NULL,
    tx_id            TEXT,
    tx_status        TEXT NOT NULL,             -- pending | submitted | confirmed | failed
    tx_error         TEXT,
    signed_at        INTEGER NOT NULL
);

-- Raw feed bodies used as evidence for results.
CREATE TABLE snapshots (
    sha256           TEXT PRIMARY KEY,
    fetched_at       INTEGER NOT NULL,
    body             BLOB NOT NULL
);

-- Mirror of the on-chain `markets` mapping.
CREATE TABLE markets (
    market_id        INTEGER PRIMARY KEY,
    flight_key       TEXT NOT NULL,
    threshold_minutes INTEGER NOT NULL,
    yes_pool         INTEGER NOT NULL,
    no_pool          INTEGER NOT NULL,
    state            INTEGER NOT NULL,          -- 0 open, 1 yes, 2 no, 3 void
    creator          TEXT NOT NULL,
    settle_tx_id     TEXT,
    updated_at       INTEGER NOT NULL
);
CREATE INDEX markets_flight ON markets (flight_key);
