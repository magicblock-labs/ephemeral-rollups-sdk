//! CPI helpers for Magic accounts.
//!
//! Magic accounts are zero-balance accounts that exist only in a Magic context.
//! Rent is paid by a sponsor account at 32 lamports/byte—109x cheaper than
//! Solana's base rent.
//!
//! # Signing Requirements
//!
//! - **Sponsor**: Must always be a signer (all operations).
//! - **Magic account**: Must be a signer only on `create` (prevents pubkey squatting).
//!   Not required to sign on `resize` or `close`.
//!
//! For PDA accounts, provide seeds via [`MagicAccount::with_signer_seeds`] so the
//! CPI can sign on their behalf using `invoke_signed`. Oncurve accounts must have
//! signed the original transaction.
//!
//! # Example
//!
//! ```ignore
//! use ephemeral_rollups_sdk::magic_accounts::MagicAccount;
//!
//! // Create: both sponsor and Magic account are PDAs - provide seeds for both
//! MagicAccount::new(&ctx.sponsor, &ctx.magic, &ctx.vault)
//!     .with_signer_seeds(&[&sponsor_seeds, &magic_seeds])
//!     .create(1000)?;
//!
//! // Resize/Close: only sponsor needs to sign - only sponsor seeds needed
//! MagicAccount::new(&ctx.sponsor, &ctx.magic, &ctx.vault)
//!     .with_signer_seeds(&[&sponsor_seeds])
//!     .resize(2000)?;
//!
//! // Create with oncurve sponsor (signed tx), Magic account is a PDA
//! MagicAccount::new(&ctx.sponsor, &ctx.magic, &ctx.vault)
//!     .with_signer_seeds(&[&magic_seeds])
//!     .create(1000)?;
//!
//! // Resize/Close with oncurve sponsor - no seeds needed
//! MagicAccount::new(&ctx.sponsor, &ctx.magic, &ctx.vault)
//!     .resize(2000)?;
//! ```
//!
//! Anchor account contexts using `#[magic_accounts]` include the dedicated
//! Magic Account program automatically. Other callers must include
//! [`crate::consts::MAGIC_ACCOUNT_PROGRAM_ID`] in the parent instruction.

use crate::consts::MAGIC_ACCOUNT_PROGRAM_ID;
use magicblock_magic_program_api::{
    instruction::{MagicAccountInstruction, MagicBlockInstruction},
    MAGIC_ACCOUNT_RENT_PER_BYTE,
};
use solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
};

/// Account overhead in bytes (static account size in accountsdb).
const ACCOUNT_OVERHEAD: u32 = 60;

// -----------------
// Utility Functions
// -----------------

/// Calculates rent for a Magic account.
///
/// Rent includes both the data length and the 60-byte account overhead.
///
/// # Example
///
/// ```
/// use ephemeral_rollups_sdk::magic_accounts::rent;
///
/// let cost = rent(1000); // Cost for 1KB of data
/// assert_eq!(cost, (1000 + 60) * 32);
/// ```
#[inline]
pub const fn rent(data_len: u32) -> u64 {
    (data_len as u64 + ACCOUNT_OVERHEAD as u64) * MAGIC_ACCOUNT_RENT_PER_BYTE
}

// -----------------
// Builder
// -----------------

/// Builder for Magic account CPI operations.
///
/// Use [`crate::consts::MAGIC_ACCOUNT_VAULT_ID`] when setting up your account structs.
pub struct MagicAccount<'a, 'info> {
    sponsor: &'a solana_program::account_info::AccountInfo<'info>,
    magic: &'a solana_program::account_info::AccountInfo<'info>,
    vault: &'a solana_program::account_info::AccountInfo<'info>,
    signer_seeds: &'a [&'a [&'a [u8]]],
    program_id: Pubkey,
}

impl<'a, 'info> MagicAccount<'a, 'info> {
    /// Creates a new builder with the required accounts.
    ///
    /// # Arguments
    ///
    /// * `sponsor` - Account paying rent (must be signer for all operations)
    /// * `magic` - Account to create/modify (must be signer only on create)
    /// * `vault` - Rent vault ([`crate::consts::MAGIC_ACCOUNT_VAULT_ID`])
    pub fn new(
        sponsor: &'a solana_program::account_info::AccountInfo<'info>,
        magic: &'a solana_program::account_info::AccountInfo<'info>,
        vault: &'a solana_program::account_info::AccountInfo<'info>,
    ) -> Self {
        Self::new_with_program_id(sponsor, magic, vault, MAGIC_ACCOUNT_PROGRAM_ID)
    }

    /// Creates a builder that uses the supplied Magic account program ID.
    ///
    /// The dedicated Magic Account program ID uses [`MagicAccountInstruction`]. The legacy
    /// Magic program ID uses the compatible `MagicBlockInstruction` variants. Other IDs are
    /// rejected when an operation is invoked.
    pub fn new_with_program_id(
        sponsor: &'a solana_program::account_info::AccountInfo<'info>,
        magic: &'a solana_program::account_info::AccountInfo<'info>,
        vault: &'a solana_program::account_info::AccountInfo<'info>,
        program_id: Pubkey,
    ) -> Self {
        Self {
            sponsor,
            magic,
            vault,
            signer_seeds: &[],
            program_id,
        }
    }

    /// Sets signer seeds for PDA signing via `invoke_signed`.
    ///
    /// Provide seeds for any PDA accounts (sponsor and/or Magic account).
    /// Oncurve accounts that signed the original transaction don't need seeds.
    pub fn with_signer_seeds(mut self, seeds: &'a [&'a [&'a [u8]]]) -> Self {
        self.signer_seeds = seeds;
        self
    }

    /// Creates a new Magic account.
    ///
    /// The account will be owned by the calling program (inferred from CPI context).
    /// Rent is transferred from sponsor to vault.
    ///
    /// **Note:** The Magic account must be a signer to prevent pubkey squatting.
    /// Provide seeds via [`Self::with_signer_seeds`] if it is a PDA.
    pub fn create(&self, data_len: u32) -> solana_program::entrypoint_deprecated::ProgramResult {
        self.invoke(
            MagicAccountInstruction::CreateMagicAccount { data_len },
            true, // the Magic account must sign on create
        )
    }

    /// Resizes an existing Magic account.
    ///
    /// Growing: sponsor pays additional rent to vault.
    /// Shrinking: vault refunds excess rent to sponsor.
    pub fn resize(
        &self,
        new_data_len: u32,
    ) -> solana_program::entrypoint_deprecated::ProgramResult {
        self.invoke(
            MagicAccountInstruction::ResizeMagicAccount { new_data_len },
            false,
        )
    }

    /// Closes a Magic account.
    ///
    /// All rent is refunded from vault to sponsor.
    pub fn close(&self) -> solana_program::entrypoint_deprecated::ProgramResult {
        self.invoke(MagicAccountInstruction::CloseMagicAccount, false)
    }

    fn invoke(
        &self,
        instruction: MagicAccountInstruction,
        magic_is_signer: bool,
    ) -> solana_program::entrypoint_deprecated::ProgramResult {
        let accounts = vec![
            AccountMeta::new(*self.sponsor.key, true),
            AccountMeta::new(*self.magic.key, magic_is_signer),
            AccountMeta::new(*self.vault.key, false),
        ];
        let ix = build_instruction(self.program_id, instruction, accounts)?;

        invoke_signed(
            &ix,
            &[self.sponsor.clone(), self.magic.clone(), self.vault.clone()],
            self.signer_seeds,
        )
    }
}

fn build_instruction(
    program_id: Pubkey,
    instruction: MagicAccountInstruction,
    accounts: Vec<AccountMeta>,
) -> Result<Instruction, ProgramError> {
    if program_id == MAGIC_ACCOUNT_PROGRAM_ID {
        return Ok(Instruction::new_with_bincode(
            MAGIC_ACCOUNT_PROGRAM_ID,
            &instruction,
            accounts,
        ));
    }

    if program_id == crate::consts::MAGIC_PROGRAM_ID {
        let legacy_instruction = match instruction {
            MagicAccountInstruction::CreateMagicAccount { data_len } => {
                MagicBlockInstruction::CreateMagicAccount { data_len }
            }
            MagicAccountInstruction::ResizeMagicAccount { new_data_len } => {
                MagicBlockInstruction::ResizeMagicAccount { new_data_len }
            }
            MagicAccountInstruction::CloseMagicAccount => MagicBlockInstruction::CloseMagicAccount,
        };
        return Ok(Instruction::new_with_bincode(
            crate::consts::MAGIC_PROGRAM_ID,
            &legacy_instruction,
            accounts,
        ));
    }

    Err(ProgramError::IncorrectProgramId)
}

/// Legacy name for [`MagicAccount`].
#[deprecated(note = "use `MagicAccount` instead")]
pub use self::MagicAccount as EphemeralAccount;

#[cfg(test)]
mod tests {
    use super::build_instruction;
    use magicblock_magic_program_api::instruction::{
        MagicAccountInstruction, MagicBlockInstruction,
    };
    use solana_program::{instruction::AccountMeta, program_error::ProgramError};

    #[test]
    fn magic_account_instructions_use_dedicated_wire_encoding() {
        assert_eq!(
            bincode::serialize(&MagicAccountInstruction::CreateMagicAccount { data_len: 123 })
                .unwrap(),
            [0, 0, 0, 0, 123, 0, 0, 0]
        );

        assert_eq!(
            bincode::serialize(&MagicAccountInstruction::ResizeMagicAccount { new_data_len: 456 })
                .unwrap(),
            [1, 0, 0, 0, 200, 1, 0, 0]
        );

        assert_eq!(
            bincode::serialize(&MagicAccountInstruction::CloseMagicAccount).unwrap(),
            [2, 0, 0, 0]
        );
    }

    #[test]
    fn magic_account_vault_address_is_unchanged() {
        assert_eq!(
            crate::consts::MAGIC_ACCOUNT_VAULT_ID,
            solana_program::pubkey!("MagicVau1t999999999999999999999999999999999")
        );
    }

    #[test]
    fn magic_account_program_address_is_unchanged() {
        assert_eq!(
            crate::consts::MAGIC_ACCOUNT_PROGRAM_ID,
            solana_program::pubkey!("EphSystem1111111111111111111111111111111111")
        );
    }

    #[test]
    fn dedicated_program_uses_magic_account_instructions() {
        let instruction = build_instruction(
            crate::consts::MAGIC_ACCOUNT_PROGRAM_ID,
            MagicAccountInstruction::CreateMagicAccount { data_len: 123 },
            vec![],
        )
        .unwrap();

        assert_eq!(
            instruction.program_id,
            crate::consts::MAGIC_ACCOUNT_PROGRAM_ID
        );
        assert_eq!(
            instruction.data,
            bincode::serialize(&MagicAccountInstruction::CreateMagicAccount { data_len: 123 })
                .unwrap()
        );
    }

    #[test]
    fn legacy_program_uses_compatible_magicblock_instructions() {
        let cases = [
            (
                MagicAccountInstruction::CreateMagicAccount { data_len: 123 },
                MagicBlockInstruction::CreateMagicAccount { data_len: 123 },
            ),
            (
                MagicAccountInstruction::ResizeMagicAccount { new_data_len: 456 },
                MagicBlockInstruction::ResizeMagicAccount { new_data_len: 456 },
            ),
            (
                MagicAccountInstruction::CloseMagicAccount,
                MagicBlockInstruction::CloseMagicAccount,
            ),
        ];

        for (current, legacy) in cases {
            let instruction =
                build_instruction(crate::consts::MAGIC_PROGRAM_ID, current, vec![]).unwrap();

            assert_eq!(instruction.program_id, crate::consts::MAGIC_PROGRAM_ID);
            assert_eq!(instruction.data, bincode::serialize(&legacy).unwrap());
        }
    }

    #[test]
    fn legacy_magicblock_instruction_bytes_match_sdk_018() {
        let cases = [
            (
                MagicBlockInstruction::CreateMagicAccount { data_len: 123 },
                vec![12, 0, 0, 0, 123, 0, 0, 0],
            ),
            (
                MagicBlockInstruction::ResizeMagicAccount { new_data_len: 456 },
                vec![13, 0, 0, 0, 200, 1, 0, 0],
            ),
            (MagicBlockInstruction::CloseMagicAccount, vec![14, 0, 0, 0]),
        ];

        for (instruction, expected) in cases {
            assert_eq!(bincode::serialize(&instruction).unwrap(), expected);
        }
    }

    #[test]
    fn rejects_unrecognized_program_id() {
        let error = build_instruction(
            solana_program::pubkey!("11111111111111111111111111111111"),
            MagicAccountInstruction::CloseMagicAccount,
            vec![AccountMeta::new_readonly(
                crate::consts::MAGIC_PROGRAM_ID,
                false,
            )],
        )
        .unwrap_err();

        assert_eq!(error, ProgramError::IncorrectProgramId);
    }
}
