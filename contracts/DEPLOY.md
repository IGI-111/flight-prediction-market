# Deploying `flight_markets.aleo` to Aleo testnet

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
   The program is upgradable by the account that deployed it: the constructor stores that address in `config[3]` and rejects an upgrade from anyone else. An upgrade can change function bodies and add functions, mappings and records; it cannot change existing ones' signatures or layouts.
   ```sh
   PRIVATE_KEY=<deployer key> leo upgrade --broadcast --network testnet \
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

Leo prints every variable it loads from a `.env` in the directory tree, values included. Keep keys out of `.env` files above the directory you run `leo` in, or don't keep its output.

Rotate the verifier with `set_verifier <new address>` from the admin account.

## Regenerating the signed test fixtures

`leo test` can't sign, so `tests/gen_tests.py` signs fixtures with throwaway keys through `leo account sign` and writes both test programs: `python3 tests/gen_tests.py`.
