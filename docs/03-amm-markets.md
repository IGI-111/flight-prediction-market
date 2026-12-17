# AMM markets in `flight_markets.aleo` and `flight_markets_usdcx.aleo`

**Since 2026-12-17 the markets are paid in testnet USDCx and live in their own program,
`flight_markets_usdcx.aleo`** (`contracts/flight_markets_usdcx`). It works exactly like the
credits markets described below, with these differences:

- **Feed:** it has no oracle of its own. `create_market`, `create_typed_market`, `settle_market`, `void_market` and the trading checks read `flights`, `results`, `baselines` and `details` from `flight_markets.aleo`, which the publisher keeps signing as before. So the verifier, its rotation and the `FlightDetails` stay there.
- **Money:** testnet USDCx (`test_usdcx_stablecoin.aleo`, 6 decimals). One winning share pays one base unit (0.000001 USDCx), so amounts read like microcredits. The first deposit into a pool is at least 1 USDCx. Transaction fees are still paid in Aleo credits.
- **Paying with a private record:** `buy` and `add_liquidity` take a `test_usdcx_stablecoin.aleo::Token` record, and as their last input a `[MerkleProof; 2]` showing the signer is not on the USDCx freeze list (`test_usdcx_freezelist.aleo`). Shield derives it (`program-freezelist-exclusion-proof`). While the list is empty, the proof is all zeros with `leaf_index: 1u32` in both halves. `buy_public` and `add_liquidity_public` pay from the public USDCx balance.
- **Payouts:** `claim_usdcx` (was `claim_credits`), `redeem`, `merge` and `collect` pay private `Token` records. `redeem_public` and `collect_public` pay the owner's public USDCx balance instead, which shows the owner. The market maker uses them.
- **Admin:** no `init`, verifier or admin. `config[3]` holds the upgrade owner (the deployer at edition 0), moved with `set_owner`.
- The credits markets in `flight_markets.aleo` keep working, but nothing opens new ones: the publisher mirrors and settles only `MARKET_PROGRAM_ID`, and the market maker settles and exits its old credits positions itself.

The rest of this document describes the credits version; read "credits" as "USDCx" for the new program.

This replaces the stub parimutuel markets of `01-contract-spec.md` (§4–§6.10: `faucet`, `place_bet`, `claim`, `balances`, `positions`). The oracle half is unchanged: `init`, `set_verifier`, `register_flight`, `resolve_flight`, `verify_only`, the signed structs of `00-overview.md` §4.5 and the outcome rule of §4.6.

## 1. What a market is

A market asks one yes-or-no question about a flight. It has two kinds of share, YES and NO. One share of the winning side pays one microcredit, so a price is a probability.

| Kind | Question | Flights | Parameter | YES when |
|---|---|---|---|---|
| 1, delay | late by `param` minutes? | both | 15, 30, 45, 60, 120 or 180 | completed at least `param` minutes after schedule, or cancelled or diverted |
| 2, carousel | bags on carousel `param`? | arrivals | 1–9, 10 for "INT" | the final details show that carousel |
| 3, gate change | gate change before departure? | departures | 0 | the final gate is set and differs from the baseline gate |

Delay markets come from `create_market` and keep their threshold in `Market.threshold_minutes`. Carousel and gate markets come from `create_typed_market`; their kind and parameter are in `market_types[market_id]`, and `threshold_minutes` is 0.

The verifier signs the gate and carousel twice as `FlightDetails`: once when the flight is registered (`register_baseline`, before `close_height`, stage 1) and once after the result (`resolve_details`, stage 2). Gates are encoded as letter × 1000 + number, so "B12" is 2012; 0 means none. The stage is part of the signed value, so a baseline cannot be replayed as the final details. A gate market can only be created once the baseline is on-chain and shows a gate.

- **Money** is Aleo credits (`credits.aleo`). There is no play balance and no faucet.
- **Pairs:** every microcredit paid in mints one YES and one NO share. A pair is always worth one microcredit, so `collateral` in the `Market` struct equals what the program owes for that market.
- **Pool:** `yes_pool` and `no_pool` are the pool's reserves. The price of YES is `no_pool / (yes_pool + no_pool)`. Trades keep `yes_pool * no_pool` from falling (constant product).
- **Fee:** 2% of each trade stays in the pool for liquidity providers. `config[2]` (fee recipient) is unused.
- **Trading window:** open until a result for the flight is stored. `close_height` only limits market creation and is the earliest height for `resolve_flight`. There is no betting cutoff.

## 2. Privacy

The model is Shield Swap's: amounts, market and side are public, the owner is not.

- A swap's result depends on the pool at execution, so it cannot be a record in the same transaction. `buy` and `sell` store a `SwapOutput` under a public `nonce`; `claim_shares` or `claim_credits` turns it into a private record in a second transaction.
- Only the trader can claim. The output is bound to `blinded = Poseidon8([program, domain, signer, blinding_factor])`, the formula of Shield's `program-scoped-blinded-address`. Shield derives and later recovers the factor itself; `used_blinded_addresses` is the mapping it probes. The formula is checked against `@provablehq/aleo-wallet-algorithms` in the `blinded_address_matches_shield` test.
- Positions are private records: `Share { owner, market_id, side, amount }` and `PositionNFT { owner, position_id, market_id }`. A liquidity position's amounts are public in `positions[position_id]`; the NFT hides who owns it.
- `buy_public` and `add_liquidity_public` pay from the signer's public balance, which shows the payer. The outputs are still private records.

## 3. Functions

| Function | Who | Effect |
|---|---|---|
| `create_market(flight_key, threshold)` | anyone, before `close_height` | one delay market per flight and threshold, empty pool |
| `create_typed_market(flight_key, kind, param)` | anyone, before `close_height` | one carousel (kind 2, arrivals) or gate-change (kind 3, departures with a baseline) market per flight and parameter |
| `register_baseline(details, sig, signer)` / `resolve_details(details, sig, signer)` | the verifier | stores the signed gate and carousel at registration / after the result |
| `add_liquidity(credits, seed, market, amount, init_yes_bps)` / `add_liquidity_public` | anyone, while trading | mints pairs into the pool at the current price; returns a `PositionNFT`. The first deposit (at least 1 credit) opens the pool at `init_yes_bps` |
| `remove_liquidity(nft, lp_amount)` | NFT owner, any time | moves the position's share of both reserves to `owed_yes` / `owed_no` |
| `collect(nft, yes_out, no_out, credits_out)` | NFT owner | pays `credits_out` pairs as credits and the rest as `Share` records |
| `buy(credits, factor, nonce, market, side, amount_in, min_out)` / `buy_public` | anyone, while trading | swap credits for shares; output waits under `nonce` |
| `sell(share, factor, nonce, amount_in, min_out)` | share owner, while trading | swap shares for credits; output waits under `nonce` |
| `claim_shares(factor, nonce, market, side, amount)` / `claim_credits(factor, nonce, amount)` | the trader | second step of a swap |
| `settle_market(market)` | anyone, once a result (and for kinds 2 and 3 the final details) is stored | state becomes `SETTLED_YES` or `SETTLED_NO` |
| `void_market(market)` | anyone, after `deadline_height` with no result (kinds 2 and 3: no final details) | state becomes `VOID` |
| `redeem(share, payout)` | share owner, after settlement | winning share pays 1, losing 0, void 0.5 per share |
| `merge(yes, no, amount)` | owner of both | turns pairs back into credits at any time |
| `join_shares(a, b)` | owner | combines two records of the same market and side |
| `set_admin(address)` | admin (`config[1]`) | hands over the admin role, which rotates the verifier |
| `set_owner(address)` | owner (`config[3]`) | hands over the right to upgrade the program |

Amounts that depend on chain state (`claim_*`, `redeem`, `collect`) are passed in by the caller and checked exactly in the finalize step.

## 4. Pricing

With reserves `r_out` (side bought) and `r_other`, all integer maths, `fee = amount * 200 / 10000`:

```
buy:   net = amount_in - fee
       shares_out = r_out + net - ceil(r_out * r_other / (r_other + net))
       reserves:    r_out + amount_in - shares_out,  r_other + amount_in

sell:  gross = floor((r_in + s + r_other - ceil(sqrt((r_in + s + r_other)^2 - 4 * s * r_other))) / 2)
       credits_out = gross - gross * 200 / 10000
       reserves:    r_in + s - credits_out,  r_other - credits_out
```

`runway-chain-math.mjs` mirrors both, and its tests share vectors with the Leo tests.

## 5. Differences from `01-contract-spec.md`

- No `faucet`, `place_bet`, `claim`, `balances`, or public `positions` by address. `/api/account/:address` in the publisher therefore returns nothing useful.
- `Market` keeps `flight_key`, `threshold_minutes`, `yes_pool`, `no_pool`, `state`, `creator` (the publisher's mirror reads them by name) and adds `lp_supply` and `collateral`. `yes_pool` and `no_pool` are now pool reserves, not stakes.
- A one-sided market is no longer voided. `VOID` only follows a missed deadline, and then pays 0.5 per share instead of a refund.
- Bets are not cut off at `close_height`.
- The program is upgradable by the account in `config[3]` (the deployer until `set_owner` moves it), not `@noupgrade`.

## 6. Tooling

| Piece | Where | Run |
|---|---|---|
| Contract tests (78, credits version) | `contracts/flight_markets/tests/`, generated by `gen_tests.py` | `leo test` |
| Full flow on a devnode with the publisher, USDCx markets | `scripts/e2e-devnode.sh`, with `contracts/test_usdcx_stub` deployed as `test_usdcx_stablecoin.aleo` | ends with the market program's USDCx balance back at 0 |
| Market maker | `maker/market-maker.mjs` | registers upcoming flights, opens the 30-minute market, seeds it, exits after settlement |
| UI | `runway-chain.js`, `chain.js` | the **On-chain** mode of the Runway page |
| Dev wallet | `scripts/dev-wallet.mjs` | signs for the page on a local devnode: `?wallet=dev` |

## 7. Known limits

- Trading stays open after the outcome is knowable (the feed lags the runway by minutes), so informed traders take value from liquidity providers until the result is on-chain.
- A swap that was never claimed can only be found again through its nonce. The page keeps pending nonces in browser storage.
- `collect`, `sell` and `merge` always return their records, so records with amount 0 appear. The page hides them.
- The Shield paths (wallet-picked private records, wallet-derived blinding factor) are written against the adapter documentation and have not been run against a Shield wallet. The public-payment paths have been run end to end.
