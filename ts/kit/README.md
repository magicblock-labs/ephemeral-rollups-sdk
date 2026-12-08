# @magicblock-labs/ephemeral-rollups-kit

Transaction helpers, delegation instructions, PDAs, token operations, and
access control for `@solana/kit` 4.x.

```bash
npm install @magicblock-labs/ephemeral-rollups-kit
```

```ts
import { Connection } from "@magicblock-labs/ephemeral-rollups-kit";

// rpcUrl is your cluster or Magic Router HTTP endpoint.
const connection = await Connection.create(rpcUrl);
```

- Use async `Connection.create`, not `new Connection`. It detects router support;
  pass a second URL if WebSocket access uses a different endpoint.
- `getLatestBlockhashForTransaction` uses writable accounts to request a routed
  blockhash when supported; otherwise it uses the cluster's standard RPC.
- `sendTransaction` defaults to `skipPreflight: true`; set it explicitly if you
  need preflight. Submission and confirmation are separate operations.

Use the [web3.js package](../web3js/README.md) for `PublicKey` and web3.js
transaction types; the two packages are not drop-in replacements.

## SPL token utilities

The package exports `delegateSpl`, `withdrawSpl`, and `transferSpl`, plus the
lower-level PDA and instruction builders. Inputs use Kit `Address` values and
outputs use Kit `Instruction` values. Await PDA derivations and async builders.

```ts
import {
  delegateSpl,
  withdrawSpl,
} from "@magicblock-labs/ephemeral-rollups-kit";

// owner and mint are Kit Address values; amounts are in raw token units.
const depositInstructions = await delegateSpl(owner, mint, 1_000n, {
  initVaultIfMissing: true,
  initAtasIfMissing: true,
});
const withdrawalInstructions = await withdrawSpl(owner, mint, 1_000n, {
  initAtasIfMissing: true,
});
```

Both helpers use the idempotent shuttle flow by default. Set `idempotent: false`
for the legacy direct flow. Pass `tokenProgram` to use another token program;
it is used consistently for associated token addresses, setup, and transfers.
The default remains `TOKEN_PROGRAM_ID`.

For explicit control, use `deriveEphemeralAta`, `deriveVault`, `deriveVaultAta`,
`initEphemeralAtaIx`, `initVaultIx`, `initVaultAtaIx`, `depositSplTokensIx`,
`delegateEphemeralAtaIx`, `withdrawSplIx`, and `undelegateIx`.
`depositSplTokensIx` and `delegateEphemeralAtaIx` are aliases of the existing
`transferToVaultIx` and `delegateIx` helpers. Account encoding and decoding are
available through `getEphemeralAtaCodec` and `getGlobalVaultCodec`.

[Integration guides](https://docs.magicblock.gg/)

## Magic Account program migration

- **Old program:** Validator v1 and SDK 0.18.x use the legacy Magic program
  (`Magic11111111111111111111111111111111111111`).
- **New program:** Validator v2 and SDK 0.20.x use the dedicated Magic Account
  program (`EphSystem1111111111111111111111111111111111`).
- **During migration:** First deploy the Anchor program built with SDK 0.20.1 and
  the temporary `#[ephemeral_accounts]` bridge. It accepts either program ID, so
  existing clients can keep using the old ID while you update clients gradually.
- **After migration:** Once all clients use the new ID, switch to
  `#[magic_accounts]`. The bridge is temporary and will be removed in a future
  SDK release.
