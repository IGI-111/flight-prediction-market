# Deploying `flight_markets.aleo` and `flight_markets_usdcx.aleo` to Aleo testnet

Run everything inside the nix shell (`direnv allow` or `nix-shell` from the repo root), which provides Leo 4.5.

1. **Accounts.** Use `leo account new` twice: once for the **verifier** (signs flight data; its key goes in the publisher's `VERIFIER_PRIVATE_KEY`) and once for the **deployer/admin**. Fund the deployer, and the publisher's fee payer, from <https://faucet.aleo.org>. Deploying costs about 47 credits (measured on a devnode); a trade costs around 0.01.

2. **Build and test.**
   ```sh
   cd contracts/flight_markets
   leo build && leo test
   ```

3. **Deploy.** Program names are global. If `flight_markets.aleo` is taken, deploy under another name with `--rename`, and set `PROGRAM_ID` to match in the publisher.
   ```sh
   PRIVATE_KEY=<deployer key> leo deploy --broadcast --network testnet \
     --endpoint https://api.explorer.provable.com/v1 [--rename flight_markets_<suffix>.aleo]
   ```
   The program is upgradable by the account in `config[3]`: the constructor stores the deployer there and rejects an upgrade deployed by anyone else. `set_owner <address>`, called by that account, moves the right. An upgrade can change function bodies and add functions, mappings and records; it cannot change existing ones' signatures or layouts. It costs about as much as the deployment.
   ```sh
   PRIVATE_KEY=<owner key> leo upgrade --broadcast --network testnet \
     --endpoint https://api.explorer.provable.com/v1
   ```

4. **Initialise.** The caller becomes admin. Do this right after deploying, because `init` accepts the first caller. The second argument is stored as fee recipient but unused: the 2% trading fee stays in each pool.
   ```sh
   PRIVATE_KEY=<deployer key> leo execute init <verifier address> <fee recipient address> \
     --broadcast --network testnet --endpoint https://api.explorer.provable.com/v1
   ```
   Check it with `curl https://api.explorer.provable.com/v1/testnet/program/<program>/mapping/config/0u8`, which should return the verifier address.

5. **Signature round-trip** (the service signs, the contract verifies):
   ```sh
   cd publisher && cargo run -- roundtrip
   ```

6. Record the program id, the verifier address and the deploy tx id here.

| Network | Program id | Verifier | Deploy tx |
|---|---|---|---|
| testnet | `flight_markets.aleo` | `aleo1tsj6ljshv8dg86zypvncjxxyxy48zf2jy9hf657huxxt6pt0jgrsf23da7` | `at1ytsmgjnwzvwz698t7cj89uzmmd5uxf53sumnru8gv726q5dlmsqsaa60nj` (2026-12-16) |

Upgrades on testnet, both 2026-12-16:

- Edition 1 (`at1q4puzrugfzcw58exylu3heah85l3z39rgklpuky2z20gqky56cqs8cm32c`) added `set_admin` and `set_owner`.
- Edition 2 (`at10tvh0wwje9vw8m95wev5qv4c3r85dxxunr6lnm9nxv2vdfxq85zq95xvyv`) fixed `settle_market` for flights that land early. The outcome rule computed `actual - scheduled` inside a ternary, and on-chain both branches run, so the subtraction underflowed.
- Edition 3 (`at10h50w7s4nlwkxrnllhme2xw6t8sg5aeh9dvmffq8qf4fdl8gj5zqz39alt`, 2026-12-17) added baggage carousel and gate-change markets: `FlightDetails`, `register_baseline`, `resolve_details`, `create_typed_market`, and kind-aware `settle_market` / `void_market` (see `docs/03-amm-markets.md`). It cost 55.09 credits.

Admin (`config[1]`), upgrade owner (`config[3]`) and verifier (`config[0]`, since `set_verifier` tx `at1l82suplanpuuwnjxghmeafd83epdnv92z9jclfz0rqk23948hcgswheq8n`) are all `aleo1enur6fej5tdz50gcl53nlrwvn9spa4n05gswzwqf94rk7w2xvsxq5aljsa`. The verifier in the table above is the one set at deployment.

Leo prints every variable it loads from a `.env` in the directory tree, values included. Keep keys out of `.env` files above the directory you run `leo` in, or don't keep its output.

Rotate the verifier with `set_verifier <new address>` from the admin account, and hand the admin role to another account with `set_admin <address>`.

## `flight_markets_usdcx.aleo`: the markets, paid in testnet USDCx

Since 2026-12-17 the markets live in `contracts/flight_markets_usdcx`, paid in testnet USDCx (`test_usdcx_stablecoin.aleo`). It reads flights, results and gate/carousel details from `flight_markets.aleo` and has no `init`: the constructor makes the deployer the upgrade owner (`config[3]`), and `set_owner` moves it. `docs/03-amm-markets.md` lists what differs from the credits markets.

| Network | Program id | Upgrade owner | Deploy tx |
|---|---|---|---|
| testnet | `flight_markets_usdcx.aleo` | `aleo1enur6fej5tdz50gcl53nlrwvn9spa4n05gswzwqf94rk7w2xvsxq5aljsa` (deployed with that key) | `at1jyyq9v82armey8dyks20pf9hf5p9nqzyngety6nu3qdghm2xrvfq67uy0m` (2026-12-17, 51.0 credits) |

`program.json` takes both dependencies from the network, so a build compiles against the deployed `flight_markets.aleo` and the real `test_usdcx_stablecoin.aleo`. Deploy and upgrade it like the feed program above, from a directory with no `.env` above it, with `PRIVATE_KEY` set to the owner's key.

The real `test_usdcx_stablecoin.aleo` can only be minted by its issuer, so local tests deploy `contracts/test_usdcx_stub` under that name instead: the same records, `MerkleProof` struct, `balances` mapping and signatures for every function the markets call, with an open `mint_public` / `mint_private` and no freeze list. `scripts/e2e-devnode.sh` builds the market program against it and the local `flight_markets`. Never deploy the stub to a public network.

The market maker needs public USDCx for liquidity: send testnet USDCx to its address with `test_usdcx_stablecoin.aleo::transfer_public`.

## Regenerating the signed test fixtures

`leo test` can't sign, so `tests/gen_tests.py` signs fixtures with throwaway keys through `leo account sign` and writes both test programs: `python3 tests/gen_tests.py`.
