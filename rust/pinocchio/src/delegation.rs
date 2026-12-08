//! DLP v2 delegation helpers for singular and batched accounts.

use alloc::vec::Vec;
use delegation_program_interface as dpi;
use pinocchio::{
    cpi::{invoke_signed_with_bounds, Seed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult, Resize,
};
use pinocchio_system::instructions::Assign;

use crate::utils::{close_pda_acc, grow_account};

/// Seed used by the SDK's standard shared delegation-buffer policy.
pub const DELEGATION_BUFFER_SEED: &[u8] = b"buffer";

// Seven fixed accounts plus two accounts for each of the 16 delegated entries.
const MAX_DELEGATE_CPI_ACCOUNTS: usize = 7 + 2 * 16;

/// Fixed accounts used to delegate one or more accounts through DLP v2.
pub struct DelegateAccounts<'a> {
    pub payer: &'a mut AccountView,
    pub owner_program: &'a AccountView,
    pub delegation_cluster: &'a AccountView,
    pub protocol_fee_vault: &'a AccountView,
    pub surplus_vault: &'a AccountView,
    pub source_buffer: &'a mut AccountView,
    pub system_program: &'a AccountView,
}

/// One delegated account and its DLP state account.
pub struct DelegateEntry<'a> {
    pub delegated_account: &'a mut AccountView,
    pub delegation_state: &'a AccountView,
    pub signer_seeds: &'a [Seed<'a>],
}

/// Derives the shared buffer used by the standard SDK delegation flow.
pub fn delegation_buffer_pda(
    owner_program: &Address,
    first_delegated_account: &Address,
) -> Address {
    Address::find_program_address(
        &[DELEGATION_BUFFER_SEED, first_delegated_account.as_ref()],
        owner_program,
    )
    .0
}

/// Delegates one account through the same shared-buffer path used by batches.
pub fn delegate_account(accounts: DelegateAccounts<'_>, entry: DelegateEntry<'_>) -> ProgramResult {
    delegate_accounts(accounts, &mut [entry])
}

/// Delegates several accounts from one contiguous source buffer.
pub fn delegate_accounts(
    mut accounts: DelegateAccounts<'_>,
    entries: &mut [DelegateEntry<'_>],
) -> ProgramResult {
    let first = entries.first().ok_or(ProgramError::InvalidArgument)?;
    if entries.len() > 16 {
        return Err(ProgramError::InvalidArgument);
    }
    if !accounts.payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let (buffer_address, buffer_bump) = Address::find_program_address(
        &[
            DELEGATION_BUFFER_SEED,
            first.delegated_account.address().as_ref(),
        ],
        accounts.owner_program.address(),
    );
    if accounts.source_buffer.address() != &buffer_address {
        return Err(ProgramError::InvalidSeeds);
    }
    let buffer_bump = [buffer_bump];
    let buffer_seeds = [
        Seed::from(DELEGATION_BUFFER_SEED),
        Seed::from(first.delegated_account.address().as_ref()),
        Seed::from(&buffer_bump),
    ];

    let payload_len = entries.iter().try_fold(0usize, |len, entry| {
        len.checked_add(entry.delegated_account.data_len())
    });
    let payload_len = payload_len.ok_or(ProgramError::InvalidArgument)?;
    ensure_source_buffer(&mut accounts, payload_len, &buffer_seeds)?;

    {
        let mut buffer = accounts.source_buffer.try_borrow_mut()?;
        let mut offset = 0usize;
        for entry in entries.iter() {
            let data = entry.delegated_account.try_borrow()?;
            let end = offset
                .checked_add(data.len())
                .ok_or(ProgramError::InvalidArgument)?;
            buffer[offset..end].copy_from_slice(&data);
            offset = end;
        }
    }

    for entry in entries.iter_mut() {
        entry.delegated_account.try_borrow_mut()?.fill(0);
        if !entry.delegated_account.owned_by(&pinocchio_system::ID) {
            unsafe { entry.delegated_account.assign(&pinocchio_system::ID) };
        }
        if !entry.delegated_account.owned_by(&dpi::ID) {
            Assign {
                account: entry.delegated_account,
                owner: &dpi::ID,
            }
            .invoke_signed(&[Signer::from(entry.signer_seeds)])?;
        }
    }

    let mut metas = Vec::with_capacity(7 + 2 * entries.len());
    metas.extend_from_slice(&[
        InstructionAccount::writable_signer(accounts.payer.address()),
        InstructionAccount::readonly(accounts.owner_program.address()),
        InstructionAccount::readonly(accounts.delegation_cluster.address()),
        InstructionAccount::writable(accounts.protocol_fee_vault.address()),
        InstructionAccount::writable(accounts.surplus_vault.address()),
        InstructionAccount::readonly(accounts.source_buffer.address()),
        InstructionAccount::readonly(accounts.system_program.address()),
    ]);
    for entry in entries.iter() {
        metas.push(InstructionAccount::writable_signer(
            entry.delegated_account.address(),
        ));
        metas.push(InstructionAccount::writable(
            entry.delegation_state.address(),
        ));
    }

    let data = [dpi::Instruction::Delegate as u8];
    let instruction = InstructionView {
        program_id: &dpi::ID,
        accounts: &metas,
        data: &data,
    };
    let mut account_infos = Vec::with_capacity(metas.len());
    account_infos.extend_from_slice(&[
        &*accounts.payer,
        accounts.owner_program,
        accounts.delegation_cluster,
        accounts.protocol_fee_vault,
        accounts.surplus_vault,
        &*accounts.source_buffer,
        accounts.system_program,
    ]);
    for entry in entries.iter() {
        account_infos.push(&*entry.delegated_account);
        account_infos.push(entry.delegation_state);
    }
    let signers: Vec<_> = entries
        .iter()
        .map(|entry| Signer::from(entry.signer_seeds))
        .collect();
    invoke_signed_with_bounds::<MAX_DELEGATE_CPI_ACCOUNTS, _>(
        &instruction,
        &account_infos,
        &signers,
    )?;

    close_pda_acc(accounts.payer, accounts.source_buffer)
}

fn ensure_source_buffer(
    accounts: &mut DelegateAccounts<'_>,
    payload_len: usize,
    buffer_seeds: &[Seed<'_>],
) -> ProgramResult {
    if accounts.source_buffer.lamports() == 0 {
        grow_account(
            accounts.owner_program.address(),
            accounts.source_buffer,
            Some(buffer_seeds),
            payload_len,
            accounts.payer,
            accounts.system_program,
        )?;
    } else if !accounts
        .source_buffer
        .owned_by(accounts.owner_program.address())
    {
        return Err(ProgramError::InvalidAccountOwner);
    }

    if accounts.source_buffer.data_len() < payload_len {
        return Err(ProgramError::AccountDataTooSmall);
    }
    if accounts.source_buffer.data_len() > payload_len {
        accounts
            .source_buffer
            .resize(payload_len)
            .map_err(|_| ProgramError::AccountDataTooSmall)?;
    }
    Ok(())
}
