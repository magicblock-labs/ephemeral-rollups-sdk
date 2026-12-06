use solana_program::{
    account_info::AccountInfo,
    entrypoint::MAX_PERMITTED_DATA_INCREASE,
    instruction::Instruction,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};

/// Returns the number of calls to [`grow_account`] required to reach
/// `target_size` from `current_size`.
pub const fn count_grow_account_calls(current_size: usize, target_size: usize) -> usize {
    target_size
        .saturating_sub(current_size)
        .div_ceil(MAX_PERMITTED_DATA_INCREASE)
}

/// Creates or grows an account by one runtime-permitted step toward
/// `target_size`.
///
/// Pass the complete seeds, including the bump, in `pda_seeds` when
/// `growable` is a PDA of `owner`. Pass `None` for an ordinary account; such an
/// account must sign if the System Program needs to allocate or assign it.
///
/// This helper only manages allocation, ownership, and rent. The calling
/// program remains responsible for deciding whether `growable` is an account
/// that the instruction is allowed to modify.
pub fn grow_account<'a, 'info>(
    owner: &Pubkey,
    growable: &'a AccountInfo<'info>,
    pda_seeds: Option<&[&[u8]]>,
    target_size: usize,
    payer: &'a AccountInfo<'info>,
    system_program: &'a AccountInfo<'info>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    if let Some(seeds) = pda_seeds {
        let address =
            Pubkey::create_program_address(seeds, owner).map_err(|_| ProgramError::InvalidSeeds)?;
        if &address != growable.key {
            return Err(ProgramError::InvalidSeeds);
        }
    }

    let current_size = growable.data_len();
    if growable.owner == owner {
        if current_size >= target_size {
            return Ok(());
        }

        let next_size = current_size
            .checked_add(MAX_PERMITTED_DATA_INCREASE)
            .ok_or(ProgramError::InvalidArgument)?
            .min(target_size);
        top_up_account_rent(growable, next_size, payer, system_program)?;
        return growable.resize(next_size);
    }

    if growable.owner != &solana_system_interface::program::id() || current_size != 0 {
        return Err(ProgramError::InvalidAccountOwner);
    }
    if target_size == 0 {
        return Ok(());
    }
    if pda_seeds.is_none() && !growable.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let next_size = target_size.min(MAX_PERMITTED_DATA_INCREASE);
    let required_lamports = Rent::get()?.minimum_balance(next_size);
    if growable.lamports() == 0 {
        return invoke_with_optional_signer(
            &solana_system_interface::instruction::create_account(
                payer.key,
                growable.key,
                required_lamports,
                next_size as u64,
                owner,
            ),
            &[payer.clone(), growable.clone(), system_program.clone()],
            pda_seeds,
        );
    }

    top_up_account_rent(growable, next_size, payer, system_program)?;
    invoke_with_optional_signer(
        &solana_system_interface::instruction::allocate(growable.key, next_size as u64),
        &[growable.clone(), system_program.clone()],
        pda_seeds,
    )?;
    invoke_with_optional_signer(
        &solana_system_interface::instruction::assign(growable.key, owner),
        &[growable.clone(), system_program.clone()],
        pda_seeds,
    )
}

fn top_up_account_rent<'a, 'info>(
    account: &'a AccountInfo<'info>,
    size: usize,
    payer: &'a AccountInfo<'info>,
    system_program: &'a AccountInfo<'info>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let top_up = Rent::get()?
        .minimum_balance(size)
        .saturating_sub(account.lamports());
    if top_up == 0 {
        return Ok(());
    }

    invoke(
        &solana_system_interface::instruction::transfer(payer.key, account.key, top_up),
        &[payer.clone(), account.clone(), system_program.clone()],
    )
}

fn invoke_with_optional_signer(
    instruction: &Instruction,
    accounts: &[AccountInfo<'_>],
    pda_seeds: Option<&[&[u8]]>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    if let Some(seeds) = pda_seeds {
        invoke_signed(instruction, accounts, &[seeds])
    } else {
        invoke(instruction, accounts)
    }
}

/// Creates a new pda
#[inline(always)]
pub fn create_pda<'a, 'info>(
    target_account: &'a solana_program::account_info::AccountInfo<'info>,
    owner: &solana_program::pubkey::Pubkey,
    space: usize,
    pda_seeds: &[&[&[u8]]],
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
    payer: &'a solana_program::account_info::AccountInfo<'info>,
    rent_exempt: bool,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    let rent = Rent::get()?;
    if target_account.lamports().eq(&0) {
        let lamports = if rent_exempt {
            rent.minimum_balance(space)
        } else {
            0
        };
        // If balance is zero, create account
        invoke_signed(
            &solana_system_interface::instruction::create_account(
                payer.key,
                target_account.key,
                lamports,
                space as u64,
                owner,
            ),
            &[
                payer.clone(),
                target_account.clone(),
                system_program.clone(),
            ],
            pda_seeds,
        )?;
    } else {
        // Otherwise, if balance is nonzero:
        // 1) transfer sufficient lamports for rent exemption
        if rent_exempt {
            let rent_exempt_balance = rent
                .minimum_balance(space)
                .saturating_sub(target_account.lamports());
            if rent_exempt_balance.gt(&0) {
                invoke(
                    &solana_system_interface::instruction::transfer(
                        payer.key,
                        target_account.key,
                        rent_exempt_balance,
                    ),
                    &[
                        payer.as_ref().clone(),
                        target_account.as_ref().clone(),
                        system_program.as_ref().clone(),
                    ],
                )?;
            }
        }

        // 2) allocate space for the account
        invoke_signed(
            &solana_system_interface::instruction::allocate(target_account.key, space as u64),
            &[
                target_account.as_ref().clone(),
                system_program.as_ref().clone(),
            ],
            pda_seeds,
        )?;

        // 3) assign our program as the owner
        invoke_signed(
            &solana_system_interface::instruction::assign(target_account.key, owner),
            &[
                target_account.as_ref().clone(),
                system_program.as_ref().clone(),
            ],
            pda_seeds,
        )?;
    }

    Ok(())
}

/// Close PDA
#[inline(always)]
pub fn close_pda<'a, 'info>(
    target_account: &'a solana_program::account_info::AccountInfo<'info>,
    destination: &'a solana_program::account_info::AccountInfo<'info>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    // Transfer tokens from the account to the destination.
    let dest_starting_lamports = destination.lamports();
    **destination.lamports.borrow_mut() = dest_starting_lamports
        .checked_add(target_account.lamports())
        .unwrap();
    **target_account.lamports.borrow_mut() = 0;

    target_account.assign(&solana_system_interface::program::id());

    target_account.resize(0)
}

/// Close PDA with transfer
#[inline(always)]
pub fn close_pda_with_system_transfer<'a, 'info>(
    target_account: &'a solana_program::account_info::AccountInfo<'info>,
    seeds: &[&[&[u8]]],
    destination: &'a solana_program::account_info::AccountInfo<'info>,
    system_program: &'a solana_program::account_info::AccountInfo<'info>,
) -> solana_program::entrypoint_deprecated::ProgramResult {
    target_account.resize(0)?;

    target_account.assign(&solana_system_interface::program::id());
    if target_account.lamports() > 0 {
        let transfer_instruction = solana_system_interface::instruction::transfer(
            target_account.key,
            destination.key,
            target_account.lamports(),
        );
        solana_program::program::invoke_signed(
            &transfer_instruction,
            &[
                target_account.clone(),
                destination.clone(),
                system_program.clone(),
            ],
            seeds,
        )?;
    }

    Ok(())
}

/// Seeds with bump
#[inline(always)]
pub fn seeds_with_bump<'a>(seeds: &'a [&'a [u8]], bump: &'a [u8]) -> Vec<&'a [u8]> {
    let mut v = Vec::from(seeds);
    v.push(bump);
    v
}
