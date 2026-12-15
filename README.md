# Runway

Runway is a flight arrival market prototype for Louis Armstrong New Orleans International Airport (MSY). Its paper markets cover Delta, United, and American. Pick an on-time outcome or trade the over or under on minutes early or late.

## Run locally

Requires Node.js 22 or newer. From the repository root, run:

```sh
node runway-server.mjs
```

Open [Runway](http://127.0.0.1:4173/) in your browser. No dependencies or API key are required. Set `PORT` to use a different local port.

Use **ADS-B live** to see real aircraft within 125 nautical miles of MSY. Runway infers likely arrivals from position, heading, altitude, and descent. The server caches [adsb.lol](https://adsb.lol/) snapshots for three minutes. The basemap uses Natural Earth and U.S. Census boundaries via [World Atlas](https://github.com/topojson/world-atlas) and [U.S. Atlas](https://github.com/topojson/us-atlas).

Paper markets use simulated schedules, prices, and gate arrivals. Each winning contract pays $1 in paper funds. The browser stores your paper balance and positions locally.
