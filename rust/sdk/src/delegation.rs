//! DLP v2 delegation helpers for singular and batched accounts.

use crate::utils::{close_pda_with_system_transfer, create_pda};
use delegation_program_interface as dpi;
use solana_program::{
    account_info::AccountInfo,
    entrypoint::MAX_PERMITTED_DATA_INCREASE,
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    program_error::ProgramError,
    pubkey::Pubkey,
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
    /// Shared source buffer used only when the combined payload is too large
    /// for `DelegateInline`.
    pub source_buffer: Option<&'a AccountInfo<'info>>,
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

/// Delegates one account through the same inline-or-staged path used by batches.
pub fn delegate_account<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    entry: DelegateEntry<'a, 'info>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    delegate_accounts(accounts, core::slice::from_ref(&entry))
}

/// Delegates several accounts using the smallest suitable DLP wire path.
///
/// Payloads up to [`dpi::instruction::MAX_INLINE_DELEGATE_PAYLOAD_LEN`] are carried directly
/// in `DelegateInline`; `source_buffer` is ignored. Larger payloads use
/// `DelegateStaged`: the SDK derives the buffer from the first delegated
/// account, copies every account's bytes into it in entry order, and closes it
/// after the DLP invocation succeeds. Grow that buffer to the combined payload
/// length before calling this function when it exceeds one permitted
/// account-growth step.
pub fn delegate_accounts<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    entries: &[DelegateEntry<'a, 'info>],
) -> solana_program::entrypoint_deprecated::ProgramResult {
    entries.first().ok_or(ProgramError::InvalidArgument)?;
    if entries.len() > 16 {
        return Err(ProgramError::InvalidArgument);
    }
    if !accounts.payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let payload_len = entries.iter().try_fold(0usize, |len, entry| {
        len.checked_add(entry.delegated_account.data_len())
    });
    let payload_len = payload_len.ok_or(ProgramError::InvalidArgument)?;

    if payload_len <= dpi::instruction::MAX_INLINE_DELEGATE_PAYLOAD_LEN {
        let mut data = Vec::with_capacity(1 + payload_len);
        data.push(dpi::Instruction::DelegateInline as u8);
        for entry in entries {
            let account_data = entry.delegated_account.try_borrow_data()?;
            data.extend_from_slice(&account_data);
        }

        return transfer_and_delegate(&accounts, entries, None, data);
    }

    delegate_accounts_staged(&accounts, entries, payload_len)
}

fn delegate_accounts_staged<'a, 'info>(
    accounts: &DelegateAccounts<'a, 'info>,
    entries: &[DelegateEntry<'a, 'info>],
    payload_len: usize,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let first = entries.first().ok_or(ProgramError::InvalidArgument)?;
    let source_buffer = accounts
        .source_buffer
        .ok_or(ProgramError::NotEnoughAccountKeys)?;
    let buffer_prefix = [DELEGATION_BUFFER_SEED, first.delegated_account.key.as_ref()];
    let (buffer_address, buffer_bump) =
        Pubkey::find_program_address(&buffer_prefix, accounts.owner_program.key);
    if source_buffer.key != &buffer_address {
        return Err(ProgramError::InvalidSeeds);
    }
    let buffer_bump = [buffer_bump];
    let buffer_seeds = [buffer_prefix[0], buffer_prefix[1], &buffer_bump];
    let buffer_signers = [&buffer_seeds[..]];
    ensure_source_buffer(accounts, source_buffer, payload_len, &buffer_signers)?;

    {
        let mut buffer = source_buffer.try_borrow_mut_data()?;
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

    transfer_and_delegate(
        accounts,
        entries,
        Some(source_buffer),
        dpi::Instruction::DelegateStaged.to_vec(),
    )?;
    close_pda_with_system_transfer(
        source_buffer,
        &buffer_signers,
        accounts.payer,
        accounts.system_program,
    )
}

fn transfer_and_delegate<'a, 'info>(
    accounts: &DelegateAccounts<'a, 'info>,
    entries: &[DelegateEntry<'a, 'info>],
    source_buffer: Option<&AccountInfo<'info>>,
    data: Vec<u8>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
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

    let mut metas =
        Vec::with_capacity(6 + usize::from(source_buffer.is_some()) + 2 * entries.len());
    metas.extend_from_slice(&[
        AccountMeta::new(*accounts.payer.key, true),
        AccountMeta::new_readonly(*accounts.owner_program.key, false),
        AccountMeta::new_readonly(*accounts.delegation_cluster.key, false),
        AccountMeta::new(*accounts.protocol_fee_vault.key, false),
        AccountMeta::new(*accounts.surplus_vault.key, false),
    ]);
    if let Some(source_buffer) = source_buffer {
        metas.push(AccountMeta::new_readonly(*source_buffer.key, false));
    }
    metas.push(AccountMeta::new_readonly(
        *accounts.system_program.key,
        false,
    ));
    for entry in entries {
        metas.push(AccountMeta::new(*entry.delegated_account.key, true));
        metas.push(AccountMeta::new(*entry.delegation_state.key, false));
    }
    let instruction = Instruction {
        program_id: dlp_program_id,
        accounts: metas,
        data,
    };

    let mut account_infos =
        Vec::with_capacity(7 + usize::from(source_buffer.is_some()) + 2 * entries.len());
    account_infos.extend_from_slice(&[
        accounts.payer.clone(),
        accounts.owner_program.clone(),
        accounts.delegation_cluster.clone(),
        accounts.protocol_fee_vault.clone(),
        accounts.surplus_vault.clone(),
    ]);
    if let Some(source_buffer) = source_buffer {
        account_infos.push(source_buffer.clone());
    }
    account_infos.push(accounts.system_program.clone());
    for entry in entries {
        account_infos.push(entry.delegated_account.clone());
        account_infos.push(entry.delegation_state.clone());
    }
    account_infos.push(accounts.delegation_program.clone());
    let signers: Vec<_> = entries.iter().map(|entry| entry.signer_seeds).collect();
    invoke_signed(&instruction, &account_infos, &signers)
}

fn ensure_source_buffer<'a, 'info>(
    accounts: &DelegateAccounts<'a, 'info>,
    source_buffer: &AccountInfo<'info>,
    payload_len: usize,
    buffer_signers: &[&[&[u8]]],
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if source_buffer.lamports() == 0 {
        if payload_len > MAX_PERMITTED_DATA_INCREASE {
            return Err(ProgramError::AccountDataTooSmall);
        }
        return create_pda(
            source_buffer,
            accounts.owner_program.key,
            payload_len,
            buffer_signers,
            accounts.system_program,
            accounts.payer,
            true,
        );
    }
    if source_buffer.owner != accounts.owner_program.key {
        return Err(ProgramError::InvalidAccountOwner);
    }
    if source_buffer.data_len() < payload_len {
        return Err(ProgramError::AccountDataTooSmall);
    }
    if source_buffer.data_len() > payload_len {
        source_buffer.resize(payload_len)?;
    }
    Ok(())
}
