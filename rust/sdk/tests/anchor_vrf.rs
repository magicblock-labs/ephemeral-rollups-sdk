//! Compile-time and runtime coverage for `#[vrf]` and `#[vrf_callback]` with Anchor.
#![cfg(all(
    feature = "vrf",
    any(feature = "anchor-modern", feature = "anchor-compat")
))]
#![allow(unexpected_cfgs)]

#[cfg(feature = "anchor-compat")]
extern crate anchor_lang_compat as anchor_lang;
#[cfg(feature = "anchor-modern")]
extern crate anchor_lang_current as anchor_lang;

use std::collections::BTreeSet;

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{vrf, vrf_callback};
use ephemeral_rollups_sdk::vrf::consts::{
    scoped_vrf_identity_const, DEFAULT_QUEUE, VRF_PROGRAM_ID, VRF_PROGRAM_IDENTITY,
};
use ephemeral_rollups_sdk::vrf::instructions::{
    create_request_randomness_ix_const, RequestRandomnessParams,
};

declare_id!("11111111111111111111111111111111");

#[vrf]
#[derive(Accounts)]
pub struct RequestRandomness<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: The oracle queue
    #[account(mut, address = DEFAULT_QUEUE)]
    pub oracle_queue: UncheckedAccount<'info>,
}

#[vrf_callback]
#[derive(Accounts)]
pub struct ConsumeRandomness<'info> {
    /// CHECK: Any account
    pub player: UncheckedAccount<'info>,
}

fn verify_request(ctx: &RequestRandomness<'_>) {
    let ix = create_request_randomness_ix_const(
        RequestRandomnessParams {
            payer: ctx.payer.key(),
            oracle_queue: ctx.oracle_queue.key(),
            callback_program_id: ID,
            ..Default::default()
        },
        ctx.program_identity.key(),
    );
    let _ = ctx.invoke_signed_vrf(&ctx.payer.to_account_info(), &ix);
}

#[cfg(feature = "anchor-modern")]
fn account_info<'a>(
    key: &'a Pubkey,
    is_signer: bool,
    lamports: &'a mut u64,
    data: &'a mut [u8],
    owner: &'a Pubkey,
) -> AccountInfo<'a> {
    AccountInfo::new(key, is_signer, false, lamports, data, owner, false)
}

#[cfg(feature = "anchor-compat")]
fn account_info<'a>(
    key: &'a Pubkey,
    is_signer: bool,
    lamports: &'a mut u64,
    data: &'a mut [u8],
    owner: &'a Pubkey,
) -> AccountInfo<'a> {
    AccountInfo::new(key, is_signer, false, lamports, data, owner, false, 0)
}

fn try_consume(identity_key: &Pubkey, is_signer: bool) -> Result<()> {
    let player_key = Pubkey::new_from_array([2u8; 32]);
    let owner = anchor_lang::solana_program::system_program::ID;
    let (mut l1, mut l2) = (0u64, 0u64);
    let (mut d1, mut d2) = ([], []);
    let accounts = [
        account_info(identity_key, is_signer, &mut l1, &mut d1, &owner),
        account_info(&player_key, false, &mut l2, &mut d2, &owner),
    ];
    let mut slice: &[AccountInfo] = &accounts;
    let mut bumps = ConsumeRandomnessBumps::default();
    let mut reallocs = BTreeSet::new();
    ConsumeRandomness::try_accounts(&ID, &mut slice, &[], &mut bumps, &mut reallocs)?;
    Ok(())
}

fn assert_anchor_error(res: Result<()>, expected: ErrorCode) {
    match res.expect_err("expected Anchor constraint error") {
        anchor_lang::error::Error::AnchorError(err) => {
            assert_eq!(err.error_code_number, expected as u32);
        }
        other => panic!("expected AnchorError({expected:?}), got {other:?}"),
    }
}

#[test]
fn vrf_request_compiles() {
    let _ = verify_request as fn(&RequestRandomness<'_>);
}

#[test]
fn vrf_callback_identity_is_a_compile_time_constant() {
    // Usable in a const context: the identity is derived by the compiler, not on-chain.
    const IDENTITY: Pubkey = ConsumeRandomness::__VRF_PROGRAM_IDENTITY;

    let (expected, _) = Pubkey::find_program_address(
        &[b"identity", ID.as_ref()],
        &Pubkey::new_from_array(VRF_PROGRAM_ID.to_bytes()),
    );
    assert_eq!(IDENTITY, expected);
    assert_eq!(IDENTITY.to_bytes(), scoped_vrf_identity_const(&ID).0);
}

#[test]
fn vrf_callback_enforces_scoped_signer() {
    assert!(try_consume(&ConsumeRandomness::__VRF_PROGRAM_IDENTITY, true).is_ok());

    let wrong = Pubkey::new_from_array([9u8; 32]);
    assert_anchor_error(try_consume(&wrong, true), ErrorCode::ConstraintAddress);

    let legacy_global = Pubkey::new_from_array(VRF_PROGRAM_IDENTITY.to_bytes());
    assert_anchor_error(
        try_consume(&legacy_global, true),
        ErrorCode::ConstraintAddress,
    );

    assert_anchor_error(
        try_consume(&ConsumeRandomness::__VRF_PROGRAM_IDENTITY, false),
        ErrorCode::AccountNotSigner,
    );
}
