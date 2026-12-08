# @magicblock-labs/ephemeral-rollups-sdk

Transaction helpers, delegation instructions, PDAs, token operations, and
access control for `@solana/web3.js` 1.x.

```bash
npm install @magicblock-labs/ephemeral-rollups-sdk
```

```ts
import { ConnectionMagicRouter } from "@magicblock-labs/ephemeral-rollups-sdk";

// routerUrl must support Magic Router RPC extensions.
const connection = new ConnectionMagicRouter(routerUrl, "confirmed");
```

- Set the fee payer and instructions before requesting a routed blockhash:
  routing uses the transaction's writable accounts, including the fee payer.
- `prepareTransaction` changes the recent blockhash; call it before signing.
  Legacy `sendTransaction` also fetches a routed blockhash before signing with
  the supplied signers.
- `VersionedTransaction` uses web3.js's standard send path; it does not receive
  the legacy path's automatic routed-blockhash preparation.

Use the [Kit package](../kit/README.md) for `@solana/kit` types and connections.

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
