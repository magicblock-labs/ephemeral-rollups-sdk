use crate::types::DelegateAccountArgs;
use crate::utils::{close_pda_with_system_transfer, create_pda, seeds_with_bump};
use dlp_api::args::{DelegateArgs, DelegateWithActionsArgs, PostDelegationActions};
use dlp_api::delegate_buffer_seeds_from_delegated_account;
use dlp_api::discriminator::DlpDiscriminator;
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::program_error::ProgramError;

use borsh::{self, BorshSerialize};

use solana_address::Address;
use solana_program::{
    program::{invoke, invoke_signed},
    program_memory::sol_memset,
    rent::Rent,
    sysvar::Sysvar,
};

/// Maximum amount by which one instruction may grow an account.
pub const DELEGATION_BUFFER_GROWTH_STEP: usize = 10 * 1024;

pub const DELEGATION_PROGRAM_ID: solana_program::pubkey::Pubkey =
    solana_program::pubkey::Pubkey::new_from_array(
        dlp_api::consts::DELEGATION_PROGRAM_ID.to_bytes(),
    );

#[inline]
fn is_canonical_undelegation_buffer(
    delegated_account: &solana_program::pubkey::Pubkey,
    buffer: &solana_program::pubkey::Pubkey,
) -> bool {
    buffer == &dlp_api::pda::undelegate_buffer_pda_from_delegated_account(delegated_account)
}

pub struct DelegateAccounts<'a, 'info> {
    pub payer: &'a solana_program::account_info::AccountInfo<'info>,
    pub pda: &'a solana_program::account_info::AccountInfo<'info>,
    pub owner_program: &'a solana_program::account_info::AccountInfo<'info>,
    pub buffer: &'a solana_program::account_info::AccountInfo<'info>,
    pub delegation_record: &'a solana_program::account_info::AccountInfo<'info>,
    pub delegation_metadata: &'a solana_program::account_info::AccountInfo<'info>,
    pub delegation_program: &'a solana_program::account_info::AccountInfo<'info>,
    pub system_program: &'a solana_program::account_info::AccountInfo<'info>,
}

pub struct DelegateConfig {
    pub commit_frequency_ms: u32,
    pub validator: Option<solana_program::pubkey::Pubkey>,
}

/// Accounts used to create or grow the temporary delegation buffer.
pub struct GrowDelegationBufferAccounts<'a, 'info> {
    pub payer: &'a solana_program::account_info::AccountInfo<'info>,
    pub pda: &'a solana_program::account_info::AccountInfo<'info>,
    pub owner_program: &'a solana_program::account_info::AccountInfo<'info>,
    pub buffer: &'a solana_program::account_info::AccountInfo<'info>,
    pub system_program: &'a solana_program::account_info::AccountInfo<'info>,
}

/// Creates or grows the canonical delegation buffer by one runtime-permitted
/// step. The delegated account's current data length is the target; the caller
/// does not supply a separate size. Programs should call this from separate
/// instructions until the buffer reaches that length, then call
/// [`delegate_account`] or [`delegate_account_with_actions`].
pub fn grow_delegation_buffer(
    accounts: GrowDelegationBufferAccounts<'_, '_>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if !accounts.payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let buffer_seeds: &[&[u8]] = delegate_buffer_seeds_from_delegated_account!(accounts.pda.key);
    let (buffer_address, buffer_bump) =
        Address::find_program_address(buffer_seeds, accounts.owner_program.key);
    if &buffer_address != accounts.buffer.key {
        return Err(ProgramError::InvalidSeeds);
    }

    let target_len = accounts.pda.data_len();
    let current_len = accounts.buffer.data_len();
    if current_len > target_len {
        return Err(ProgramError::InvalidAccountData);
    }
    if current_len == target_len && accounts.buffer.owner == accounts.owner_program.key {
        return Ok(());
    }

    let next_len = current_len
        .saturating_add(DELEGATION_BUFFER_GROWTH_STEP)
        .min(target_len);
    let buffer_bump = [buffer_bump];
    let buffer_signer_seeds: &[&[&[u8]]] = &[&*seeds_with_bump(buffer_seeds, &buffer_bump)];
    if accounts.buffer.lamports() == 0 {
        create_pda(
            accounts.buffer,
            accounts.owner_program.key,
            next_len,
            buffer_signer_seeds,
            accounts.system_program,
            accounts.payer,
            true,
        )?;
        return Ok(());
    }
    if accounts.buffer.owner != accounts.owner_program.key {
        return Err(ProgramError::InvalidAccountOwner);
    }

    let required_lamports = Rent::get()?.minimum_balance(next_len);
    let top_up = required_lamports.saturating_sub(accounts.buffer.lamports());
    if top_up != 0 {
        invoke(
            &solana_system_interface::instruction::transfer(
                accounts.payer.key,
                accounts.buffer.key,
                top_up,
            ),
            &[
                accounts.payer.clone(),
                accounts.buffer.clone(),
                accounts.system_program.clone(),
            ],
        )?;
    }
    accounts.buffer.resize(next_len)
}

fn ensure_delegate_buffer_ready(
    accounts: &DelegateAccounts<'_, '_>,
    buffer_address: &Address,
    buffer_signer_seeds: &[&[&[u8]]],
    data_len: usize,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if buffer_address != accounts.buffer.key {
        return Err(ProgramError::InvalidSeeds);
    }
    if accounts.buffer.lamports() == 0 {
        if data_len > DELEGATION_BUFFER_GROWTH_STEP {
            return Err(ProgramError::AccountDataTooSmall);
        }
        return create_pda(
            accounts.buffer,
            accounts.owner_program.key,
            data_len,
            buffer_signer_seeds,
            accounts.system_program,
            accounts.payer,
            false,
        );
    }
    if accounts.buffer.owner != accounts.owner_program.key || accounts.buffer.data_len() != data_len
    {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}

impl Default for DelegateConfig {
    fn default() -> Self {
        DelegateConfig {
            commit_frequency_ms: DelegateAccountArgs::default().commit_frequency_ms,
            validator: DelegateAccountArgs::default().validator,
        }
    }
}

#[allow(clippy::needless_lifetimes)]
pub fn delegate_account<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    pda_seeds: &[&[u8]],
    config: DelegateConfig,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    delegate_account_inner(accounts, pda_seeds, config, false)
}

#[allow(clippy::needless_lifetimes)]
pub fn delegate_account_with_any_validator<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    pda_seeds: &[&[u8]],
    config: DelegateConfig,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    delegate_account_inner(accounts, pda_seeds, config, true)
}

#[allow(clippy::needless_lifetimes)]
fn delegate_account_inner<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    pda_seeds: &[&[u8]],
    config: DelegateConfig,
    any_validator: bool,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let buffer_seeds: &[&[u8]] = delegate_buffer_seeds_from_delegated_account!(accounts.pda.key);

    let (_, delegate_account_bump) =
        Address::find_program_address(pda_seeds, accounts.owner_program.key);

    let (buffer_address, buffer_pda_bump) =
        Address::find_program_address(buffer_seeds, accounts.owner_program.key);

    // Pda signer seeds
    let delegate_account_bump_slice: &[u8] = &[delegate_account_bump];
    let pda_signer_seeds: &[&[&[u8]]] =
        &[&*seeds_with_bump(pda_seeds, delegate_account_bump_slice)];

    // Buffer signer seeds
    let buffer_bump_slice: &[u8] = &[buffer_pda_bump];
    let buffer_signer_seeds: &[&[&[u8]]] = &[&*seeds_with_bump(buffer_seeds, buffer_bump_slice)];

    let data_len = accounts.pda.data_len();

    ensure_delegate_buffer_ready(&accounts, &buffer_address, buffer_signer_seeds, data_len)?;

    // Copy PDA -> buffer (RO pda, RW buffer)
    {
        let pda_ro = accounts.pda.try_borrow_data()?;
        let mut buf = accounts.buffer.try_borrow_mut_data()?;
        buf.copy_from_slice(&pda_ro);
    }

    // Zero PDA (single RW borrow)
    {
        let mut pda_mut = accounts.pda.try_borrow_mut_data()?;
        #[allow(unused_unsafe)]
        unsafe {
            sol_memset(&mut pda_mut, 0, data_len)
        };
    }

    // Assign the PDA to the delegation program if not already assigned
    if accounts.pda.owner != accounts.system_program.key {
        accounts.pda.assign(accounts.system_program.key);
    }
    if accounts.pda.owner != accounts.delegation_program.key {
        invoke_signed(
            &solana_system_interface::instruction::assign(
                accounts.pda.key,
                accounts.delegation_program.key,
            ),
            &[accounts.pda.clone(), accounts.system_program.clone()],
            pda_signer_seeds,
        )?;
    }

    let seeds_vec: Vec<Vec<u8>> = pda_seeds.iter().map(|&slice| slice.to_vec()).collect();

    let delegation_args = DelegateAccountArgs {
        commit_frequency_ms: config.commit_frequency_ms,
        seeds: seeds_vec,
        validator: config.validator,
    };

    if any_validator {
        cpi_delegate_with_any_validator(
            accounts.payer,
            accounts.pda,
            accounts.owner_program,
            accounts.buffer,
            accounts.delegation_record,
            accounts.delegation_metadata,
            accounts.system_program,
            pda_signer_seeds,
            delegation_args,
        )?;
    } else {
        cpi_delegate(
            accounts.payer,
            accounts.pda,
            accounts.owner_program,
            accounts.buffer,
            accounts.delegation_record,
            accounts.delegation_metadata,
            accounts.system_program,
            pda_signer_seeds,
            delegation_args,
        )?;
    }

    close_pda_with_system_transfer(
        accounts.buffer,
        buffer_signer_seeds,
        accounts.payer,
        accounts.system_program,
    )?;
    Ok(())
}

#[allow(clippy::needless_lifetimes)]
pub fn delegate_account_with_actions<'a, 'info>(
    accounts: DelegateAccounts<'a, 'info>,
    pda_seeds: &[&[u8]],
    config: DelegateConfig,
    actions: PostDelegationActions,
    action_signer_infos: &'a [&'a solana_program::account_info::AccountInfo<'info>],
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let buffer_seeds: &[&[u8]] = delegate_buffer_seeds_from_delegated_account!(accounts.pda.key);

    let (_, delegate_account_bump) =
        Address::find_program_address(pda_seeds, accounts.owner_program.key);

    let (buffer_address, buffer_pda_bump) =
        Address::find_program_address(buffer_seeds, accounts.owner_program.key);

    // Pda signer seeds
    let delegate_account_bump_slice: &[u8] = &[delegate_account_bump];
    let pda_signer_seeds: &[&[&[u8]]] =
        &[&*seeds_with_bump(pda_seeds, delegate_account_bump_slice)];

    // Buffer signer seeds
    let buffer_bump_slice: &[u8] = &[buffer_pda_bump];
    let buffer_signer_seeds: &[&[&[u8]]] = &[&*seeds_with_bump(buffer_seeds, buffer_bump_slice)];

    let data_len = accounts.pda.data_len();

    ensure_delegate_buffer_ready(&accounts, &buffer_address, buffer_signer_seeds, data_len)?;

    // Copy PDA -> buffer (RO pda, RW buffer)
    {
        let pda_ro = accounts.pda.try_borrow_data()?;
        let mut buf = accounts.buffer.try_borrow_mut_data()?;
        buf.copy_from_slice(&pda_ro);
    }

    // Zero PDA (single RW borrow)
    {
        let mut pda_mut = accounts.pda.try_borrow_mut_data()?;
        #[allow(unused_unsafe)]
        unsafe {
            sol_memset(&mut pda_mut, 0, data_len)
        };
    }

    // Assign the PDA to the delegation program if not already assigned
    if accounts.pda.owner != accounts.system_program.key {
        accounts.pda.assign(accounts.system_program.key);
    }
    if accounts.pda.owner != accounts.delegation_program.key {
        invoke_signed(
            &solana_system_interface::instruction::assign(
                accounts.pda.key,
                accounts.delegation_program.key,
            ),
            &[accounts.pda.clone(), accounts.system_program.clone()],
            pda_signer_seeds,
        )?;
    }

    let seeds_vec: Vec<Vec<u8>> = pda_seeds.iter().map(|&slice| slice.to_vec()).collect();

    let delegate_args = DelegateArgs {
        commit_frequency_ms: config.commit_frequency_ms,
        seeds: seeds_vec,
        validator: config.validator,
    };
    let args = DelegateWithActionsArgs {
        delegate: delegate_args,
        actions,
    };

    cpi_delegate_with_actions(
        accounts.payer,
        accounts.pda,
        accounts.owner_program,
        accounts.buffer,
        accounts.delegation_record,
        accounts.delegation_metadata,
        accounts.system_program,
        pda_signer_seeds,
        args,
        action_signer_infos,
    )?;

    close_pda_with_system_transfer(
        accounts.buffer,
        buffer_signer_seeds,
        accounts.payer,
        accounts.system_program,
    )?;
    Ok(())
}

/// Undelegate an account
pub fn undelegate_account<'a, 'info>(
    delegated_account: &'a solana_program::account_info::AccountInfo<'info>,
    owner_program: &solana_program::pubkey::Pubkey,
    buffer: &'a solana_program::account_info::AccountInfo<'info>,
    payer: &'a solana_program::account_info::AccountInfo<'info>,
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
    account_signer_seeds: Vec<Vec<u8>>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if !buffer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if buffer.owner != &DELEGATION_PROGRAM_ID {
        return Err(ProgramError::InvalidAccountOwner);
    }
    if !is_canonical_undelegation_buffer(delegated_account.key, buffer.key) {
        return Err(ProgramError::InvalidSeeds);
    }

    let account_seeds: Vec<&[u8]> = account_signer_seeds.iter().map(|v| v.as_slice()).collect();

    let (_, account_bump) = Address::find_program_address(account_seeds.as_ref(), owner_program);

    // Account signer seeds
    let account_bump_slice: &[u8] = &[account_bump];
    let account_signer_seeds: &[&[&[u8]]] = &[&*seeds_with_bump(
        account_seeds.as_ref(),
        account_bump_slice,
    )];

    // Re-create the original PDA
    create_pda(
        delegated_account,
        owner_program,
        buffer.data_len(),
        account_signer_seeds,
        system_program,
        payer,
        true,
    )?;

    let mut data = delegated_account.try_borrow_mut_data()?;
    let buffer_data = buffer.try_borrow_data()?;
    (*data).copy_from_slice(&buffer_data);
    Ok(())
}

/// CPI to the delegation program to delegate the account
#[allow(clippy::too_many_arguments)]
pub fn cpi_delegate<'a, 'info>(
    payer: &'a solana_program::account_info::AccountInfo<'info>,
    delegate_account: &'a solana_program::account_info::AccountInfo<'info>,
    owner_program: &'a solana_program::account_info::AccountInfo<'info>,
    buffer: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_record: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_metadata: &'a solana_program::account_info::AccountInfo<'info>,
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
    signers_seeds: &[&[&[u8]]],
    args: DelegateAccountArgs,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    cpi_delegate_with_discriminator(
        0,
        payer,
        delegate_account,
        owner_program,
        buffer,
        delegation_record,
        delegation_metadata,
        system_program,
        signers_seeds,
        args,
    )
}

/// CPI to the delegation program to delegate the account
#[allow(clippy::too_many_arguments)]
pub fn cpi_delegate_with_any_validator<'a, 'info>(
    payer: &'a solana_program::account_info::AccountInfo<'info>,
    delegate_account: &'a solana_program::account_info::AccountInfo<'info>,
    owner_program: &'a solana_program::account_info::AccountInfo<'info>,
    buffer: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_record: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_metadata: &'a solana_program::account_info::AccountInfo<'info>,
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
    signers_seeds: &[&[&[u8]]],
    args: DelegateAccountArgs,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    cpi_delegate_with_discriminator(
        19,
        payer,
        delegate_account,
        owner_program,
        buffer,
        delegation_record,
        delegation_metadata,
        system_program,
        signers_seeds,
        args,
    )
}

#[allow(clippy::too_many_arguments)]
fn cpi_delegate_with_discriminator<'a, 'info>(
    discriminator: u64,
    payer: &'a solana_program::account_info::AccountInfo<'info>,
    delegate_account: &'a solana_program::account_info::AccountInfo<'info>,
    owner_program: &'a solana_program::account_info::AccountInfo<'info>,
    buffer: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_record: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_metadata: &'a solana_program::account_info::AccountInfo<'info>,
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
    signers_seeds: &[&[&[u8]]],
    args: DelegateAccountArgs,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let mut data: Vec<u8> = discriminator.to_le_bytes().to_vec();
    args.serialize(&mut data)
        .map_err(|_| ProgramError::BorshIoError)?;

    let delegation_instruction = Instruction {
        program_id: crate::id().to_bytes().into(),
        accounts: vec![
            AccountMeta::new(payer.key.to_bytes().into(), true),
            AccountMeta::new(delegate_account.key.to_bytes().into(), true),
            AccountMeta::new_readonly(owner_program.key.to_bytes().into(), false),
            AccountMeta::new(buffer.key.to_bytes().into(), false),
            AccountMeta::new(delegation_record.key.to_bytes().into(), false),
            AccountMeta::new(delegation_metadata.key.to_bytes().into(), false),
            AccountMeta::new_readonly(system_program.key.to_bytes().into(), false),
        ],
        data,
    };

    invoke_signed(
        &delegation_instruction,
        &[
            payer.clone(),
            delegate_account.clone(),
            owner_program.clone(),
            buffer.clone(),
            delegation_record.clone(),
            delegation_metadata.clone(),
            system_program.clone(),
        ],
        signers_seeds,
    )
}

/// CPI to the delegation program to delegate the account with actions
#[allow(clippy::too_many_arguments)]
pub fn cpi_delegate_with_actions<'a, 'info>(
    payer: &'a solana_program::account_info::AccountInfo<'info>,
    delegate_account: &'a solana_program::account_info::AccountInfo<'info>,
    owner_program: &'a solana_program::account_info::AccountInfo<'info>,
    buffer: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_record: &'a solana_program::account_info::AccountInfo<'info>,
    delegation_metadata: &'a solana_program::account_info::AccountInfo<'info>,
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
    signers_seeds: &[&[&[u8]]],
    args: DelegateWithActionsArgs,
    action_signer_infos: &'a [&'a solana_program::account_info::AccountInfo<'info>],
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let mut data = DlpDiscriminator::DelegateWithActions.to_vec();
    let payload = borsh::to_vec(&args).map_err(|_| ProgramError::InvalidInstructionData)?;
    data.extend_from_slice(&payload);

    let mut accounts = vec![
        AccountMeta::new(payer.key.to_bytes().into(), true),
        AccountMeta::new(delegate_account.key.to_bytes().into(), true),
        AccountMeta::new_readonly(owner_program.key.to_bytes().into(), false),
        AccountMeta::new(buffer.key.to_bytes().into(), false),
        AccountMeta::new(delegation_record.key.to_bytes().into(), false),
        AccountMeta::new(delegation_metadata.key.to_bytes().into(), false),
        AccountMeta::new_readonly(system_program.key.to_bytes().into(), false),
    ];

    let mut signer_infos = Vec::new();
    for signer in &args.actions.signers {
        let info = action_signer_infos
            .iter()
            .find(|ai| *ai.key.as_array() == *signer)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        accounts.push(AccountMeta::new_readonly(*info.key, true));
        signer_infos.push((*info).clone());
    }

    let delegation_instruction = Instruction {
        program_id: crate::id().to_bytes().into(),
        accounts,
        data,
    };

    let mut invoke_accounts = vec![
        payer.clone(),
        delegate_account.clone(),
        owner_program.clone(),
        buffer.clone(),
        delegation_record.clone(),
        delegation_metadata.clone(),
        system_program.clone(),
    ];
    invoke_accounts.extend(signer_infos);

    invoke_signed(&delegation_instruction, &invoke_accounts, signers_seeds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_canonical_undelegation_buffer() {
        let delegated_account = solana_program::pubkey::Pubkey::new_from_array([1; 32]);
        let canonical_buffer =
            dlp_api::pda::undelegate_buffer_pda_from_delegated_account(&delegated_account);
        let unrelated_buffer = solana_program::pubkey::Pubkey::new_from_array([2; 32]);

        assert!(is_canonical_undelegation_buffer(
            &delegated_account,
            &canonical_buffer
        ));
        assert!(!is_canonical_undelegation_buffer(
            &delegated_account,
            &unrelated_buffer
        ));
    }
}
