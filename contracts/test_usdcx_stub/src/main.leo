// Local stand-in for testnet USDCx (`test_usdcx_stablecoin.aleo`), for `leo test` and the
// devnode scripts only. The real program can only be initialised by its issuer, so a local
// chain cannot mint it.
//
// It has the real program's records, MerkleProof struct and balances mapping, and the same
// signature for every function flight_markets_usdcx.aleo calls, so that program compiles to
// the same calls against either. It skips the freeze list and roles, and anyone can mint.
// Never deploy it to a public network (the name is taken there anyway).

export struct MerkleProof {
    siblings: [field; 16],
    leaf_index: u32,
}

program test_usdcx_stablecoin.aleo {
    mapping balances: address => u128;

    record Token {
        owner: address,
        amount: u128,
    }

    record ComplianceRecord {
        owner: address,
        amount: u128,
        sender: address,
        recipient: address,
    }

    // Test helpers: free money.
    fn mint_public(public recipient: address, public amount: u128) -> Final {
        return final {
            balances.set(recipient, balances.get_or_use(recipient, 0u128) + amount);
        };
    }

    fn mint_private(recipient: address, public amount: u128) -> Token {
        return Token { owner: recipient, amount: amount };
    }

    fn transfer_public(public to: address, public amount: u128) -> Final {
        let from: address = std::ctx::caller();
        return final {
            balances.set(from, balances.get(from) - amount);
            balances.set(to, balances.get_or_use(to, 0u128) + amount);
        };
    }

    fn transfer_public_as_signer(public to: address, public amount: u128) -> Final {
        let from: address = std::ctx::signer();
        return final {
            balances.set(from, balances.get(from) - amount);
            balances.set(to, balances.get_or_use(to, 0u128) + amount);
        };
    }

    fn transfer_public_to_private(recipient: address, public amount: u128) -> (ComplianceRecord, Token, Final) {
        let from: address = std::ctx::caller();
        let compliance: ComplianceRecord = ComplianceRecord { owner: from, amount: amount, sender: from, recipient: recipient };
        return (compliance, Token { owner: recipient, amount: amount }, final {
            balances.set(from, balances.get(from) - amount);
        });
    }

    fn transfer_private_to_public(public to: address, public amount: u128, token: Token, proof: [MerkleProof; 2]) -> (ComplianceRecord, Token, Final) {
        let compliance: ComplianceRecord = ComplianceRecord { owner: token.owner, amount: amount, sender: token.owner, recipient: to };
        let change: Token = Token { owner: token.owner, amount: token.amount - amount };
        return (compliance, change, final {
            balances.set(to, balances.get_or_use(to, 0u128) + amount);
        });
    }

    @noupgrade
    constructor() {}
}
