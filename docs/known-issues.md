# Known issues

Open problems found while running on testnet, not yet fixed.

## The feed drops late flights before they land

The MSY feed sometimes stops listing a late flight while it still says "Now 11:42P", before it
ever shows "Arrived". The publisher only resolves flights from that feed, so it never gets a
result for them. Their markets stay open until the deadline (`DEADLINE_HOURS`, 24 h after the
scheduled time), then the flight is marked `gave_up` and the markets can only be voided.

Seen on 2026-12-17: AA 4452 and DL 2224 (around midnight) and DL 2542, among 13 flights waiting
for a result. The board now hides a registered flight once the feed has not listed it for 3
hours (`db::board`), but the market itself is still stuck.

A fix would look the result up elsewhere once the feed drops a flight, for example from ADS-B
(the aircraft on the ground at MSY) or a second flight-status source, with its own evidence.

## A delayed flight crossing midnight is stored twice

After midnight the feed listed the previous night's delayed AA 4452 ("Now 12:58A") under the
new date. The publisher keys flights by `MSY:A:AA4452:<date>`, so it stored a second flight,
`MSY:A:AA4452:2026-12-17`, with that day's scheduled time (late the next night) and the
previous night's arrival time, shown on the board as "1375m early". The maker then opened a
market (55) on that copy.

A fix would match a feed row to an existing flight by airline, number and a scheduled time
near the actual time, rather than by the feed's date alone, and not register flights whose
actual time is far from their scheduled time.

## Registrations recorded as failed for flights that are on chain

DL 2180 and AA 3906 (2026-12-16) are registered and settled on chain, but this publisher's
database has `reg_status = failed` for them, probably because another publisher instance
registered them first. Their resolution is then never tracked here. The board no longer shows
them, but the publisher should treat "already registered with the same values" as confirmed.
