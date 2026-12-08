//! DLP v2 delegation helpers for singular and batched accounts.

use crate::utils::{close_pda_with_system_transfer, create_pda};
use delegation_program_interface as dpi;
use solana_program::{
    account_info::AccountInfo, entrypoint::MAX_PERMITTED_DATA_INCREASE, program::invoke_signed,
    program_error::ProgramError, pubkey::Pubkey,
};

/// Seed used by the SDK's standard shared delegation-buffer policy.
pub const DELEGATION_BUFFER_SEED: &[u8] = b"buffer";

/// Fixed accounts used to delegate one or more accounts through DLP v2.
pub struct DelegateAccounts<'a, 'info> {
    pub payer: &'a AccountInfo<'info>,
    pub owner_program: &'a AccountInfo<'info>,
    pub delegation_cluster: &'a AccountInfo<'info>,
    pub protocol_fee_vault: &'a AccountInfo<'info>,
    pub surplus_vault: &'a AccountInfo<'info>,
    pub source_buffer: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
    pub delegation_program: &'a AccountInfo<'info>,
}

/// One delegated account and its DLP state account.
pub struct DelegateEntry<'a, 'info> {
    pub delegated_account: &'a AccountInfo<'info>,
    pub delegation_state: &'a AccountInfo<'info>,
    pub signer_seeds: &'a [&'a [u8]],
}

/// Derives the shared buffer used by the standard SDK delegation flow.
pub fn delegation_buffer_pda(owner_program: &Pubkey, first_delegated_account: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[DELEGATION_BUFFER_SEED, first_delegated_account.as_ref()],
        owner_program,
    )
    .0
}

/// Delegates one account through the same shared-buffer path used by batches.
pub fn delegate_account<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    entry: DelegateEntry<'a, 'info>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    delegate_accounts(accounts, core::slice::from_ref(&entry))
}

/// Delegates several accounts from one contiguous source buffer.
///
/// The SDK derives the buffer from the first delegated account, copies every
/// account's bytes into it in entry order, transfers the accounts to DLP, and
/// closes the buffer after the DLP invocation succeeds. Grow the same buffer to
/// the entries' combined data length before calling this function when that
/// length exceeds one permitted account-growth step.
pub fn delegate_accounts<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    entries: &[DelegateEntry<'a, 'info>],
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let first = entries.first().ok_or(ProgramError::InvalidArgument)?;
    if entries.len() > 16 {
        return Err(ProgramError::InvalidArgument);
    }
    if !accounts.payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let buffer_prefix = [DELEGATION_BUFFER_SEED, first.delegated_account.key.as_ref()];
    let (buffer_address, buffer_bump) =
        Pubkey::find_program_address(&buffer_prefix, accounts.owner_program.key);
    if accounts.source_buffer.key != &buffer_address {
        return Err(ProgramError::InvalidSeeds);
    }
    let buffer_bump = [buffer_bump];
    let buffer_seeds = [buffer_prefix[0], buffer_prefix[1], &buffer_bump];
    let buffer_signers = [&buffer_seeds[..]];

    let payload_len = entries.iter().try_fold(0usize, |len, entry| {
        len.checked_add(entry.delegated_account.data_len())
    });
    let payload_len = payload_len.ok_or(ProgramError::InvalidArgument)?;
    ensure_source_buffer(&accounts, payload_len, &buffer_signers)?;

    {
        let mut buffer = accounts.source_buffer.try_borrow_mut_data()?;
        let mut offset = 0usize;
        for entry in entries {
            let data = entry.delegated_account.try_borrow_data()?;
            let end = offset
                .checked_add(data.len())
                .ok_or(ProgramError::InvalidArgument)?;
            buffer[offset..end].copy_from_slice(&data);
            offset = end;
        }
    }

    let dlp_program_id = Pubkey::new_from_array(dpi::ID.to_bytes());
    for entry in entries {
        entry.delegated_account.try_borrow_mut_data()?.fill(0);
        if entry.delegated_account.owner != accounts.system_program.key {
            entry.delegated_account.assign(accounts.system_program.key);
        }
        if entry.delegated_account.owner != &dlp_program_id {
            invoke_signed(
                &solana_system_interface::instruction::assign(
                    entry.delegated_account.key,
                    &dlp_program_id,
                ),
                &[
                    entry.delegated_account.clone(),
                    accounts.system_program.clone(),
                ],
                &[entry.signer_seeds],
            )?;
        }
    }

    let delegated_accounts = entries
        .iter()
        .map(|entry| dpi_pubkey(entry.delegated_account.key))
        .collect();
    let instruction = dpi::instruction::delegate_many(
        dpi_pubkey(accounts.payer.key),
        dpi_pubkey(accounts.owner_program.key),
        dpi_pubkey(accounts.delegation_cluster.key),
        dpi_pubkey(accounts.source_buffer.key),
        delegated_accounts,
    )
    .map_err(|_| ProgramError::InvalidInstructionData)?;

    let mut account_infos = Vec::with_capacity(8 + 2 * entries.len());
    account_infos.extend_from_slice(&[
        accounts.payer.clone(),
        accounts.owner_program.clone(),
        accounts.delegation_cluster.clone(),
        accounts.protocol_fee_vault.clone(),
        accounts.surplus_vault.clone(),
        accounts.source_buffer.clone(),
        accounts.system_program.clone(),
    ]);
    for entry in entries {
        account_infos.push(entry.delegated_account.clone());
        account_infos.push(entry.delegation_state.clone());
    }
    account_infos.push(accounts.delegation_program.clone());
    let signers: Vec<_> = entries.iter().map(|entry| entry.signer_seeds).collect();
    invoke_signed(&instruction, &account_infos, &signers)?;

    close_pda_with_system_transfer(
        accounts.source_buffer,
        &buffer_signers,
        accounts.payer,
        accounts.system_program,
    )
}

fn ensure_source_buffer<'a, 'info>(
    accounts: &DelegateAccounts<'a, 'info>,
    payload_len: usize,
    buffer_signers: &[&[&[u8]]],
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if accounts.source_buffer.lamports() == 0 {
        if payload_len > MAX_PERMITTED_DATA_INCREASE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        return create_pda(
            accounts.source_buffer,
            accounts.owner_program.key,
            payload_len,
            buffer_signers,
            accounts.system_program,
            accounts.payer,
            true,
        );
    }
    if accounts.source_buffer.owner != accounts.owner_program.key {
        return Err(ProgramError::InvalidAccountOwner);
    }
    if accounts.source_buffer.data_len() < payload_len {
        return Err(ProgramError::AccountDataTooSmall);
    }
    if accounts.source_buffer.data_len() > payload_len {
        accounts.source_buffer.resize(payload_len)?;
    }
    Ok(())
}

fn dpi_pubkey(key: &Pubkey) -> dpi::solana_program::pubkey::Pubkey {
    dpi::solana_program::pubkey::Pubkey::new_from_array(key.to_bytes())
}
