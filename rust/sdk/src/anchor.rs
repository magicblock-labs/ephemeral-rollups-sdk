pub use ephemeral_rollups_sdk_attribute_action::action;
pub use ephemeral_rollups_sdk_attribute_commit::commit;
pub use ephemeral_rollups_sdk_attribute_delegate::delegate;
pub use ephemeral_rollups_sdk_attribute_ephemeral::ephemeral;
#[deprecated(note = "use `magic_accounts` instead")]
pub use ephemeral_rollups_sdk_attribute_ephemeral_accounts::ephemeral_accounts;
pub use ephemeral_rollups_sdk_attribute_ephemeral_accounts::magic_accounts;
#[cfg(feature = "vrf")]
pub use ephemeral_vrf_sdk_vrf_macro::{vrf, vrf_callback};

use anchor_lang;

pub struct DelegationProgram;

impl anchor_lang::Id for DelegationProgram {
    fn id() -> anchor_lang::prelude::Pubkey {
        crate::consts::DELEGATION_PROGRAM_ID.to_bytes().into()
    }
}

pub struct MagicProgram;

impl anchor_lang::Id for MagicProgram {
    fn id() -> anchor_lang::prelude::Pubkey {
        crate::consts::MAGIC_PROGRAM_ID.to_bytes().into()
    }
}

pub struct MagicAccountProgram;

static MAGIC_ACCOUNT_PROGRAM_IDS: [anchor_lang::prelude::Pubkey; 2] = [
    anchor_lang::prelude::Pubkey::new_from_array(
        crate::consts::MAGIC_ACCOUNT_PROGRAM_ID.to_bytes(),
    ),
    anchor_lang::prelude::Pubkey::new_from_array(crate::consts::MAGIC_PROGRAM_ID.to_bytes()),
];

impl anchor_lang::Id for MagicAccountProgram {
    fn id() -> anchor_lang::prelude::Pubkey {
        crate::consts::MAGIC_ACCOUNT_PROGRAM_ID.to_bytes().into()
    }
}

impl anchor_lang::Ids for MagicAccountProgram {
    fn ids() -> &'static [anchor_lang::prelude::Pubkey] {
        &MAGIC_ACCOUNT_PROGRAM_IDS
    }
}

#[cfg(test)]
mod tests {
    use super::MagicAccountProgram;

    #[test]
    fn magic_account_interface_accepts_both_program_ids() {
        let ids = <MagicAccountProgram as anchor_lang::Ids>::ids();

        assert!(ids.contains(&crate::consts::MAGIC_ACCOUNT_PROGRAM_ID.to_bytes().into()));
        assert!(ids.contains(&crate::consts::MAGIC_PROGRAM_ID.to_bytes().into()));
        assert!(!ids.contains(&anchor_lang::prelude::Pubkey::default()));
    }
}

#[cfg(feature = "access-control")]
pub struct PermissionProgram;

#[cfg(feature = "access-control")]
impl anchor_lang::Id for PermissionProgram {
    fn id() -> anchor_lang::prelude::Pubkey {
        crate::consts::PERMISSION_PROGRAM_ID.to_bytes().into()
    }
}

#[cfg(feature = "spl")]
pub struct EsplProgram;

#[cfg(feature = "spl")]
impl anchor_lang::Id for EsplProgram {
    fn id() -> anchor_lang::prelude::Pubkey {
        crate::consts::ESPL_TOKEN_PROGRAM_ID.to_bytes().into()
    }
}
