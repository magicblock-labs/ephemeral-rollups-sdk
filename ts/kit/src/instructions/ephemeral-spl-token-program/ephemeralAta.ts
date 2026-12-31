import {
  Address,
  Instruction,
  AccountRole,
  getAddressEncoder,
  getProgramDerivedAddress,
  getAddressDecoder,
  getU64Encoder,
  getU64Decoder,
  getStructEncoder,
  getStructDecoder,
  combineCodec,
  Encoder,
  Decoder,
  Codec,
  AccountInfoWithBase64EncodedData,
  AccountInfoBase,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  DELEGATION_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  MAGIC_PROGRAM_ID,
  PERMISSION_PROGRAM_ID,
  EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../constants";
import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationRecordPdaFromDelegatedAccount,
  delegationMetadataPdaFromDelegatedAccount,
  permissionPdaFromAccount,
} from "../../pda";
import {
  depositAndQueueTransferIx,
  deriveQueueVaultAta,
  deriveTransferQueue,
  initTransferQueueIx,
} from "./transferQueue";
import { encryptEd25519Recipient } from "./crypto";
import {
  encodeLengthPrefixedBytes,
  packPrivateTransferSuffix,
  u32leBuffer,
  u64leBuffer,
} from "./wire";

const U64_ENCODER = getU64Encoder();
/**
 * Derive the Associated Token Account for a given mint/owner pair.
 * Mirrors the behavior of @solana/spl-token's getAssociatedTokenAddressSync.
 * @param mint - The mint account address
 * @param owner - The owner account address
 * @param allowOwnerOffCurve - Whether to allow off-curve owner (for PDAs)
 * @returns The Associated Token Account address
 */
async function getAssociatedTokenAddressSync(
  mint: Address,
  owner: Address,
  allowOwnerOffCurve: boolean = true,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Address> {
  const addressEncoder = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ID,
    seeds: [
      addressEncoder.encode(owner),
      addressEncoder.encode(tokenProgram),
      addressEncoder.encode(mint),
    ],
  });
  return ata;
}

function createTransferInstruction(
  source: Address,
  destination: Address,
  owner: Address,
  amount: bigint,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  return {
    accounts: [
      { address: source, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
    ],
    data: encodeAmountInstructionData(3, amount),
    programAddress: tokenProgram,
  };
}
// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * Ephemeral ATA
 */
export interface EphemeralAta {
  /// The owner of the eata
  owner: Address;
  /// The mint associated with this account
  mint: Address;
  /// The amount of tokens this account holds.
  amount: bigint;
}

/**
 * Get encoder for Ephemeral ATA
 */
export function getEphemeralAtaEncoder(): Encoder<EphemeralAta> {
  return getStructEncoder([
    ["owner", getAddressEncoder()],
    ["mint", getAddressEncoder()],
    ["amount", getU64Encoder()],
  ]);
}

/**
 * Get decoder for Ephemeral ATA
 */
export function getEphemeralAtaDecoder(): Decoder<EphemeralAta> {
  return getStructDecoder([
    ["owner", getAddressDecoder()],
    ["mint", getAddressDecoder()],
    ["amount", getU64Decoder()],
  ]);
}

/**
 * Get codec for Ephemeral ATA
 */
export function getEphemeralAtaCodec(): Codec<EphemeralAta> {
  return combineCodec(getEphemeralAtaEncoder(), getEphemeralAtaDecoder());
}

/**
 * Decode ephemeral ATA from account data
 * @param account - The account info with base64 encoded data
 * @returns The decoded ephemeral ATA
 */
export function decodeEphemeralAta(
  account: AccountInfoBase & AccountInfoWithBase64EncodedData,
): EphemeralAta {
  const codec = getEphemeralAtaCodec();
  return codec.decode(Buffer.from(account.data[0], "base64"));
}

/**
 * Global Vault
 */
export interface GlobalVault {
  /// The mint associated with this vault
  mint: Address;
}

/**
 * Get encoder for Global Vault
 */
export function getGlobalVaultEncoder(): Encoder<GlobalVault> {
  return getStructEncoder([["mint", getAddressEncoder()]]);
}

/**
 * Get decoder for Global Vault
 */
export function getGlobalVaultDecoder(): Decoder<GlobalVault> {
  return getStructDecoder([["mint", getAddressDecoder()]]);
}

/**
 * Get codec for Global Vault
 */
export function getGlobalVaultCodec(): Codec<GlobalVault> {
  return combineCodec(getGlobalVaultEncoder(), getGlobalVaultDecoder());
}

/**
 * Decode global vault from account data
 * @param account - The account info with base64 encoded data
 * @returns The decoded global vault
 */
export function decodeGlobalVault(
  account: AccountInfoBase & AccountInfoWithBase64EncodedData,
): GlobalVault {
  const codec = getGlobalVaultCodec();
  return codec.decode(Buffer.from(account.data[0], "base64"));
}

// ---------------------------------------------------------------------------
// PDA derivation helpers
// ---------------------------------------------------------------------------

/**
 * Derive ephemeral ATA
 * @param owner - The owner account
 * @param mint - The mint account
 * @returns The ephemeral ATA account and bump
 */
export async function deriveEphemeralAta(
  owner: Address,
  mint: Address,
): Promise<[Address, number]> {
  const addressEncoder = getAddressEncoder();
  const [ata, bump] = await getProgramDerivedAddress({
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    seeds: [addressEncoder.encode(owner), addressEncoder.encode(mint)],
  });
  return [ata, bump];
}

/**
 * Derive vault
 * @param mint - The mint account
 * @returns The vault account and bump
 */
export async function deriveVault(mint: Address): Promise<[Address, number]> {
  const addressEncoder = getAddressEncoder();
  const [vault, bump] = await getProgramDerivedAddress({
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    seeds: [addressEncoder.encode(mint)],
  });
  return [vault, bump];
}

/**
 * Derive global rent PDA
 * @returns The rent PDA account and bump
 */
export async function deriveRentPda(): Promise<[Address, number]> {
  const [rentPda, bump] = await getProgramDerivedAddress({
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    seeds: [new Uint8Array([114, 101, 110, 116])],
  });
  return [rentPda, bump];
}

/**
 * Derive delegated lamports PDA
 * @param payer - The payer account
 * @param destination - The destination delegated account
 * @param salt - User-provided 32-byte salt
 * @returns The delegated lamports PDA and bump
 */
export async function deriveLamportsPda(
  payer: Address,
  destination: Address,
  salt: Uint8Array,
): Promise<[Address, number]> {
  if (salt.length !== 32) {
    throw new Error("salt must be exactly 32 bytes");
  }

  const addressEncoder = getAddressEncoder();
  const [lamportsPda, bump] = await getProgramDerivedAddress({
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    seeds: [
      Buffer.from("lamports"),
      addressEncoder.encode(payer),
      addressEncoder.encode(destination),
      Buffer.from(salt),
    ],
  });
  return [lamportsPda, bump];
}

/**
 * Derive vault ATA
 * @param mint - The mint account
 * @param vault - The vault account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The vault ATA account
 */
export async function deriveVaultAta(
  mint: Address,
  vault: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Address> {
  return getAssociatedTokenAddressSync(mint, vault, true, tokenProgram);
}

/**
 * Derive shuttle metadata PDA
 * @param owner - The owner account
 * @param mint - The mint account
 * @param shuttleId - The shuttle id (u32)
 * @returns The shuttle metadata account and bump
 */
export async function deriveShuttleEphemeralAta(
  owner: Address,
  mint: Address,
  shuttleId: number,
): Promise<[Address, number]> {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }

  const shuttleIdSeed = new Uint8Array(4);
  new DataView(shuttleIdSeed.buffer).setUint32(0, shuttleId, true);

  const addressEncoder = getAddressEncoder();
  const [shuttle, bump] = await getProgramDerivedAddress({
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    seeds: [
      addressEncoder.encode(owner),
      addressEncoder.encode(mint),
      shuttleIdSeed,
    ],
  });
  return [shuttle, bump];
}

/**
 * Derive shuttle EATA PDA
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param mint - The mint account
 * @returns The shuttle EATA account and bump
 */
export async function deriveShuttleAta(
  shuttleEphemeralAta: Address,
  mint: Address,
): Promise<[Address, number]> {
  const addressEncoder = getAddressEncoder();
  const [shuttleAta, bump] = await getProgramDerivedAddress({
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    seeds: [
      addressEncoder.encode(shuttleEphemeralAta),
      addressEncoder.encode(mint),
    ],
  });
  return [shuttleAta, bump];
}

/**
 * Derive shuttle wallet ATA
 * @param mint - The mint account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The shuttle wallet ATA account
 */
export async function deriveShuttleWalletAta(
  mint: Address,
  shuttleEphemeralAta: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Address> {
  return getAssociatedTokenAddressSync(
    mint,
    shuttleEphemeralAta,
    true,
    tokenProgram,
  );
}

// ---------------------------------------------------------------------------
// Instruction builders
// ---------------------------------------------------------------------------

/**
 * Init ephemeral ATA
 * @param ephemeralAta - The ephemeral ATA account
 * @param owner - The owner account
 * @param mint - The mint account
 * @param payer - The payer account
 * @returns The init ephemeral ATA instruction
 */
export function initEphemeralAtaIx(
  ephemeralAta: Address,
  owner: Address,
  mint: Address,
  payer: Address,
): Instruction {
  return {
    accounts: [
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([0]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Init vault ATA
 * @param payer - The payer account
 * @param vaultAta - The vault ATA account
 * @param vault - The vault account
 * @param mint - The mint account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The init vault ATA instruction
 */
export function initVaultAtaIx(
  payer: Address,
  vaultAta: Address,
  vault: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  // This is a simplified implementation that would normally use SPL token's
  // createAssociatedTokenAccountIdempotentInstruction
  // For Kit, we create it manually with the same structure
  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: vaultAta, role: AccountRole.WRITABLE },
      { address: vault, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([1]),
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ID,
  };
}

/**
 * Init vault account
 * @param vault - The vault account
 * @param mint - The mint account
 * @param payer - The payer account
 * @param vaultEphemeralAta - The vault ephemeral ATA account
 * @param vaultAta - The vault ATA account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The init vault account instruction
 */
export function initVaultIx(
  vault: Address,
  mint: Address,
  payer: Address,
  vaultEphemeralAta: Address,
  vaultAta: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  return {
    accounts: [
      { address: vault, role: AccountRole.WRITABLE },
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: mint, role: AccountRole.READONLY },
      { address: vaultEphemeralAta, role: AccountRole.WRITABLE },
      { address: vaultAta, role: AccountRole.WRITABLE },
      { address: tokenProgram, role: AccountRole.READONLY },
      {
        address: ASSOCIATED_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([1]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Init global rent PDA
 * @param payer - The payer account
 * @param rentPda - The rent PDA account
 * @returns The init rent PDA instruction
 */
export function initRentPdaIx(payer: Address, rentPda: Address): Instruction {
  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentPda, role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([23]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Transfer tokens to vault
 * @param ephemeralAta - The ephemeral ATA account
 * @param vault - The vault account
 * @param mint - The mint account
 * @param sourceAta - The source ATA account
 * @param vaultAta - The vault ATA account
 * @param owner - The owner account
 * @param amount - The amount of tokens to transfer
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The transfer tokens to vault instruction
 */
export function transferToVaultIx(
  ephemeralAta: Address,
  vault: Address,
  mint: Address,
  sourceAta: Address,
  vaultAta: Address,
  owner: Address,
  amount: bigint,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  return {
    accounts: [
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: vault, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: sourceAta, role: AccountRole.WRITABLE },
      { address: vaultAta, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: encodeAmountInstructionData(2, amount),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Delegate instruction
 * @param payer - The payer account
 * @param ephemeralAta - The ephemeral ATA account
 * @param validator - The validator account
 * @returns The delegate instruction
 */
export async function delegateIx(
  payer: Address,
  ephemeralAta: Address,
  validator?: Address,
): Promise<Instruction> {
  const delegateBuffer =
    await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
      ephemeralAta,
      EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    );
  const delegationRecord =
    await delegationRecordPdaFromDelegatedAccount(ephemeralAta);
  const delegationMetadata =
    await delegationMetadataPdaFromDelegatedAccount(ephemeralAta);

  const encoder = getAddressEncoder();
  let data: Uint8Array;
  if (validator) {
    data = new Uint8Array(33);
    data[0] = 4;
    const validatorBytes = encoder.encode(validator);
    data.set(validatorBytes, 1);
  } else {
    data = new Uint8Array(1);
    data[0] = 4;
  }

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
      { address: delegateBuffer, role: AccountRole.WRITABLE },
      { address: delegationRecord, role: AccountRole.WRITABLE },
      { address: delegationMetadata, role: AccountRole.WRITABLE },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Initialize shuttle ephemeral ATA + wallet ATA
 * @param payer - The payer account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param shuttleWalletAta - The shuttle wallet ATA account
 * @param owner - The owner account
 * @param mint - The mint account
 * @param shuttleId - The shuttle id (u32)
 * @param bump - The shuttle metadata bump
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The initialize shuttle instruction
 */
export function initShuttleEphemeralAtaIx(
  payer: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  shuttleWalletAta: Address,
  owner: Address,
  mint: Address,
  shuttleId: number,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }

  const data = new Uint8Array(5);
  data[0] = 11;
  new DataView(data.buffer).setUint32(1, shuttleId, true);

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: shuttleEphemeralAta, role: AccountRole.WRITABLE },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
      {
        address: ASSOCIATED_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Delegate shuttle ephemeral ATA
 * @param payer - The payer account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param bump - The shuttle EATA bump
 * @param validator - Optional validator address
 * @returns The delegate shuttle instruction
 */
export async function delegateShuttleEphemeralAtaIx(
  payer: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  validator?: Address,
): Promise<Instruction> {
  const delegateBuffer =
    await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
      shuttleAta,
      EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    );
  const delegationRecord =
    await delegationRecordPdaFromDelegatedAccount(shuttleAta);
  const delegationMetadata =
    await delegationMetadataPdaFromDelegatedAccount(shuttleAta);

  const addressEncoder = getAddressEncoder();
  let data: Uint8Array;
  if (validator) {
    data = new Uint8Array(33);
    data[0] = 13;
    data.set(addressEncoder.encode(validator), 1);
  } else {
    data = new Uint8Array(1);
    data[0] = 13;
  }

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: shuttleEphemeralAta, role: AccountRole.READONLY },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
      { address: delegateBuffer, role: AccountRole.WRITABLE },
      { address: delegationRecord, role: AccountRole.WRITABLE },
      { address: delegationMetadata, role: AccountRole.WRITABLE },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Initialize shuttle metadata/EATA/wallet ATA, deposit into the shuttle EATA,
 * then delegate it with implicit merge and cleanup.
 * @param payer - The payer account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param owner - The shuttle owner signer and deposit authority
 * @param sourceAta - The owner source token account
 * @param destinationAta - The destination token account for the merge
 * @param shuttleWalletAta - The shuttle wallet ATA account
 * @param mint - The mint account
 * @param shuttleId - The shuttle id (u32)
 * @param bump - The shuttle metadata bump
 * @param amount - The amount to deposit before delegation
 * @param validator - Optional validator address
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The setup+delegate shuttle-with-merge instruction
 */
export async function setupAndDelegateShuttleEphemeralAtaWithMergeIx(
  payer: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  owner: Address,
  sourceAta: Address,
  destinationAta: Address,
  shuttleWalletAta: Address,
  mint: Address,
  shuttleId: number,
  amount: bigint,
  validator?: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }

  const [rentPda] = await deriveRentPda();
  const [vault] = await deriveVault(mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const delegateBuffer =
    await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
      shuttleAta,
      EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    );
  const delegationRecord =
    await delegationRecordPdaFromDelegatedAccount(shuttleAta);
  const delegationMetadata =
    await delegationMetadataPdaFromDelegatedAccount(shuttleAta);

  const addressEncoder = getAddressEncoder();
  const data = new Uint8Array(validator ? 45 : 13);
  const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength);
  data[0] = 24;
  dataView.setUint32(1, shuttleId, true);
  dataView.setBigUint64(5, amount, true);
  if (validator) {
    data.set(addressEncoder.encode(validator), 13);
  }

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentPda, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.WRITABLE },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
      { address: delegateBuffer, role: AccountRole.WRITABLE },
      { address: delegationRecord, role: AccountRole.WRITABLE },
      { address: delegationMetadata, role: AccountRole.WRITABLE },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      {
        address: ASSOCIATED_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: destinationAta, role: AccountRole.WRITABLE },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
      { address: vault, role: AccountRole.READONLY },
      { address: sourceAta, role: AccountRole.WRITABLE },
      { address: vaultAta, role: AccountRole.WRITABLE },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Initialize shuttle metadata/EATA/wallet ATA, deposit into the shuttle EATA,
 * delegate it, then queue a private transfer as a third post-delegation action.
 * The destination owner is only carried inside the encrypted post-delegation action
 * and is not passed as a cleartext account to this outer instruction.
 * @param payer - The payer account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param owner - The shuttle owner signer and deposit authority
 * @param sourceAta - The owner source token account
 * @param destinationOwner - The destination owner for the delayed private transfer
 * @param shuttleWalletAta - The shuttle wallet ATA account
 * @param mint - The mint account
 * @param shuttleId - The shuttle id (u32)
 * @param bump - The shuttle metadata bump
 * @param amount - The amount to deposit before delegation
 * @param minDelayMs - Minimum transfer delay in milliseconds
 * @param maxDelayMs - Maximum transfer delay in milliseconds
 * @param split - Number of queued transfer splits
 * @param validator - Optional validator address
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The setup+delegate shuttle-with-merge-and-private-transfer instruction
 */
export async function depositAndDelegateShuttleEphemeralAtaWithMergeAndPrivateTransferIx(
  payer: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  owner: Address,
  sourceAta: Address,
  destinationOwner: Address,
  shuttleWalletAta: Address,
  mint: Address,
  shuttleId: number,
  amount: bigint,
  minDelayMs: bigint,
  maxDelayMs: bigint,
  split: number,
  validator?: Address,
  clientRefId?: bigint,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }
  if (
    amount < 0n ||
    minDelayMs < 0n ||
    maxDelayMs < 0n ||
    (clientRefId !== undefined && clientRefId < 0n)
  ) {
    throw new Error("amount, delays, and clientRefId must be non-negative");
  }
  if (maxDelayMs < minDelayMs) {
    throw new Error("maxDelayMs must be greater than or equal to minDelayMs");
  }
  if (validator == null) {
    throw new Error("validator is required for encrypted private transfers");
  }
  if (!Number.isInteger(split) || split <= 0 || split > 0xffff_ffff) {
    throw new Error("split must fit in u32 and be positive");
  }

  const [rentPda] = await deriveRentPda();
  const [vault] = await deriveVault(mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const [queue] = await deriveTransferQueue(mint, validator);
  const delegateBuffer =
    await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
      shuttleAta,
      EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    );
  const delegationRecord =
    await delegationRecordPdaFromDelegatedAccount(shuttleAta);
  const delegationMetadata =
    await delegationMetadataPdaFromDelegatedAccount(shuttleAta);

  const addressEncoder = getAddressEncoder();
  const encryptedDestination = encryptEd25519Recipient(
    new Uint8Array(addressEncoder.encode(destinationOwner)),
    validator,
  );
  const encryptedSuffix = encryptEd25519Recipient(
    packPrivateTransferSuffix(minDelayMs, maxDelayMs, split, clientRefId),
    validator,
  );
  const data = Buffer.concat([
    Buffer.from([25]),
    u32leBuffer(shuttleId),
    u64leBuffer(amount),
    encodeLengthPrefixedBytes(new Uint8Array(addressEncoder.encode(validator))),
    encodeLengthPrefixedBytes(encryptedDestination),
    encodeLengthPrefixedBytes(encryptedSuffix),
  ]);

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentPda, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.WRITABLE },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
      { address: delegateBuffer, role: AccountRole.WRITABLE },
      { address: delegationRecord, role: AccountRole.WRITABLE },
      { address: delegationMetadata, role: AccountRole.WRITABLE },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      {
        address: ASSOCIATED_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
      { address: vault, role: AccountRole.READONLY },
      { address: sourceAta, role: AccountRole.WRITABLE },
      { address: vaultAta, role: AccountRole.WRITABLE },
      { address: queue, role: AccountRole.WRITABLE },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Private base->ephemeral transfer with an encrypted destination (instruction 34).
 *
 * Initialize shuttle metadata/EATA/wallet ATA, deposit into the shuttle EATA,
 * then delegate it with post-delegation actions that, on the ER, create the
 * destination's Magic ATA + ephemeral EATA permission and merge the
 * shuttle balance into it. The destination owner and ATA are carried only as
 * ciphertexts encrypted to the validator key and never appear in cleartext on
 * the base layer; the EATA and permission PDA are not transmitted at all, but
 * re-derived on the ER from the decrypted owner.
 *
 * Requires the validator to support Magic ATA materialization.
 */
export async function depositAndDelegateShuttleWithMergeToEncryptedDestinationIx(
  payer: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  owner: Address,
  sourceAta: Address,
  destinationOwner: Address,
  shuttleWalletAta: Address,
  mint: Address,
  shuttleId: number,
  amount: bigint,
  validator?: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }
  if (amount <= 0n) {
    throw new Error("amount must be positive");
  }
  if (validator == null) {
    throw new Error("validator is required for encrypted private transfers");
  }

  const [rentPda] = await deriveRentPda();
  const [vault] = await deriveVault(mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const destinationAta = await getAssociatedTokenAddressSync(
    mint,
    destinationOwner,
    true,
    tokenProgram,
  );
  const delegateBuffer =
    await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
      shuttleAta,
      EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    );
  const delegationRecord =
    await delegationRecordPdaFromDelegatedAccount(shuttleAta);
  const delegationMetadata =
    await delegationMetadataPdaFromDelegatedAccount(shuttleAta);

  const addressEncoder = getAddressEncoder();
  const encrypt = (key: Address): Buffer => {
    const encrypted = encryptEd25519Recipient(
      new Uint8Array(addressEncoder.encode(key)),
      validator,
    );
    if (encrypted.length !== 80) {
      throw new Error(
        `the length of an encrypted pubkey must be 80, not ${encrypted.length}`,
      );
    }
    return Buffer.from(encrypted);
  };

  const data = Buffer.concat([
    Buffer.from([34]),
    u32leBuffer(shuttleId),
    u64leBuffer(amount),
    encrypt(destinationOwner),
    encrypt(destinationAta),
    Buffer.from([1]),
    Buffer.from(addressEncoder.encode(validator)),
  ]);

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentPda, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.WRITABLE },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
      { address: delegateBuffer, role: AccountRole.WRITABLE },
      { address: delegationRecord, role: AccountRole.WRITABLE },
      { address: delegationMetadata, role: AccountRole.WRITABLE },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      {
        address: ASSOCIATED_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
      { address: vault, role: AccountRole.READONLY },
      { address: sourceAta, role: AccountRole.WRITABLE },
      { address: vaultAta, role: AccountRole.WRITABLE },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Idempotently create the destination's ATA as a Magic ATA through the
 * Magic program (instruction 36), so a plain SPL transfer in the same
 * transaction can fund a destination that does not exist yet on the ER.
 */
export async function ensureMagicAtaDestinationIx(
  payer: Address,
  destinationOwner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  const destinationAta = await getAssociatedTokenAddressSync(
    mint,
    destinationOwner,
    true,
    tokenProgram,
  );

  return {
    accounts: [
      { address: payer, role: AccountRole.READONLY_SIGNER },
      { address: destinationOwner, role: AccountRole.READONLY },
      { address: destinationAta, role: AccountRole.WRITABLE },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
      { address: MAGIC_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: Buffer.from([36]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Initialize shuttle metadata/EATA/wallet ATA, delegate it, then route a
 * withdraw round-trip through the delegated shuttle.
 */
export async function withdrawThroughDelegatedShuttleWithMergeIx(
  payer: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  owner: Address,
  ownerAta: Address,
  shuttleWalletAta: Address,
  mint: Address,
  shuttleId: number,
  amount: bigint,
  validator?: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }
  if (amount < 0n) {
    throw new Error("amount must be non-negative");
  }

  const [rentPda] = await deriveRentPda();
  const delegateBuffer =
    await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
      shuttleAta,
      EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    );
  const delegationRecord =
    await delegationRecordPdaFromDelegatedAccount(shuttleAta);
  const delegationMetadata =
    await delegationMetadataPdaFromDelegatedAccount(shuttleAta);

  const addressEncoder = getAddressEncoder();
  const data = new Uint8Array(validator ? 45 : 13);
  const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength);
  data[0] = 26;
  dataView.setUint32(1, shuttleId, true);
  dataView.setBigUint64(5, amount, true);
  if (validator) {
    data.set(addressEncoder.encode(validator), 13);
  }

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentPda, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.WRITABLE },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
      { address: delegateBuffer, role: AccountRole.WRITABLE },
      { address: delegationRecord, role: AccountRole.WRITABLE },
      { address: delegationMetadata, role: AccountRole.WRITABLE },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      {
        address: ASSOCIATED_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: ownerAta, role: AccountRole.WRITABLE },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Create and delegate a sponsored lamports PDA, then schedule post-delegation
 * transfer and cleanup to move lamports to a base-layer destination.
 * @param payer - The payer and action signer
 * @param destination - The delegated destination base-layer account
 * @param amount - The lamports amount to transfer
 * @param salt - User-provided 32-byte salt
 * @returns The sponsored delegated lamports transfer instruction
 */
export async function lamportsDelegatedTransferIx(
  payer: Address,
  destination: Address,
  amount: bigint,
  salt: Uint8Array,
): Promise<Instruction> {
  if (amount < 0n) {
    throw new Error("amount must be non-negative");
  }
  if (salt.length !== 32) {
    throw new Error("salt must be exactly 32 bytes");
  }

  const [rentPda] = await deriveRentPda();
  const [lamportsPda] = await deriveLamportsPda(payer, destination, salt);
  const destinationDelegationRecord =
    await delegationRecordPdaFromDelegatedAccount(destination);

  const data = Buffer.alloc(41);
  data[0] = 20;
  data.writeBigUInt64LE(amount, 1);
  Buffer.from(salt).copy(data, 9);

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentPda, role: AccountRole.WRITABLE },
      { address: lamportsPda, role: AccountRole.WRITABLE },
      {
        address: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
      {
        address: await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          lamportsPda,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        role: AccountRole.WRITABLE,
      },
      {
        address: await delegationRecordPdaFromDelegatedAccount(lamportsPda),
        role: AccountRole.WRITABLE,
      },
      {
        address: await delegationMetadataPdaFromDelegatedAccount(lamportsPda),
        role: AccountRole.WRITABLE,
      },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: destination, role: AccountRole.WRITABLE },
      {
        address: destinationDelegationRecord,
        role: AccountRole.READONLY,
      },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Merge shuttle wallet ATA into owner ATA
 * @param owner - The owner account
 * @param ownerAta - The owner ATA destination
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleWalletAta - The shuttle wallet ATA source
 * @param mint - The mint account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The merge shuttle instruction
 */
export function mergeShuttleIntoAtaIx(
  owner: Address,
  ownerAta: Address,
  shuttleEphemeralAta: Address,
  shuttleWalletAta: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  return {
    accounts: [
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: ownerAta, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.READONLY },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: mint, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([15]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Undelegate shuttle wallet ATA and close it when empty.
 * @param payer - The payer account
 * @param rentReimbursement - The rent reimbursement account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param shuttleWalletAta - The shuttle wallet ATA account
 * @param destinationAta - The destination token account used by the close handler
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The undelegate shuttle instruction
 */
export function undelegateAndCloseShuttleEphemeralAtaIx(
  payer: Address,
  rentReimbursement: Address,
  shuttleEphemeralAta: Address,
  shuttleAta: Address,
  shuttleWalletAta: Address,
  destinationAta: Address,
  escrowIndex?: number,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  if (
    escrowIndex !== undefined &&
    (!Number.isInteger(escrowIndex) || escrowIndex < 0 || escrowIndex > 0xff)
  ) {
    throw new Error("escrowIndex must fit in u8");
  }

  const data =
    escrowIndex === undefined
      ? new Uint8Array([14])
      : new Uint8Array([14, escrowIndex]);

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: rentReimbursement, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.READONLY },
      { address: shuttleAta, role: AccountRole.READONLY },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: destinationAta, role: AccountRole.WRITABLE },
      { address: tokenProgram, role: AccountRole.READONLY },
      { address: MAGIC_CONTEXT_ID, role: AccountRole.WRITABLE },
      { address: MAGIC_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data,
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Recover a shuttle that is back on the base layer but was never merged or
 * closed. Sends its full balance to the owner's token account and closes the
 * shuttle accounts. Permissionless: anyone can send it.
 * @param rentReimbursement - The payer stored in the shuttle metadata, receives the rent
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param destinationAta - An existing token account of the shuttle owner (must be the ATA if the owner is off curve)
 * @param mint - The mint account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The recover and close shuttle instruction
 */
export async function recoverAndCloseShuttleToOwnerIx(
  rentReimbursement: Address,
  shuttleEphemeralAta: Address,
  destinationAta: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  const [shuttleAta] = await deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = await deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );
  const [vault] = await deriveVault(mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);

  return {
    accounts: [
      { address: rentReimbursement, role: AccountRole.WRITABLE },
      { address: shuttleEphemeralAta, role: AccountRole.WRITABLE },
      { address: shuttleAta, role: AccountRole.WRITABLE },
      { address: shuttleWalletAta, role: AccountRole.WRITABLE },
      { address: destinationAta, role: AccountRole.WRITABLE },
      { address: mint, role: AccountRole.READONLY },
      { address: vault, role: AccountRole.READONLY },
      { address: vaultAta, role: AccountRole.WRITABLE },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([32]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Withdraw SPL tokens from vault to user destination
 * @param owner - The owner account
 * @param mint - The mint account
 * @param amount - The amount of tokens to withdraw
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The withdraw SPL tokens instruction
 */
export async function withdrawSplIx(
  owner: Address,
  mint: Address,
  amount: bigint,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  const [ephemeralAta] = await deriveEphemeralAta(owner, mint);
  const [vault] = await deriveVault(mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const userDestAta = await getAssociatedTokenAddressSync(
    mint,
    owner,
    true,
    tokenProgram,
  );

  return {
    accounts: [
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: vault, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: vaultAta, role: AccountRole.WRITABLE },
      { address: userDestAta, role: AccountRole.WRITABLE },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: encodeAmountInstructionData(3, amount),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Undelegate instruction
 * @param owner - The owner account
 * @param mint - The mint account
 * @param tokenProgram - Token program used for ATA derivation and token instructions
 * @returns The undelegate instruction
 */
export async function undelegateIx(
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Instruction> {
  const userAta = await getAssociatedTokenAddressSync(
    mint,
    owner,
    true,
    tokenProgram,
  );
  const [ephemeralAta] = await deriveEphemeralAta(owner, mint);

  return {
    accounts: [
      {
        address: owner,
        role: AccountRole.READONLY_SIGNER,
      },
      {
        address: userAta,
        role: AccountRole.WRITABLE,
      },
      {
        address: ephemeralAta,
        role: AccountRole.READONLY,
      },
      {
        address: MAGIC_CONTEXT_ID,
        role: AccountRole.WRITABLE,
      },
      {
        address: MAGIC_PROGRAM_ID,
        role: AccountRole.READONLY,
      },
    ],
    data: new Uint8Array([5]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Create EATA permission
 * @param ephemeralAta - The ephemeral ATA account
 * @param payer - The payer account
 * @param bump - The bump
 * @param flags - The flags
 * @returns The create EATA permission instruction
 */
export async function createEataPermissionIx(
  ephemeralAta: Address,
  payer: Address,
  flags: number = 0,
): Promise<Instruction> {
  const permission = await permissionPdaFromAccount(ephemeralAta);

  return {
    accounts: [
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: permission, role: AccountRole.WRITABLE },
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      { address: PERMISSION_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([6, flags]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Reset EATA permission
 * @param ephemeralAta - The ephemeral ATA account
 * @param payer - The payer account
 * @param bump - The bump
 * @param flags - The flags
 * @returns The reset EATA permission instruction
 */
export async function resetEataPermissionIx(
  ephemeralAta: Address,
  payer: Address,
  flags: number = 0,
): Promise<Instruction> {
  const permission = await permissionPdaFromAccount(ephemeralAta);

  return {
    accounts: [
      { address: ephemeralAta, role: AccountRole.READONLY },
      { address: permission, role: AccountRole.WRITABLE },
      { address: payer, role: AccountRole.READONLY_SIGNER },
      { address: PERMISSION_PROGRAM_ID, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([9, flags]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Delegate EATA permission
 * @param payer - The payer account
 * @param ephemeralAta - The ephemeral ATA account
 * @param validator - The validator account
 * @returns The delegate EATA permission instruction
 */
export async function delegateEataPermissionIx(
  payer: Address,
  ephemeralAta: Address,
  validator: Address,
): Promise<Instruction> {
  const permission = await permissionPdaFromAccount(ephemeralAta);

  return {
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: PERMISSION_PROGRAM_ID, role: AccountRole.READONLY },
      { address: permission, role: AccountRole.WRITABLE },
      { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      {
        address: await delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          permission,
          PERMISSION_PROGRAM_ID,
        ),
        role: AccountRole.WRITABLE,
      },
      {
        address: await delegationRecordPdaFromDelegatedAccount(permission),
        role: AccountRole.WRITABLE,
      },
      {
        address: await delegationMetadataPdaFromDelegatedAccount(permission),
        role: AccountRole.WRITABLE,
      },
      { address: DELEGATION_PROGRAM_ID, role: AccountRole.READONLY },
      { address: validator, role: AccountRole.READONLY },
    ],
    data: new Uint8Array([7]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

/**
 * Undelegate EATA permission
 * @param owner - The owner account
 * @param ephemeralAta - The ephemeral ATA account
 * @returns The undelegate EATA permission instruction
 */
export async function undelegateEataPermissionIx(
  owner: Address,
  ephemeralAta: Address,
): Promise<Instruction> {
  const permission = await permissionPdaFromAccount(ephemeralAta);

  return {
    accounts: [
      { address: owner, role: AccountRole.READONLY_SIGNER },
      { address: ephemeralAta, role: AccountRole.WRITABLE },
      { address: permission, role: AccountRole.WRITABLE },
      { address: PERMISSION_PROGRAM_ID, role: AccountRole.READONLY },
      { address: MAGIC_PROGRAM_ID, role: AccountRole.READONLY },
      { address: MAGIC_CONTEXT_ID, role: AccountRole.WRITABLE },
    ],
    data: new Uint8Array([8]),
    programAddress: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  };
}

// ---------------------------------------------------------------------------
// High-level SDK methods
// ---------------------------------------------------------------------------

export interface DelegateSplOptions {
  /** Token program used for ATA derivation and token instructions. */
  tokenProgram?: Address;
  payer?: Address;
  validator?: Address;
  initIfMissing?: boolean;
  initVaultIfMissing?: boolean;
  initAtasIfMissing?: boolean;
  shuttleId?: number;
  idempotent?: boolean;
  private?: boolean;
}

export interface DelegateSplWithPrivateTransferOptions
  extends Omit<DelegateSplOptions, "private"> {
  minDelayMs?: bigint;
  maxDelayMs?: bigint;
  split?: number;
  clientRefId?: bigint;
  initTransferQueueIfMissing?: boolean;
}

export interface WithdrawSplOptions
  extends Omit<DelegateSplOptions, "private" | "initVaultIfMissing"> {
  /**
   * The ephemeral balance lives in a Magic ATA (no eATA exists yet):
   * skip the eATA init/delegate instructions and drain the Magic ATA
   * directly. The validator closes the account when it is fully drained.
   * Detect with isMagicAtaTokenAccount on the ER account.
   */
  magicAtaSource?: boolean;
}

export type TransferBalance = "base" | "ephemeral";

export type TransferVisibility = "public" | "private";

export interface TransferSplPrivateOptions {
  minDelayMs?: bigint;
  maxDelayMs?: bigint;
  split?: number;
  clientRefId?: bigint;
}

export interface TransferSplOptions {
  /** Token program used for ATA derivation and token instructions. */
  tokenProgram?: Address;
  visibility: TransferVisibility;
  fromBalance: TransferBalance;
  toBalance: TransferBalance;
  payer?: Address;
  validator?: Address;
  initIfMissing?: boolean;
  initAtasIfMissing?: boolean;
  initVaultIfMissing?: boolean;
  shuttleId?: number;
  privateTransfer?: TransferSplPrivateOptions;
  /**
   * Private base->ephemeral only: fall back to the legacy instruction-24 route
   * where the destination accounts are set up on base in cleartext. Use when
   * the target validator does not support Magic ATA materialization.
   */
  legacyCleartextDestination?: boolean;
}

function randomShuttleId(): number {
  const cryptoObj = (globalThis as any)?.crypto;
  if (cryptoObj?.getRandomValues !== undefined) {
    const buf = new Uint32Array(1);
    cryptoObj.getRandomValues(buf);
    return buf[0];
  }
  return Math.floor(Math.random() * 0x1_0000_0000);
}

async function buildDelegateSplInstructions(
  owner: Address,
  mint: Address,
  amount: bigint,
  opts?: DelegateSplOptions,
): Promise<Instruction[]> {
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initVaultIfMissing = opts?.initVaultIfMissing ?? false;
  const isPrivate = opts?.private ?? false;

  const instructions: Instruction[] = [];

  const [ephemeralAta] = await deriveEphemeralAta(owner, mint);
  const [vault] = await deriveVault(mint);
  const [vaultEphemeralAta] = await deriveEphemeralAta(vault, mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const ownerAta = await getAssociatedTokenAddressSync(
    mint,
    owner,
    true,
    tokenProgram,
  );

  if (initIfMissing) {
    instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
  }

  if (initVaultIfMissing) {
    instructions.push(
      initVaultIx(
        vault,
        mint,
        payer,
        vaultEphemeralAta,
        vaultAta,
        tokenProgram,
      ),
      initVaultAtaIx(payer, vaultAta, vault, mint, tokenProgram),
    );
  }

  instructions.push(
    transferToVaultIx(
      ephemeralAta,
      vault,
      mint,
      ownerAta,
      vaultAta,
      owner,
      amount,
      tokenProgram,
    ),
  );

  if (isPrivate) {
    instructions.push(await createEataPermissionIx(ephemeralAta, payer));
  }

  instructions.push(await delegateIx(payer, ephemeralAta, validator));

  return instructions;
}

async function buildIdempotentDelegateSplInstructions(
  owner: Address,
  mint: Address,
  amount: bigint,
  opts?: DelegateSplOptions,
): Promise<Instruction[]> {
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initVaultIfMissing = opts?.initVaultIfMissing ?? false;
  const initAtasIfMissing = opts?.initAtasIfMissing ?? false;
  const isPrivate = opts?.private ?? false;

  const shuttleId = opts?.shuttleId ?? randomShuttleId();

  const instructions: Instruction[] = [];

  const [ephemeralAta] = await deriveEphemeralAta(owner, mint);
  const [vault] = await deriveVault(mint);
  const [vaultEphemeralAta] = await deriveEphemeralAta(vault, mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const ownerAta = await getAssociatedTokenAddressSync(
    mint,
    owner,
    true,
    tokenProgram,
  );

  const [shuttleEphemeralAta] = await deriveShuttleEphemeralAta(
    owner,
    mint,
    shuttleId,
  );
  const [shuttleAta] = await deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = await deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );

  if (initVaultIfMissing) {
    instructions.push(
      initVaultIx(
        vault,
        mint,
        payer,
        vaultEphemeralAta,
        vaultAta,
        tokenProgram,
      ),
      initVaultAtaIx(payer, vaultAta, vault, mint, tokenProgram),
    );
  }

  if (initAtasIfMissing) {
    instructions.push(
      initVaultAtaIx(payer, ownerAta, owner, mint, tokenProgram),
    );
  }

  if (initIfMissing) {
    instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
  }

  if (isPrivate) {
    instructions.push(await createEataPermissionIx(ephemeralAta, payer));
  }

  instructions.push(await delegateIx(payer, ephemeralAta, validator));

  if (amount > 0n) {
    instructions.push(
      await setupAndDelegateShuttleEphemeralAtaWithMergeIx(
        payer,
        shuttleEphemeralAta,
        shuttleAta,
        owner,
        ownerAta,
        ownerAta,
        shuttleWalletAta,
        mint,
        shuttleId,
        amount,
        validator,
        tokenProgram,
      ),
    );
  } else {
    instructions.push(
      initShuttleEphemeralAtaIx(
        payer,
        shuttleEphemeralAta,
        shuttleAta,
        shuttleWalletAta,
        owner,
        mint,
        shuttleId,
        tokenProgram,
      ),
      await delegateShuttleEphemeralAtaIx(
        payer,
        shuttleEphemeralAta,
        shuttleAta,
        validator,
      ),
    );
  }

  return instructions;
}

/**
 * High-level method to delegate SPL tokens.
 *
 * By default this uses the setup+deposit+delegate idempotent shuttle flow.
 * Set `idempotent: false` to use the legacy direct delegation flow.
 * Set `private: true` to add `createEataPermissionIx`.
 */
export async function delegateSpl(
  owner: Address,
  mint: Address,
  amount: bigint,
  opts?: DelegateSplOptions,
): Promise<Instruction[]> {
  if (opts?.idempotent === false) {
    return buildDelegateSplInstructions(owner, mint, amount, opts);
  }

  return buildIdempotentDelegateSplInstructions(owner, mint, amount, opts);
}

export async function delegateSplWithPrivateTransfer(
  owner: Address,
  mint: Address,
  amount: bigint,
  opts?: DelegateSplWithPrivateTransferOptions,
): Promise<Instruction[]> {
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initVaultIfMissing = opts?.initVaultIfMissing ?? false;
  const initAtasIfMissing = opts?.initAtasIfMissing ?? false;
  const initTransferQueueIfMissing = opts?.initTransferQueueIfMissing ?? false;
  const shuttleId = opts?.shuttleId ?? randomShuttleId();
  const minDelayMs = opts?.minDelayMs ?? 0n;
  const maxDelayMs = opts?.maxDelayMs ?? minDelayMs;
  const split = opts?.split ?? 1;
  const clientRefId = opts?.clientRefId;

  if (validator == null) {
    throw new Error("validator is required for encrypted private transfers");
  }

  const instructions: Instruction[] = [];

  const [ephemeralAta] = await deriveEphemeralAta(owner, mint);
  const [vault] = await deriveVault(mint);
  const [vaultEphemeralAta] = await deriveEphemeralAta(vault, mint);
  const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);
  const [queue] = await deriveTransferQueue(mint, validator);
  const ownerAta = await getAssociatedTokenAddressSync(
    mint,
    owner,
    true,
    tokenProgram,
  );
  const [shuttleEphemeralAta] = await deriveShuttleEphemeralAta(
    owner,
    mint,
    shuttleId,
  );
  const [shuttleAta] = await deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = await deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );

  if (initVaultIfMissing) {
    instructions.push(
      initVaultIx(
        vault,
        mint,
        payer,
        vaultEphemeralAta,
        vaultAta,
        tokenProgram,
      ),
      initVaultAtaIx(payer, vaultAta, vault, mint, tokenProgram),
    );
  }

  if (initTransferQueueIfMissing) {
    instructions.push(
      await initTransferQueueIx(
        payer,
        queue,
        mint,
        validator,
        undefined,
        tokenProgram,
      ),
    );
  }

  if (initAtasIfMissing) {
    instructions.push(
      initVaultAtaIx(payer, ownerAta, owner, mint, tokenProgram),
    );
  }

  if (initIfMissing) {
    instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
  }

  instructions.push(
    await delegateIx(payer, ephemeralAta, validator),
    await depositAndDelegateShuttleEphemeralAtaWithMergeAndPrivateTransferIx(
      payer,
      shuttleEphemeralAta,
      shuttleAta,
      owner,
      ownerAta,
      owner,
      shuttleWalletAta,
      mint,
      shuttleId,
      amount,
      minDelayMs,
      maxDelayMs,
      split,
      validator,
      clientRefId,
      tokenProgram,
    ),
  );

  return instructions;
}

export async function transferSpl(
  from: Address,
  to: Address,
  mint: Address,
  amount: bigint,
  opts: TransferSplOptions,
): Promise<Instruction[]> {
  const tokenProgram = opts.tokenProgram ?? TOKEN_PROGRAM_ID;
  const payer = opts.payer ?? from;
  const validator = opts.validator;
  const initIfMissing = opts.initIfMissing ?? false;
  const initAtasIfMissing = opts.initAtasIfMissing ?? false;
  const initVaultIfMissing = opts.initVaultIfMissing ?? false;
  const shuttleId = opts.shuttleId ?? randomShuttleId();
  const minDelayMs = opts.privateTransfer?.minDelayMs ?? 0n;
  const maxDelayMs = opts.privateTransfer?.maxDelayMs ?? minDelayMs;
  const split = opts.privateTransfer?.split ?? 1;
  const clientRefId = opts.privateTransfer?.clientRefId;

  const fromAta = await getAssociatedTokenAddressSync(
    mint,
    from,
    true,
    tokenProgram,
  );
  const toAta = await getAssociatedTokenAddressSync(
    mint,
    to,
    true,
    tokenProgram,
  );

  if (opts.fromBalance === "ephemeral") {
    switch (opts.visibility) {
      case "private":
        if (opts.toBalance === "base") {
          if (validator == null) {
            throw new Error(
              "validator is required for private ephemeral-to-base transfers",
            );
          }

          const [queue] = await deriveTransferQueue(mint, validator);
          const vault = queue;
          const vaultAta = await deriveQueueVaultAta(
            mint,
            validator,
            tokenProgram,
          );
          const setupInstructions = initVaultIfMissing
            ? [
                await initTransferQueueIx(
                  payer,
                  queue,
                  mint,
                  validator,
                  undefined,
                  tokenProgram,
                ),
              ]
            : [];

          return [
            ...setupInstructions,
            await depositAndQueueTransferIx(
              queue,
              vault,
              mint,
              fromAta,
              vaultAta,
              to,
              from,
              amount,
              minDelayMs,
              maxDelayMs,
              split,
              undefined,
              clientRefId,
              tokenProgram,
            ),
          ];
        }

        if (opts.toBalance === "ephemeral") {
          return [
            ...(initIfMissing
              ? [
                  await ensureMagicAtaDestinationIx(
                    payer,
                    to,
                    mint,
                    tokenProgram,
                  ),
                ]
              : []),
            createTransferInstruction(
              fromAta,
              toAta,
              from,
              amount,
              tokenProgram,
            ),
          ];
        }

        break;

      case "public":
        if (opts.toBalance === "ephemeral") {
          return [
            ...(initIfMissing
              ? [
                  await ensureMagicAtaDestinationIx(
                    payer,
                    to,
                    mint,
                    tokenProgram,
                  ),
                ]
              : []),
            createTransferInstruction(
              fromAta,
              toAta,
              from,
              amount,
              tokenProgram,
            ),
          ];
        }

        break;
    }
  }

  const instructions: Instruction[] = [];

  if (initVaultIfMissing) {
    const [vault] = await deriveVault(mint);
    const [vaultEphemeralAta] = await deriveEphemeralAta(vault, mint);
    const vaultAta = await deriveVaultAta(mint, vault, tokenProgram);

    instructions.push(
      initVaultIx(
        vault,
        mint,
        payer,
        vaultEphemeralAta,
        vaultAta,
        tokenProgram,
      ),
      initVaultAtaIx(payer, vaultAta, vault, mint, tokenProgram),
    );
  }

  if (
    initVaultIfMissing &&
    opts.visibility === "private" &&
    opts.fromBalance === "base" &&
    opts.toBalance === "base"
  ) {
    if (validator == null) {
      throw new Error(
        "validator is required for private base-to-base transfers",
      );
    }

    const [queue] = await deriveTransferQueue(mint, validator);
    instructions.push(
      await initTransferQueueIx(
        payer,
        queue,
        mint,
        validator,
        undefined,
        tokenProgram,
      ),
    );
  }

  if (opts.fromBalance === "base" && initAtasIfMissing) {
    instructions.push(initVaultAtaIx(payer, fromAta, from, mint, tokenProgram));
  }

  switch (opts.visibility) {
    case "private":
      if (opts.fromBalance === "base" && opts.toBalance === "base") {
        const [fromEphemeralAta] = await deriveEphemeralAta(from, mint);
        const [shuttleEphemeralAta] = await deriveShuttleEphemeralAta(
          from,
          mint,
          shuttleId,
        );
        const [shuttleAta] = await deriveShuttleAta(shuttleEphemeralAta, mint);
        const shuttleWalletAta = await deriveShuttleWalletAta(
          mint,
          shuttleEphemeralAta,
          tokenProgram,
        );

        return [
          ...instructions,
          initEphemeralAtaIx(fromEphemeralAta, from, mint, payer),
          await delegateIx(payer, fromEphemeralAta, validator),
          await depositAndDelegateShuttleEphemeralAtaWithMergeAndPrivateTransferIx(
            payer,
            shuttleEphemeralAta,
            shuttleAta,
            from,
            fromAta,
            to,
            shuttleWalletAta,
            mint,
            shuttleId,
            amount,
            minDelayMs,
            maxDelayMs,
            split,
            validator,
            clientRefId,
            tokenProgram,
          ),
        ];
      }

      if (opts.fromBalance === "base" && opts.toBalance === "ephemeral") {
        const [shuttleEphemeralAta] = await deriveShuttleEphemeralAta(
          from,
          mint,
          shuttleId,
        );
        const [shuttleAta] = await deriveShuttleAta(shuttleEphemeralAta, mint);
        const shuttleWalletAta = await deriveShuttleWalletAta(
          mint,
          shuttleEphemeralAta,
          tokenProgram,
        );

        if (opts.legacyCleartextDestination === true) {
          if (initIfMissing) {
            const [toEphemeralAta] = await deriveEphemeralAta(to, mint);

            instructions.push(
              initVaultAtaIx(payer, toAta, to, mint, tokenProgram),
              initEphemeralAtaIx(toEphemeralAta, to, mint, payer),
              await createEataPermissionIx(toEphemeralAta, payer),
              await delegateIx(payer, toEphemeralAta, validator),
            );
          }

          return [
            ...instructions,
            await setupAndDelegateShuttleEphemeralAtaWithMergeIx(
              payer,
              shuttleEphemeralAta,
              shuttleAta,
              from,
              fromAta,
              toAta,
              shuttleWalletAta,
              mint,
              shuttleId,
              amount,
              validator,
              tokenProgram,
            ),
          ];
        }

        return [
          ...instructions,
          await depositAndDelegateShuttleWithMergeToEncryptedDestinationIx(
            payer,
            shuttleEphemeralAta,
            shuttleAta,
            from,
            fromAta,
            to,
            shuttleWalletAta,
            mint,
            shuttleId,
            amount,
            validator,
            tokenProgram,
          ),
        ];
      }

      break;

    case "public":
      if (opts.fromBalance === "base" && opts.toBalance === "base") {
        return [
          ...instructions,
          createTransferInstruction(fromAta, toAta, from, amount, tokenProgram),
        ];
      }

      break;
  }

  throw new Error(
    `transferSpl route not implemented: visibility=${opts.visibility}, fromBalance=${opts.fromBalance}, toBalance=${opts.toBalance}`,
  );
}

async function buildIdempotentWithdrawSplInstructions(
  owner: Address,
  mint: Address,
  amount: bigint,
  opts?: WithdrawSplOptions,
): Promise<Instruction[]> {
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initAtasIfMissing = opts?.initAtasIfMissing ?? false;
  const shuttleId = opts?.shuttleId ?? randomShuttleId();

  const instructions: Instruction[] = [];

  const [ephemeralAta] = await deriveEphemeralAta(owner, mint);
  const ownerAta = await getAssociatedTokenAddressSync(
    mint,
    owner,
    true,
    tokenProgram,
  );
  const [shuttleEphemeralAta] = await deriveShuttleEphemeralAta(
    owner,
    mint,
    shuttleId,
  );
  const [shuttleAta] = await deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = await deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );

  // A Magic ATA source exists only in the ER, so the base ATA that the
  // shuttle withdrawal settles into cannot be assumed to exist.
  if (initAtasIfMissing || opts?.magicAtaSource === true) {
    instructions.push(
      initVaultAtaIx(payer, ownerAta, owner, mint, tokenProgram),
    );
  }

  if (opts?.magicAtaSource !== true) {
    if (initIfMissing) {
      instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
    }
    instructions.push(await delegateIx(payer, ephemeralAta, validator));
  }

  instructions.push(
    await withdrawThroughDelegatedShuttleWithMergeIx(
      payer,
      shuttleEphemeralAta,
      shuttleAta,
      owner,
      ownerAta,
      shuttleWalletAta,
      mint,
      shuttleId,
      amount,
      validator,
      tokenProgram,
    ),
  );

  return instructions;
}

export async function withdrawSpl(
  owner: Address,
  mint: Address,
  amount: bigint,
  opts?: WithdrawSplOptions,
): Promise<Instruction[]> {
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  if (opts?.idempotent === false) {
    if (opts.magicAtaSource === true) {
      throw new Error(
        "magicAtaSource requires the idempotent shuttle withdrawal flow",
      );
    }
    const instructions: Instruction[] = [];
    if (opts?.initAtasIfMissing === true) {
      const payer = opts.payer ?? owner;
      const ownerAta = await getAssociatedTokenAddressSync(
        mint,
        owner,
        true,
        tokenProgram,
      );
      instructions.push(
        initVaultAtaIx(payer, ownerAta, owner, mint, tokenProgram),
      );
    }
    instructions.push(await withdrawSplIx(owner, mint, amount, tokenProgram));
    return instructions;
  }

  return buildIdempotentWithdrawSplInstructions(owner, mint, amount, opts);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function encodeAmountInstructionData(
  discriminator: number,
  amount: bigint,
  ...suffix: number[]
): Uint8Array {
  const amountBytes = U64_ENCODER.encode(amount);
  const data = new Uint8Array(1 + amountBytes.length + suffix.length);
  data[0] = discriminator;
  data.set(amountBytes, 1);
  if (suffix.length > 0) {
    data.set(suffix, 1 + amountBytes.length);
  }
  return data;
}

// Match the explicit SPL helper names exposed by the web3.js package.
export {
  transferToVaultIx as depositSplTokensIx,
  delegateIx as delegateEphemeralAtaIx,
};
