//! Compile-time coverage for the `#[vrf]` and `#[vrf_callback]` macros with Anchor.
#![allow(unexpected_cfgs)]

use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{vrf, vrf_callback};
use ephemeral_rollups_sdk::vrf::consts::{scoped_vrf_identity_const, DEFAULT_QUEUE};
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
        &ephemeral_rollups_sdk::vrf::consts::VRF_PROGRAM_ID,
    );
    assert_eq!(IDENTITY, expected);
    assert_eq!(IDENTITY.to_bytes(), scoped_vrf_identity_const(&ID).0);
}
