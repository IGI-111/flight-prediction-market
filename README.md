# Runway

Runway is a paper flight market for Louis Armstrong New Orleans International Airport (MSY). It covers Delta, United, and American arrivals. Choose an on-time outcome or trade the over or under on minutes early or late.

## Run locally

Install Node.js 22 or newer and run `node runway-server.mjs`. Open [Runway](http://127.0.0.1:4173/). Set `PORT` to use another port.

The **ADS-B live** radar uses [adsb.lol](https://adsb.lol/) positions within 125 nautical miles of MSY. Aircraft heading, altitude, and descent inform likely-arrival labels. The basemap uses Natural Earth and U.S. Census boundaries via [World Atlas](https://github.com/topojson/world-atlas) and [U.S. Atlas](https://github.com/topojson/us-atlas).

## Enable live markets

Set `FLIGHTAWARE_API_KEY` in the server environment and restart. The key stays on the server. **Live flights** uses [FlightAware AeroAPI](https://www.flightaware.com/commercial/aeroapi/) runway schedules, ETAs, and reported touchdown times. The server polls every 60 seconds by default while the key is configured. Set `RUNWAY_MARKET_POLL_SECONDS` to a value of at least 30 to change the interval. AeroAPI requests may incur provider charges.

Runway prices contracts from the current runway ETA relative to the scheduled touchdown time. A flight's scheduled touchdown is fixed when the market first appears. Trading closes three minutes before the earliest observed ETA and pauses when the feed is unavailable. Touchdown settles against the fixed schedule in milliseconds. On time includes arrivals within five minutes early or late. Under includes the line itself. Cancelled or diverted flights refund paper positions.

The server stores flight outcomes in `.runway-market-state.json` for 30 days. Set `RUNWAY_MARKET_STATE` to use another writable path. Browser storage holds paper trades and the theme preference. **Demo flights** remains available without a FlightAware key.

## Verification

Run `node --test runway-markets.test.mjs` to verify quote changes, settlement boundaries, feed outages, refunds, and persistence using provider-shaped fixtures.
