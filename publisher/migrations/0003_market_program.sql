-- The market mirror follows MARKET_PROGRAM_ID, which can differ from the program that holds
-- the flight feed (PROGRAM_ID). Market ids restart in every program, so the mirror remembers
-- which program its rows came from and is emptied when that changes (db::follow_markets).
CREATE TABLE mirror_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
