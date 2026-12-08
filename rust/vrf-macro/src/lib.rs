use proc_macro::TokenStream;
use proc_macro2::TokenStream as TokenStream2;
use quote::quote;
use syn::{parse_macro_input, ItemStruct};

/// Resolve the base path to the VRF SDK that generated code references.
///
/// The macro is exported by both SDK crates. The rollups SDK enables the
/// `ephemeral-rollups-sdk` feature so generated code resolves through its VRF re-export;
/// standalone VRF SDK consumers use the canonical `ephemeral_vrf_sdk` path.
fn vrf_sdk_path() -> TokenStream2 {
    if cfg!(feature = "ephemeral-rollups-sdk") {
        quote!(::ephemeral_rollups_sdk::vrf)
    } else {
        quote!(::ephemeral_vrf_sdk)
    }
}

#[proc_macro_attribute]
pub fn vrf(_attr: TokenStream, item: TokenStream) -> TokenStream {
    let input = parse_macro_input!(item as ItemStruct);

    let vrf = vrf_sdk_path();
    let unchecked_account = generated_unchecked_account_type();
    let struct_name = &input.ident;
    let fields = &input.fields;
    let original_attrs = &input.attrs;
    let mut new_fields = Vec::new();
    let mut has_program_identity = false;
    let mut has_slot_hashes = false;
    let mut has_vrf_program = false;
    let mut has_system_program = false;
    let mut has_oracle_queue = false;

    for field in fields.iter() {
        let field_attrs = field.attrs.clone();

        let field_name = match &field.ident {
            Some(name) => name,
            None => {
                return syn::Error::new_spanned(
                    field,
                    "Unnamed fields are not supported in this macro",
                )
                .to_compile_error()
                .into();
            }
        };

        let field_type = &field.ty;
        new_fields.push(quote! {
            #(#field_attrs)*
            pub #field_name: #field_type,
        });

        // Check for existing required fields
        if field_name.eq("program_identity") {
            has_program_identity = true;
        }
        if field_name.eq("vrf_program") {
            has_vrf_program = true;
        }
        if field_name.eq("slot_hashes") {
            has_slot_hashes = true;
        }
        if field_name.eq("system_program") {
            has_system_program = true;
        }
        if field_name.eq("oracle_queue") {
            has_oracle_queue = true;
        }
    }

    // `oracle_queue` is caller-provided (its address is the user's chosen queue, so the macro
    // cannot inject it) but is required by `invoke_signed_vrf`. Fail with a clear diagnostic
    // instead of a confusing "no field `oracle_queue`" error from the generated impl.
    if !has_oracle_queue {
        return syn::Error::new_spanned(
            struct_name,
            "`#[vrf]` requires an `oracle_queue` account field, used by `invoke_signed_vrf`",
        )
        .to_compile_error()
        .into();
    }

    // Add missing required fields
    if !has_program_identity {
        new_fields.push(quote! {
            /// CHECK: Used to verify the identity of the program
            #[account(seeds = [b"identity"], bump)]
            pub program_identity: #unchecked_account,
        });
    }
    if !has_vrf_program {
        new_fields.push(quote! {
            pub vrf_program: Program<'info, #vrf::anchor::VrfProgram>,
        });
    }
    if !has_slot_hashes {
        new_fields.push(quote! {
            /// CHECK: Slot hashes sysvar
            #[account(address = #vrf::compat::slot_hashes::ID)]
            pub slot_hashes: #unchecked_account,
        });
    }
    if !has_system_program {
        new_fields.push(quote! {
            pub system_program: Program<'info, System>,
        });
    }

    // Generate the new struct definition
    let expanded = quote! {
        #(#original_attrs)*
        pub struct #struct_name<'info> {
            #(#new_fields)*
        }

        impl<'info> #struct_name<'info> {
            fn invoke_signed_vrf<'a>(&self, payer: &'a AccountInfo<'info>, ix: &#vrf::compat::Instruction) -> #vrf::compat::anchor_lang::solana_program::entrypoint::ProgramResult {
                const PROGRAM_IDENTITY: ([u8; 32], u8) = #vrf::consts::program_identity_pda(&crate::ID);
                // `#[vrf]` issues scoped randomness requests by default: the fulfillment signs
                // the callback with the per-program scoped identity PDA, which the callback
                // validates (see `#[vrf_callback]`). Map any legacy request discriminator to its
                // scoped equivalent (3/11 -> 11 high priority, else -> 10).
                let mut ix = ix.clone();
                if let Some(disc) = ix.data.first_mut() {
                    *disc = if *disc == 3 || *disc == 11 { 11 } else { 10 };
                }
                #vrf::compat::anchor_lang::solana_program::program::invoke_signed(
                    &ix,
                    &[
                        payer.clone(),
                        self.program_identity.to_account_info(),
                        self.oracle_queue.to_account_info(),
                        self.system_program.to_account_info(),
                        self.slot_hashes.to_account_info(),
                    ],
                    &[&[#vrf::consts::IDENTITY, &[PROGRAM_IDENTITY.1]]],
                )
            }
        }
    };

    TokenStream::from(expanded)
}

/// Attribute macro for a callback (consume) `#[derive(Accounts)]` struct.
///
/// Injects a `vrf_program_identity: Signer<'info>` constrained to the scoped per-program VRF
/// identity PDA (`scoped_vrf_identity_const(&crate::ID)`), derived at compile time. This is the
/// default way to authenticate the VRF program in a callback; the identity is bound to this
/// program. The legacy global-identity check (`address = VRF_PROGRAM_IDENTITY`) is deprecated.
///
/// If the struct already declares `vrf_program_identity`, the macro leaves it untouched and the
/// caller is responsible for enforcing `Signer` and the `address` constraint.
///
/// Place `#[vrf_callback]` ABOVE `#[derive(Accounts)]`.
#[proc_macro_attribute]
pub fn vrf_callback(_attr: TokenStream, item: TokenStream) -> TokenStream {
    let input = parse_macro_input!(item as ItemStruct);
    expand_vrf_callback(&input)
        .unwrap_or_else(|err| err.to_compile_error())
        .into()
}

fn expand_vrf_callback(input: &ItemStruct) -> syn::Result<TokenStream2> {
    let vrf = vrf_sdk_path();
    let struct_name = &input.ident;
    let original_attrs = &input.attrs;

    let mut new_fields = Vec::new();
    let mut has_identity = false;
    for field in input.fields.iter() {
        let field_attrs = &field.attrs;
        let field_name = field
            .ident
            .as_ref()
            .ok_or_else(|| syn::Error::new_spanned(field, "Unnamed fields are not supported"))?;
        let field_type = &field.ty;
        new_fields.push(quote! {
            #(#field_attrs)*
            pub #field_name: #field_type,
        });
        if field_name.eq("vrf_program_identity") {
            has_identity = true;
        }
    }

    // A `const fn` is only *allowed* to run at compile time; called from the `address`
    // constraint it runs on-chain, on every callback, and deriving a PDA in software costs more
    // compute units than the oracle grants a callback. Deriving the identity in a `const` item
    // makes the compiler do the work, leaving a 32-byte comparison at runtime.
    let identity_const = if has_identity {
        None
    } else {
        new_fields.insert(
            0,
            quote! {
                /// Scoped VRF identity PDA, bound to this program. Its presence as a signer proves
                /// the callback was issued by the VRF program for this program.
                #[account(address = #struct_name::__VRF_PROGRAM_IDENTITY)]
                pub vrf_program_identity: Signer<'info>,
            },
        );
        Some(quote! {
            impl<'info> #struct_name<'info> {
                #[doc(hidden)]
                const __VRF_PROGRAM_IDENTITY: Pubkey = Pubkey::new_from_array(
                    #vrf::consts::scoped_vrf_identity_const(&crate::ID).0,
                );
            }
        })
    };

    Ok(quote! {
        #(#original_attrs)*
        pub struct #struct_name<'info> {
            #(#new_fields)*
        }

        #identity_const
    })
}

fn generated_unchecked_account_type() -> proc_macro2::TokenStream {
    if cfg!(feature = "backward-compat") {
        quote! { AccountInfo<'info> }
    } else {
        quote! { UncheckedAccount<'info> }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use syn::{parse::ParseStream, parse_quote, Expr, ImplItem, Item, Token};

    /// The expression of the `address = ...` constraint on `vrf_program_identity`.
    fn identity_address(item: &ItemStruct) -> Expr {
        let field = item
            .fields
            .iter()
            .find(|field| field.ident.as_ref().unwrap() == "vrf_program_identity")
            .expect("vrf_program_identity is injected");
        let account = field
            .attrs
            .iter()
            .find(|attr| attr.path.is_ident("account"))
            .expect("vrf_program_identity carries an #[account(..)] constraint");
        account
            .parse_args_with(|input: ParseStream| {
                let name: syn::Ident = input.parse()?;
                assert_eq!(name, "address");
                input.parse::<Token![=]>()?;
                input.parse::<Expr>()
            })
            .unwrap()
    }

    /// Regression test for callbacks exhausting the oracle's compute budget: the injected
    /// identity must be compared against a `const` item, never derived by a call that the
    /// compiler is free to leave for runtime.
    #[test]
    fn injected_identity_is_derived_in_a_const_item() {
        let expanded = expand_vrf_callback(&parse_quote! {
            #[derive(Accounts)]
            pub struct Consume<'info> {
                pub player: UncheckedAccount<'info>,
            }
        })
        .unwrap();
        let file: syn::File = syn::parse2(expanded).unwrap();

        let item = file
            .items
            .iter()
            .find_map(|item| match item {
                Item::Struct(item) => Some(item),
                _ => None,
            })
            .unwrap();
        let first_field = item
            .fields
            .iter()
            .next()
            .expect("vrf_program_identity is injected at index 0");
        assert_eq!(first_field.ident.as_ref().unwrap(), "vrf_program_identity");
        let first_ty = &first_field.ty;
        assert_eq!(
            quote!(#first_ty).to_string(),
            quote!(Signer<'info>).to_string()
        );

        let address = match identity_address(item) {
            Expr::Path(address) => address.path,
            other => panic!("`address` must name a const, got `{}`", quote!(#other)),
        };
        assert_eq!(address.segments.len(), 2);
        assert_eq!(address.segments[0].ident, "Consume");
        let const_name = &address.segments[1].ident;

        let expected_self_ty = quote!(Consume<'info>).to_string();
        let derives_identity = file.items.iter().any(|item| match item {
            Item::Impl(item) => {
                let self_ty = &item.self_ty;
                quote!(#self_ty).to_string() == expected_self_ty
                    && item.items.iter().any(|item| match item {
                        ImplItem::Const(item) => {
                            item.ident == *const_name
                                && quote!(#item)
                                    .to_string()
                                    .contains("scoped_vrf_identity_const")
                        }
                        _ => false,
                    })
            }
            _ => false,
        });
        assert!(
            derives_identity,
            "`{const_name}` must be an associated const on `Consume<'info>` deriving the scoped identity"
        );
    }

    #[test]
    fn unnamed_fields_are_rejected() {
        let err = expand_vrf_callback(&parse_quote! {
            #[derive(Accounts)]
            pub struct Consume<'info>(Signer<'info>);
        })
        .unwrap_err();
        assert!(err.to_string().contains("Unnamed fields"));
    }

    #[test]
    fn user_declared_identity_is_left_untouched() {
        let expanded = expand_vrf_callback(&parse_quote! {
            #[derive(Accounts)]
            pub struct Consume<'info> {
                #[account(address = MY_IDENTITY)]
                pub vrf_program_identity: Signer<'info>,
            }
        })
        .unwrap();
        let file: syn::File = syn::parse2(expanded).unwrap();

        assert_eq!(file.items.len(), 1, "no const is emitted");
        let item = match &file.items[0] {
            Item::Struct(item) => item,
            _ => unreachable!(),
        };
        assert_eq!(item.fields.len(), 1);
        let address = identity_address(item);
        assert_eq!(quote!(#address).to_string(), "MY_IDENTITY");
    }
}
