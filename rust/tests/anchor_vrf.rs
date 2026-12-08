//! Compile-time and runtime coverage for the `#[vrf]` and `#[vrf_callback]` macros with Anchor.
#![allow(unexpected_cfgs)]

use std::collections::BTreeSet;

use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::SysvarId;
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
    let _: &UncheckedAccount<'_> = &ctx.program_identity;
    let _: &UncheckedAccount<'_> = &ctx.slot_hashes;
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

fn assert_anchor_error(res: Result<()>, expected: ErrorCode) {
    match res.expect_err("expected Anchor constraint error") {
        anchor_lang::error::Error::AnchorError(err) => {
            assert_eq!(err.error_code_number, expected as u32);
        }
        other => panic!("expected AnchorError({expected:?}), got {other:?}"),
    }
}

fn try_request(slot_hashes_key: &Pubkey) -> Result<()> {
    let payer_key = Pubkey::new_from_array([1u8; 32]);
    let (program_identity_key, _) = Pubkey::find_program_address(&[b"identity"], &ID);
    let sys_key = anchor_lang::solana_program::system_program::ID;
    let (mut l1, mut l2, mut l3, mut l4, mut l5, mut l6) = (0, 0, 0, 0, 0, 0);
    let (mut d1, mut d2, mut d3, mut d4, mut d5, mut d6) = ([], [], [], [], [], []);
    let accounts = [
        AccountInfo::new(&payer_key, true, true, &mut l1, &mut d1, &sys_key, false),
        AccountInfo::new(
            &DEFAULT_QUEUE,
            false,
            true,
            &mut l2,
            &mut d2,
            &VRF_PROGRAM_ID,
            false,
        ),
        AccountInfo::new(
            &program_identity_key,
            false,
            false,
            &mut l3,
            &mut d3,
            &sys_key,
            false,
        ),
        AccountInfo::new(
            &VRF_PROGRAM_ID,
            false,
            false,
            &mut l4,
            &mut d4,
            &sys_key,
            true,
        ),
        AccountInfo::new(
            slot_hashes_key,
            false,
            false,
            &mut l5,
            &mut d5,
            &sys_key,
            false,
        ),
        AccountInfo::new(&sys_key, false, false, &mut l6, &mut d6, &sys_key, true),
    ];
    let mut slice: &[AccountInfo] = &accounts;
    let mut bumps = RequestRandomnessBumps::default();
    let mut reallocs = BTreeSet::new();
    RequestRandomness::try_accounts(&ID, &mut slice, &[], &mut bumps, &mut reallocs)?;
    Ok(())
}

fn try_consume(identity_key: &Pubkey, is_signer: bool) -> Result<()> {
    let player_key = Pubkey::new_from_array([2u8; 32]);
    let owner = anchor_lang::solana_program::system_program::ID;
    let (mut l1, mut l2) = (0, 0);
    let (mut d1, mut d2) = ([], []);
    let accounts = [
        AccountInfo::new(
            identity_key,
            is_signer,
            false,
            &mut l1,
            &mut d1,
            &owner,
            false,
        ),
        AccountInfo::new(&player_key, false, false, &mut l2, &mut d2, &owner, false),
    ];
    let mut slice: &[AccountInfo] = &accounts;
    let mut bumps = ConsumeRandomnessBumps::default();
    let mut reallocs = BTreeSet::new();
    ConsumeRandomness::try_accounts(&ID, &mut slice, &[], &mut bumps, &mut reallocs)?;
    Ok(())
}

#[test]
fn vrf_request_compiles() {
    let _ = verify_request as fn(&RequestRandomness<'_>);
}

#[test]
fn vrf_request_enforces_slot_hashes_address() {
    assert!(try_request(&SlotHashes::id()).is_ok());

    let wrong = Pubkey::new_from_array([8u8; 32]);
    assert_anchor_error(try_request(&wrong), ErrorCode::ConstraintAddress);
}

#[test]
fn vrf_callback_identity_is_a_compile_time_constant() {
    // Usable in a const context: the identity is derived by the compiler, not on-chain.
    const IDENTITY: Pubkey = ConsumeRandomness::__VRF_PROGRAM_IDENTITY;

    let (expected, _) = Pubkey::find_program_address(&[b"identity", ID.as_ref()], &VRF_PROGRAM_ID);
    assert_eq!(IDENTITY, expected);
    assert_eq!(IDENTITY.to_bytes(), scoped_vrf_identity_const(&ID).0);
}

#[test]
fn vrf_callback_enforces_scoped_signer() {
    assert!(try_consume(&ConsumeRandomness::__VRF_PROGRAM_IDENTITY, true).is_ok());

    let wrong = Pubkey::new_from_array([9u8; 32]);
    assert_anchor_error(try_consume(&wrong, true), ErrorCode::ConstraintAddress);

    assert_anchor_error(
        try_consume(&VRF_PROGRAM_IDENTITY, true),
        ErrorCode::ConstraintAddress,
    );

    assert_anchor_error(
        try_consume(&ConsumeRandomness::__VRF_PROGRAM_IDENTITY, false),
        ErrorCode::AccountNotSigner,
    );
}
