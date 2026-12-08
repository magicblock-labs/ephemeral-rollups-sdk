# Ephemeral Rollups SDK (Rust)

CPIs, intent builders, and Anchor macros for delegation, commits, undelegation,
and Magic accounts.

```toml
[dependencies]
ephemeral-rollups-sdk = { version = "0.20.1", features = ["anchor"] }
```

## SDK versioning for Validator v1 and v2

The Rust and TypeScript SDKs share a version number. The `0.17.x` line targets
MagicBlock Validator v1. The `0.18.x` and `0.19.x` slots are reserved for
future v1-compatible releases if breaking SDK changes are needed.

The `0.20.x` line is separate and targets Validator v2. Version `1.0.0` is
reserved for the planned major SDK redesign.

## Magic Account program migration

- **Old program:** Validator v1 and SDK 0.18.x use the legacy Magic program
  (`Magic11111111111111111111111111111111111111`).
- **New program:** Validator v2 and SDK 0.20.x use the dedicated Magic Account
  program (`EphSystem1111111111111111111111111111111111`).
- **During migration:** First deploy the Anchor program built with SDK 0.20.1 and
  the temporary `#[ephemeral_accounts]` bridge. It accepts either program ID
  (through Anchor's `Interface` type), so existing clients can keep using the old
  ID while you update clients gradually.
- **After migration:** Once all clients use the new ID, switch to
  `#[magic_accounts]`. The bridge is temporary and will be removed in a future
  SDK release.

## Features

| Integration | Feature |
|-------------|---------|
| Anchor 1.2.2+ | `anchor` |
| Modular Solana crates | `modular-sdk` |
| Permissions, tokens, randomness, scheduled tasks | `access-control`, `spl`, `vrf`, `crank`, respectively |

The SDK targets Solana 3.0. Anchor integration requires Anchor 1.2.2 or later.
`spl` also enables `encryption` and `instruction`.

## Anchor macros

Import macros from `ephemeral_rollups_sdk::anchor`:

- [`#[ephemeral]`](../ephemeral/README.md): add the undelegation handler to a program module.
- [`#[delegate]`](../delegate/README.md): generate delegation accounts and helpers.
- [`#[commit]`](../commit-attribute/README.md): add Magic Program accounts to an accounts struct.
- [`#[action]`](../action-attribute/README.md): add callback escrow accounts.
- [`#[magic_accounts]`](../ephemeral-accounts-attribute/README.md): create, resize, and close Magic accounts.

Delegation requires untyped accounts: Anchor must not serialize a delegated
account after its ownership changes. See the delegation guide before updating
and delegating an account in the same instruction.

[Integration guides](https://docs.magicblock.gg/) ·
[API reference](https://docs.rs/ephemeral-rollups-sdk)
