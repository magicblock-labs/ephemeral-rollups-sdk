import {
  PublicKey,
  TransactionInstruction,
  SystemProgram,
  AccountInfo,
} from "@solana/web3.js";

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  DELEGATION_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  MAGIC_PROGRAM_ID,
  PERMISSION_PROGRAM_ID,
  EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../constants.js";
import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationRecordPdaFromDelegatedAccount,
  delegationMetadataPdaFromDelegatedAccount,
  permissionPdaFromAccount,
} from "../../pda.js";
import {
  depositAndQueueTransferIx,
  deriveQueueVaultAta,
  deriveTransferQueue,
  initTransferQueueIx,
  toTransactionInstruction,
} from "./transferQueue.js";
import { encryptWithEd25519Recipient, ENCRYPTION_OVERHEAD } from "./crypto.js";

// Minimal SPL Token helpers (vendored) to avoid importing @solana/spl-token.
// This prevents bundlers from pulling transitive deps like spl-token-group and
// also avoids package.exports issues when targeting browsers.

// Derive the Associated Token Account for a given mint/owner pair. Mirrors the
// behavior of @solana/spl-token's getAssociatedTokenAddressSync.
function getAssociatedTokenAddressSync(
  mint: PublicKey,
  owner: PublicKey,
  allowOwnerOffCurve: boolean = true,
  programId: PublicKey = TOKEN_PROGRAM_ID,
  associatedTokenProgramId: PublicKey = ASSOCIATED_TOKEN_PROGRAM_ID,
): PublicKey {
  // If the owner is not on curve and off-curve owners are not allowed, throw.
  // Note: Pass allowOwnerOffCurve=true when deriving ATAs for PDA owners (e.g., vaults).
  // For regular wallet owners, the default false is used.
  if (!allowOwnerOffCurve && !PublicKey.isOnCurve(owner)) {
    throw new Error("Owner public key is off-curve");
  }

  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), programId.toBuffer(), mint.toBuffer()],
    associatedTokenProgramId,
  );
  return ata;
}

// Build an idempotent ATA create instruction. Mirrors
// @solana/spl-token's createAssociatedTokenAccountIdempotentInstruction.
function createAssociatedTokenAccountIdempotentInstruction(
  payer: PublicKey,
  associatedToken: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  programId: PublicKey = TOKEN_PROGRAM_ID,
  associatedTokenProgramId: PublicKey = ASSOCIATED_TOKEN_PROGRAM_ID,
): TransactionInstruction {
  // Instruction index 1 = CreateIdempotent
  const data = Buffer.from([1]);
  return new TransactionInstruction({
    programId: associatedTokenProgramId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: associatedToken, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

function createTransferInstruction(
  source: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
  amount: bigint,
  multiSigners: PublicKey[] = [],
  programId: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 3;
  data.writeBigUInt64LE(amount, 1);

  const keys = [
    { pubkey: source, isSigner: false, isWritable: true },
    { pubkey: destination, isSigner: false, isWritable: true },
  ];

  if (multiSigners.length === 0) {
    keys.push({ pubkey: owner, isSigner: true, isWritable: false });
  } else {
    keys.push({ pubkey: owner, isSigner: false, isWritable: false });
    for (const signer of multiSigners) {
      keys.push({ pubkey: signer, isSigner: true, isWritable: false });
    }
  }

  return new TransactionInstruction({
    programId,
    keys,
    data,
  });
}

function encodeLengthPrefixedBytes(bytes: Uint8Array): Buffer {
  if (bytes.length > 0xff) {
    throw new Error("encrypted private transfer payload exceeds u8 length");
  }

  return Buffer.concat([Buffer.from([bytes.length]), Buffer.from(bytes)]);
}

function packPrivateTransferSuffix(
  minDelayMs: bigint,
  maxDelayMs: bigint,
  split: number,
  clientRefId?: bigint,
): Buffer {
  const suffix = Buffer.alloc(
    clientRefId === undefined ? 8 + 8 + 4 : 8 + 8 + 4 + 8,
  );
  suffix.writeBigUInt64LE(minDelayMs, 0);
  suffix.writeBigUInt64LE(maxDelayMs, 8);
  suffix.writeUInt32LE(split, 16);
  if (clientRefId !== undefined) {
    suffix.writeBigUInt64LE(clientRefId, 20);
  }
  return suffix;
}

function u32leBuffer(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value, 0);
  return out;
}

function u64leBuffer(value: bigint): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * Ephemeral ATA
 */
export interface EphemeralAta {
  /// The owner of the eata
  owner: PublicKey;
  /// The mint associated with this account
  mint: PublicKey;
  /// The amount of tokens this account holds.
  amount: bigint;
}

/**
 * Decode ephemeral ATA
 * @param info - The account info
 * @returns The decoded ephemeral ATA
 */
export function decodeEphemeralAta(info: AccountInfo<Buffer>): EphemeralAta {
  if (info.data.length < 72) {
    throw new Error("Invalid EphemeralAta account data length");
  }
  const owner = new PublicKey(info.data.subarray(0, 32));
  const mint = new PublicKey(info.data.subarray(32, 64));
  const amount = BigInt(info.data.readBigUInt64LE(64));
  return {
    owner,
    mint,
    amount,
  };
}

/**
 * Encode ephemeral ATA to bytes
 * @param eata - The ephemeral ATA to encode
 * @returns The encoded bytes
 */
export function encodeEphemeralAta(eata: EphemeralAta): Buffer {
  const buffer = Buffer.alloc(72);
  buffer.set(eata.owner.toBytes(), 0);
  buffer.set(eata.mint.toBytes(), 32);
  buffer.writeBigUInt64LE(eata.amount, 64);
  return buffer;
}

/**
 * Global Vault
 */
export interface GlobalVault {
  /// The mint associated with this vault
  mint: PublicKey;
}

/**
 * Decode global vault
 * @param info - The account info
 * @returns The decoded global vault
 */
export function decodeGlobalVault(info: AccountInfo<Buffer>): GlobalVault {
  if (info.data.length < 32) {
    throw new Error("Invalid GlobalVault account data length");
  }
  const mint = new PublicKey(info.data.subarray(0, 32));
  return { mint };
}

/**
 * Encode global vault to bytes
 * @param vault - The global vault to encode
 * @returns The encoded bytes
 */
export function encodeGlobalVault(vault: GlobalVault): Buffer {
  const buffer = Buffer.alloc(32);
  buffer.set(vault.mint.toBytes(), 0);
  return buffer;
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
export function deriveEphemeralAta(
  owner: PublicKey,
  mint: PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), mint.toBuffer()],
    EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  );
}

/**
 * Derive vault
 * @param mint - The mint account
 * @returns The vault account and bump
 */
export function deriveVault(mint: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [mint.toBuffer()],
    EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  );
}

/**
 * Derive global rent PDA
 * @returns The rent PDA account and bump
 */
export function deriveRentPda(): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("rent")],
    EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  );
}

/**
 * Derive delegated lamports PDA
 * @param payer - The payer account
 * @param destination - The destination delegated account
 * @param salt - User-provided 32-byte salt
 * @returns The delegated lamports PDA and bump
 */
export function deriveLamportsPda(
  payer: PublicKey,
  destination: PublicKey,
  salt: Uint8Array,
): [PublicKey, number] {
  if (salt.length !== 32) {
    throw new Error("salt must be exactly 32 bytes");
  }

  return PublicKey.findProgramAddressSync(
    [
      Buffer.from("lamports"),
      payer.toBuffer(),
      destination.toBuffer(),
      Buffer.from(salt),
    ],
    EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  );
}

/**
 * Derive vault ATA
 * @param mint - The mint account
 * @param vault - The vault account
 * @returns The vault ATA account
 */
export function deriveVaultAta(
  mint: PublicKey,
  vault: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): PublicKey {
  return getAssociatedTokenAddressSync(mint, vault, true, tokenProgram);
}

/**
 * Derive shuttle metadata PDA
 * @param owner - The owner account
 * @param mint - The mint account
 * @param shuttleId - The shuttle id (u32)
 * @returns The shuttle metadata account and bump
 */
export function deriveShuttleEphemeralAta(
  owner: PublicKey,
  mint: PublicKey,
  shuttleId: number,
): [PublicKey, number] {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }

  const shuttleIdSeed = Buffer.alloc(4);
  shuttleIdSeed.writeUInt32LE(shuttleId, 0);

  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), mint.toBuffer(), shuttleIdSeed],
    EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  );
}

/**
 * Derive shuttle EATA PDA
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param mint - The mint account
 * @returns The shuttle EATA account and bump
 */
export function deriveShuttleAta(
  shuttleEphemeralAta: PublicKey,
  mint: PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [shuttleEphemeralAta.toBuffer(), mint.toBuffer()],
    EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  );
}

/**
 * Derive shuttle wallet ATA
 * @param mint - The mint account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @returns The shuttle wallet ATA account
 */
export function deriveShuttleWalletAta(
  mint: PublicKey,
  shuttleEphemeralAta: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): PublicKey {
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
  ephemeralAta: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  payer: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([0]),
  });
}

/**
 * Init vault ATA
 * @param payer - The payer account
 * @param vaultAta - The vault ATA account
 * @param vault - The vault account
 * @param mint - The mint account
 * @returns The init vault ATA instruction
 */
export function initVaultAtaIx(
  payer: PublicKey,
  vaultAta: PublicKey,
  vault: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return createAssociatedTokenAccountIdempotentInstruction(
    payer,
    vaultAta,
    vault,
    mint,
    tokenProgram,
  );
}

/**
 * Init vault account
 * @param vault - The vault account
 * @param mint - The mint account
 * @param payer - The payer account
 * @returns The init vault account instruction
 */
export function initVaultIx(
  vault: PublicKey,
  mint: PublicKey,
  payer: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const [vaultEphemeralAta] = deriveEphemeralAta(vault, mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vaultEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      {
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/**
 * Init global rent PDA
 * @param payer - The payer account
 * @param rentPda - The rent PDA account
 * @returns The init rent PDA instruction
 */
export function initRentPdaIx(
  payer: PublicKey,
  rentPda: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([23]),
  });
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
 * @returns The transfer tokens to vault instruction
 */
export function transferToVaultIx(
  ephemeralAta: PublicKey,
  vault: PublicKey,
  mint: PublicKey,
  sourceAta: PublicKey,
  vaultAta: PublicKey,
  owner: PublicKey,
  amount: bigint,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: encodeAmountInstructionData(2, amount),
  });
}

/**
 * Deposit SPL tokens (deposit_spl_tokens / discriminator 2).
 * Alias of transferToVaultIx for explicit semantics in shuttle flows.
 */
export function depositSplTokensIx(
  ephemeralAta: PublicKey,
  vault: PublicKey,
  mint: PublicKey,
  sourceAta: PublicKey,
  vaultAta: PublicKey,
  owner: PublicKey,
  amount: bigint,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return transferToVaultIx(
    ephemeralAta,
    vault,
    mint,
    sourceAta,
    vaultAta,
    owner,
    amount,
    tokenProgram,
  );
}

/**
 * Delegate instruction
 * @param payer - The payer account
 * @param ephemeralAta - The ephemeral ATA account
 * @param bump - The bump
 * @param validator - The validator account
 * @returns The delegate instruction
 */
export function delegateEphemeralAtaIx(
  payer: PublicKey,
  ephemeralAta: PublicKey,
  validator?: PublicKey,
): TransactionInstruction {
  const data = validator
    ? Buffer.concat([Buffer.from([4]), validator.toBuffer()])
    : Buffer.from([4]);
  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          ephemeralAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(ephemeralAta),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(ephemeralAta),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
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
 * @returns The initialize shuttle instruction
 */
export function initShuttleEphemeralAtaIx(
  payer: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  shuttleWalletAta: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  shuttleId: number,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }

  const data = Buffer.alloc(5);
  data[0] = 11;
  data.writeUInt32LE(shuttleId, 1);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      {
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/**
 * Delegate shuttle ephemeral ATA
 * @param payer - The payer account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param bump - The shuttle EATA bump
 * @param validator - Optional validator pubkey
 * @returns The delegate shuttle instruction
 */
export function delegateShuttleEphemeralAtaIx(
  payer: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  validator?: PublicKey,
): TransactionInstruction {
  const data = validator
    ? Buffer.concat([Buffer.from([13]), validator.toBuffer()])
    : Buffer.from([13]);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: false },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          shuttleAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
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
 * @param validator - Optional validator pubkey
 * @returns The setup+delegate shuttle-with-merge instruction
 */
export function setupAndDelegateShuttleEphemeralAtaWithMergeIx(
  payer: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  owner: PublicKey,
  sourceAta: PublicKey,
  destinationAta: PublicKey,
  shuttleWalletAta: PublicKey,
  mint: PublicKey,
  shuttleId: number,
  amount: bigint,
  validator?: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }

  const [rentPda] = deriveRentPda();
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);

  const data = validator ? Buffer.alloc(45) : Buffer.alloc(13);
  data[0] = 24;
  data.writeUInt32LE(shuttleId, 1);
  data.writeBigUInt64LE(amount, 5);
  if (validator) {
    validator.toBuffer().copy(data, 13);
  }

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentPda, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          shuttleAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      {
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
    ],
    data,
  });
}

/**
 * Initialize shuttle metadata/EATA/wallet ATA, deposit into the shuttle EATA,
 * then delegate it with implicit merge, cleanup, and delayed private transfer.
 * The destination owner is only carried inside the encrypted post-delegation action
 * and is not passed as a cleartext account to this outer instruction.
 */
export function depositAndDelegateShuttleEphemeralAtaWithMergeAndPrivateTransferIx(
  payer: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  owner: PublicKey,
  sourceAta: PublicKey,
  destinationOwner: PublicKey,
  shuttleWalletAta: PublicKey,
  mint: PublicKey,
  shuttleId: number,
  amount: bigint,
  exactOut: boolean,
  minDelayMs: bigint,
  maxDelayMs: bigint,
  split: number,
  validator?: PublicKey,
  clientRefId?: bigint,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  if (
    !Number.isInteger(shuttleId) ||
    shuttleId < 0 ||
    shuttleId > 0xffff_ffff
  ) {
    throw new Error("shuttleId must fit in u32");
  }
  if (!Number.isInteger(split) || split <= 0 || split > 0xffff_ffff) {
    throw new Error("split must fit in u32");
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

  const [rentPda] = deriveRentPda();
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  const [queue] = deriveTransferQueue(mint, validator);
  const encryptedDestination = encryptWithEd25519Recipient(
    destinationOwner.toBytes(),
    validator,
  );
  if (encryptedDestination.length !== 32 + ENCRYPTION_OVERHEAD) {
    throw new Error(
      `the length of encryptedDestination must be 80, not ${encryptedDestination.length}`,
    );
  }
  const encryptedSuffix = encryptWithEd25519Recipient(
    packPrivateTransferSuffix(minDelayMs, maxDelayMs, split, clientRefId),
    validator,
  );

  const data = Buffer.concat([
    Buffer.from([25]),
    u32leBuffer(shuttleId),
    u64leBuffer(amount),
    Buffer.from([exactOut ? 1 : 0]),
    encryptedDestination,
    Buffer.from([1]),
    validator.toBytes(),
    encodeLengthPrefixedBytes(encryptedSuffix),
  ]);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentPda, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          shuttleAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      {
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: queue, isSigner: false, isWritable: true },
    ],
    data,
  });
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
export function depositAndDelegateShuttleWithMergeToEncryptedDestinationIx(
  payer: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  owner: PublicKey,
  sourceAta: PublicKey,
  destinationOwner: PublicKey,
  shuttleWalletAta: PublicKey,
  mint: PublicKey,
  shuttleId: number,
  amount: bigint,
  validator?: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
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

  const [rentPda] = deriveRentPda();
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  const destinationAta = getAssociatedTokenAddressSync(
    mint,
    destinationOwner,
    true,
    tokenProgram,
  );

  const encrypt = (key: PublicKey): Buffer => {
    const encrypted = encryptWithEd25519Recipient(key.toBytes(), validator);
    if (encrypted.length !== 32 + ENCRYPTION_OVERHEAD) {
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
    validator.toBytes(),
  ]);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentPda, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          shuttleAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      {
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
    ],
    data,
  });
}

/**
 * Idempotently create the destination's ATA as a Magic ATA through the
 * Magic program (instruction 36), so a plain SPL transfer in the same
 * transaction can fund a destination that does not exist yet on the ER.
 */
export function ensureMagicAtaDestinationIx(
  payer: PublicKey,
  destinationOwner: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const destinationAta = getAssociatedTokenAddressSync(
    mint,
    destinationOwner,
    true,
    tokenProgram,
  );

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: false },
      { pubkey: destinationOwner, isSigner: false, isWritable: false },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: MAGIC_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([36]),
  });
}

/**
 * Initialize shuttle metadata/EATA/wallet ATA, delegate it, then route a
 * withdraw round-trip through the delegated shuttle.
 */
export function withdrawThroughDelegatedShuttleWithMergeIx(
  payer: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  owner: PublicKey,
  ownerAta: PublicKey,
  shuttleWalletAta: PublicKey,
  mint: PublicKey,
  shuttleId: number,
  amount: bigint,
  validator?: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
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

  const [rentPda] = deriveRentPda();
  const data = validator ? Buffer.alloc(45) : Buffer.alloc(13);
  data[0] = 26;
  data.writeUInt32LE(shuttleId, 1);
  data.writeBigUInt64LE(amount, 5);
  if (validator) {
    validator.toBuffer().copy(data, 13);
  }

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentPda, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          shuttleAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(shuttleAta),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      {
        pubkey: ASSOCIATED_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: ownerAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data,
  });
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
export function lamportsDelegatedTransferIx(
  payer: PublicKey,
  destination: PublicKey,
  amount: bigint,
  salt: Uint8Array,
): TransactionInstruction {
  if (amount < 0n) {
    throw new Error("amount must be non-negative");
  }
  if (salt.length !== 32) {
    throw new Error("salt must be exactly 32 bytes");
  }

  const [rentPda] = deriveRentPda();
  const [lamportsPda] = deriveLamportsPda(payer, destination, salt);
  const destinationDelegationRecord =
    delegationRecordPdaFromDelegatedAccount(destination);

  const data = Buffer.alloc(41);
  data[0] = 20;
  data.writeBigUInt64LE(amount, 1);
  Buffer.from(salt).copy(data, 9);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentPda, isSigner: false, isWritable: true },
      { pubkey: lamportsPda, isSigner: false, isWritable: true },
      {
        pubkey: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          lamportsPda,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(lamportsPda),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(lamportsPda),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      {
        pubkey: destinationDelegationRecord,
        isSigner: false,
        isWritable: false,
      },
    ],
    data,
  });
}

/**
 * Merge shuttle wallet ATA balance into destination ATA.
 * @param owner - The shuttle owner signer
 * @param destinationAta - Destination token account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleWalletAta - The shuttle wallet ATA account (source)
 * @param mint - The mint account
 * @returns The merge shuttle instruction
 */
export function mergeShuttleIntoAtaIx(
  owner: PublicKey,
  destinationAta: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleWalletAta: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: false },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([15]),
  });
}

/**
 * Undelegate shuttle wallet ATA and close it when empty.
 * @param payer - The payer account
 * @param rentReimbursement - The rent reimbursement account
 * @param shuttleEphemeralAta - The shuttle metadata account
 * @param shuttleAta - The shuttle EATA account
 * @param shuttleWalletAta - The shuttle wallet ATA account
 * @param destinationAta - The destination token account used by the close handler
 * @returns The undelegate shuttle instruction
 */
export function undelegateAndCloseShuttleEphemeralAtaIx(
  payer: PublicKey,
  rentReimbursement: PublicKey,
  shuttleEphemeralAta: PublicKey,
  shuttleAta: PublicKey,
  shuttleWalletAta: PublicKey,
  destinationAta: PublicKey,
  escrowIndex?: number,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const data =
    escrowIndex === undefined
      ? Buffer.from([14])
      : Buffer.from([14, escrowIndex]);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: rentReimbursement, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: false },
      { pubkey: shuttleAta, isSigner: false, isWritable: false },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
      { pubkey: MAGIC_CONTEXT_ID, isSigner: false, isWritable: true },
      { pubkey: MAGIC_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data,
  });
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
export function recoverAndCloseShuttleToOwnerIx(
  rentReimbursement: PublicKey,
  shuttleEphemeralAta: PublicKey,
  destinationAta: PublicKey,
  mint: PublicKey,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: rentReimbursement, isSigner: false, isWritable: true },
      { pubkey: shuttleEphemeralAta, isSigner: false, isWritable: true },
      { pubkey: shuttleAta, isSigner: false, isWritable: true },
      { pubkey: shuttleWalletAta, isSigner: false, isWritable: true },
      { pubkey: destinationAta, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([32]),
  });
}

/**
 * Withdraw SPL tokens from vault to user destination
 * @param owner - The owner account
 * @param mint - The mint account
 * @param amount - The amount of tokens to withdraw
 * @returns The withdraw SPL tokens instruction
 */
export function withdrawSplIx(
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
): TransactionInstruction {
  const [ephemeralAta] = deriveEphemeralAta(owner, mint);
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  const userDestAta = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    tokenProgram,
  );

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      { pubkey: vault, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: userDestAta, isSigner: false, isWritable: true },
      { pubkey: tokenProgram, isSigner: false, isWritable: false },
    ],
    // [WITHDRAW_OPCODE, amount(le u64)]
    data: encodeAmountInstructionData(3, amount),
  });
}

/**
 * Undelegate instruction
 * @param owner - The owner account
 * @param mint - The mint account
 * @returns The undelegate instruction
 */
export function undelegateIx(
  owner: PublicKey,
  mint: PublicKey,
): TransactionInstruction {
  const userAta = getAssociatedTokenAddressSync(mint, owner);
  const [ephemeralAta] = deriveEphemeralAta(owner, mint);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      {
        pubkey: owner,
        isSigner: true,
        isWritable: false,
      },
      {
        pubkey: userAta,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: ephemeralAta,
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: MAGIC_CONTEXT_ID,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: MAGIC_PROGRAM_ID,
        isSigner: false,
        isWritable: false,
      },
    ],
    data: Buffer.from([5]),
  });
}

/**
 * Create EATA permission
 * @param ephemeralAta - The ephemeral ATA account
 * @param payer - The payer account
 * @param bump - The bump
 * @param flags - The flags
 * @returns The create EATA permission instruction
 */
export function createEataPermissionIx(
  ephemeralAta: PublicKey,
  payer: PublicKey,
  flags: number = 0,
): TransactionInstruction {
  const permission = permissionPdaFromAccount(ephemeralAta);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      { pubkey: permission, isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: PERMISSION_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([6, flags]),
  });
}

/**
 * Reset EATA permission
 * @param ephemeralAta - The ephemeral ATA account
 * @param payer - The payer account
 * @param bump - The bump
 * @param flags - The flags
 * @returns The reset EATA permission instruction
 */
export function resetEataPermissionIx(
  ephemeralAta: PublicKey,
  payer: PublicKey,
  flags: number = 0,
): TransactionInstruction {
  const permission = permissionPdaFromAccount(ephemeralAta);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: ephemeralAta, isSigner: false, isWritable: false },
      { pubkey: permission, isSigner: false, isWritable: true },
      { pubkey: payer, isSigner: true, isWritable: false },
      { pubkey: PERMISSION_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([9, flags]),
  });
}

/**
 * Delegate EATA permission
 * @param payer - The payer account
 * @param ephemeralAta - The ephemeral ATA account
 * @param validator - The validator account
 * @returns The delegate EATA permission instruction
 */
export function delegateEataPermissionIx(
  payer: PublicKey,
  ephemeralAta: PublicKey,
  validator: PublicKey,
): TransactionInstruction {
  const permission = permissionPdaFromAccount(ephemeralAta);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      { pubkey: PERMISSION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: permission, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      {
        pubkey: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          permission,
          PERMISSION_PROGRAM_ID,
        ),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationRecordPdaFromDelegatedAccount(permission),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: delegationMetadataPdaFromDelegatedAccount(permission),
        isSigner: false,
        isWritable: true,
      },
      { pubkey: DELEGATION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: validator, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([7]),
  });
}

/**
 * Undelegate EATA permission
 * @param owner - The owner account
 * @param ephemeralAta - The ephemeral ATA account
 * @returns The undelegate EATA permission instruction
 */
export function undelegateEataPermissionIx(
  owner: PublicKey,
  ephemeralAta: PublicKey,
): TransactionInstruction {
  const permission = permissionPdaFromAccount(ephemeralAta);

  return new TransactionInstruction({
    programId: EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: owner, isSigner: true, isWritable: false },
      { pubkey: ephemeralAta, isSigner: false, isWritable: true },
      { pubkey: permission, isSigner: false, isWritable: true },
      { pubkey: PERMISSION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: MAGIC_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: MAGIC_CONTEXT_ID, isSigner: false, isWritable: true },
    ],
    data: Buffer.from([8]),
  });
}

// ---------------------------------------------------------------------------
// High-level SDK methods
// ---------------------------------------------------------------------------

export interface DelegateSplOptions {
  payer?: PublicKey;
  validator?: PublicKey;
  tokenProgram?: PublicKey;
  initIfMissing?: boolean;
  initVaultIfMissing?: boolean;
  initAtasIfMissing?: boolean;
  shuttleId?: number;
  escrowIndex?: number;
  idempotent?: boolean;
  private?: boolean;
}

export interface DelegateSplWithPrivateTransferOptions
  extends Omit<DelegateSplOptions, "private"> {
  minDelayMs?: bigint;
  maxDelayMs?: bigint;
  split?: number;
  exactOut?: boolean;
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
  exactOut?: boolean;
  clientRefId?: bigint;
}

export interface TransferSplOptions {
  visibility: TransferVisibility;
  fromBalance: TransferBalance;
  toBalance: TransferBalance;
  payer?: PublicKey;
  validator?: PublicKey;
  tokenProgram?: PublicKey;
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
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts?: DelegateSplOptions,
): Promise<TransactionInstruction[]> {
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initVaultIfMissing = opts?.initVaultIfMissing ?? initIfMissing;
  const isPrivate = opts?.private ?? false;

  const instructions: TransactionInstruction[] = [];

  const [ephemeralAta] = deriveEphemeralAta(owner, mint);
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  const ownerAta = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    tokenProgram,
  );

  if (initIfMissing) {
    instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
  }

  if (initVaultIfMissing) {
    instructions.push(
      initVaultIx(vault, mint, payer, tokenProgram),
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
    instructions.push(createEataPermissionIx(ephemeralAta, payer));
  }

  instructions.push(delegateEphemeralAtaIx(payer, ephemeralAta, validator));

  return instructions;
}

async function buildIdempotentDelegateSplInstructions(
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts?: DelegateSplOptions,
): Promise<TransactionInstruction[]> {
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initVaultIfMissing = opts?.initVaultIfMissing ?? false;
  const initAtasIfMissing = opts?.initAtasIfMissing ?? false;
  const isPrivate = opts?.private ?? false;
  const shuttleId = opts?.shuttleId ?? randomShuttleId();

  const instructions: TransactionInstruction[] = [];

  const [ephemeralAta] = deriveEphemeralAta(owner, mint);
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  const ownerAta = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    tokenProgram,
  );

  const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(
    owner,
    mint,
    shuttleId,
  );
  const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );

  if (initVaultIfMissing) {
    instructions.push(
      initVaultIx(vault, mint, payer, tokenProgram),
      initVaultAtaIx(payer, vaultAta, vault, mint, tokenProgram),
    );
  }

  if (initAtasIfMissing) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        payer,
        ownerAta,
        owner,
        mint,
        tokenProgram,
      ),
    );
  }

  if (initIfMissing) {
    instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
  }

  if (isPrivate) {
    instructions.push(createEataPermissionIx(ephemeralAta, payer));
  }

  instructions.push(delegateEphemeralAtaIx(payer, ephemeralAta, validator));

  if (amount > 0n) {
    instructions.push(
      setupAndDelegateShuttleEphemeralAtaWithMergeIx(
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
      delegateShuttleEphemeralAtaIx(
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
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts?: DelegateSplOptions,
): Promise<TransactionInstruction[]> {
  if (opts?.idempotent === false) {
    return buildDelegateSplInstructions(owner, mint, amount, opts);
  }

  return buildIdempotentDelegateSplInstructions(owner, mint, amount, opts);
}

export async function delegateSplWithPrivateTransfer(
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts?: DelegateSplWithPrivateTransferOptions,
): Promise<TransactionInstruction[]> {
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initVaultIfMissing = opts?.initVaultIfMissing ?? false;
  const initAtasIfMissing = opts?.initAtasIfMissing ?? false;
  const initTransferQueueIfMissing = opts?.initTransferQueueIfMissing ?? false;
  const shuttleId = opts?.shuttleId ?? randomShuttleId();
  const minDelayMs = opts?.minDelayMs ?? 0n;
  const maxDelayMs = opts?.maxDelayMs ?? minDelayMs;
  const split = opts?.split ?? 1;
  const exactOut = opts?.exactOut ?? true;
  const clientRefId = opts?.clientRefId;

  if (validator == null) {
    throw new Error("validator is required for encrypted private transfers");
  }

  const instructions: TransactionInstruction[] = [];

  const [ephemeralAta] = deriveEphemeralAta(owner, mint);
  const [vault] = deriveVault(mint);
  const vaultAta = deriveVaultAta(mint, vault, tokenProgram);
  const [queue] = deriveTransferQueue(mint, validator);
  const ownerAta = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    tokenProgram,
  );
  const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(
    owner,
    mint,
    shuttleId,
  );
  const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );

  if (initVaultIfMissing) {
    instructions.push(
      initVaultIx(vault, mint, payer, tokenProgram),
      initVaultAtaIx(payer, vaultAta, vault, mint, tokenProgram),
    );
  }

  if (initTransferQueueIfMissing) {
    instructions.push(
      toTransactionInstruction(
        initTransferQueueIx(
          payer,
          queue,
          mint,
          validator,
          undefined,
          tokenProgram,
        ),
      ),
    );
  }

  if (initAtasIfMissing) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        payer,
        ownerAta,
        owner,
        mint,
        tokenProgram,
      ),
    );
  }

  if (initIfMissing) {
    instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
  }

  instructions.push(
    delegateEphemeralAtaIx(payer, ephemeralAta, validator),
    depositAndDelegateShuttleEphemeralAtaWithMergeAndPrivateTransferIx(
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
      exactOut,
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
  from: PublicKey,
  to: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts: TransferSplOptions,
): Promise<TransactionInstruction[]> {
  const payer = opts.payer ?? from;
  const validator = opts.validator;
  const tokenProgram = opts.tokenProgram ?? TOKEN_PROGRAM_ID;
  const initIfMissing = opts.initIfMissing ?? false;
  const initAtasIfMissing = opts.initAtasIfMissing ?? false;
  const initVaultIfMissing = opts.initVaultIfMissing ?? false;
  const shuttleId = opts.shuttleId ?? randomShuttleId();
  const minDelayMs = opts.privateTransfer?.minDelayMs ?? 0n;
  const maxDelayMs = opts.privateTransfer?.maxDelayMs ?? minDelayMs;
  const split = opts.privateTransfer?.split ?? 1;
  const exactOut = opts.privateTransfer?.exactOut ?? true;
  const clientRefId = opts.privateTransfer?.clientRefId;

  const fromAta = () =>
    getAssociatedTokenAddressSync(mint, from, false, tokenProgram);
  const toAta = () =>
    getAssociatedTokenAddressSync(mint, to, false, tokenProgram);

  if (opts.fromBalance === "ephemeral") {
    switch (opts.visibility) {
      case "private":
        if (opts.toBalance === "base") {
          if (validator == null) {
            throw new Error(
              "validator is required for private ephemeral-to-base transfers",
            );
          }

          const [queue] = deriveTransferQueue(mint, validator);
          const vault = queue;
          const vaultAta = deriveQueueVaultAta(mint, validator, tokenProgram);
          const setupInstructions = initVaultIfMissing
            ? [
                toTransactionInstruction(
                  initTransferQueueIx(
                    payer,
                    queue,
                    mint,
                    validator,
                    undefined,
                    tokenProgram,
                  ),
                ),
              ]
            : [];

          return [
            ...setupInstructions,
            toTransactionInstruction(
              depositAndQueueTransferIx(
                queue,
                vault,
                mint,
                fromAta(),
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
            ),
          ];
        }

        if (opts.toBalance === "ephemeral") {
          return [
            ...(initIfMissing
              ? [ensureMagicAtaDestinationIx(payer, to, mint, tokenProgram)]
              : []),
            createTransferInstruction(
              fromAta(),
              toAta(),
              from,
              amount,
              [],
              tokenProgram,
            ),
          ];
        }

        break;

      case "public":
        if (opts.toBalance === "ephemeral") {
          return [
            ...(initIfMissing
              ? [ensureMagicAtaDestinationIx(payer, to, mint, tokenProgram)]
              : []),
            createTransferInstruction(
              fromAta(),
              toAta(),
              from,
              amount,
              [],
              tokenProgram,
            ),
          ];
        }

        break;
    }
  }

  const instructions: TransactionInstruction[] = [];

  if (initVaultIfMissing) {
    const [vault] = deriveVault(mint);
    const vaultAta = deriveVaultAta(mint, vault, tokenProgram);

    instructions.push(
      initVaultIx(vault, mint, payer, tokenProgram),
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

    const [queue] = deriveTransferQueue(mint, validator);

    instructions.push(
      toTransactionInstruction(
        initTransferQueueIx(
          payer,
          queue,
          mint,
          validator,
          undefined,
          tokenProgram,
        ),
      ),
    );
  }

  if (opts.fromBalance === "base" && initAtasIfMissing) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        payer,
        fromAta(),
        from,
        mint,
        tokenProgram,
      ),
    );
  }

  switch (opts.visibility) {
    case "private":
      if (opts.fromBalance === "base" && opts.toBalance === "base") {
        const [fromEphemeralAta] = deriveEphemeralAta(from, mint);
        const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(
          from,
          mint,
          shuttleId,
        );
        const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
        const shuttleWalletAta = deriveShuttleWalletAta(
          mint,
          shuttleEphemeralAta,
          tokenProgram,
        );

        return [
          ...instructions,
          initEphemeralAtaIx(fromEphemeralAta, from, mint, payer),
          delegateEphemeralAtaIx(payer, fromEphemeralAta, validator),
          depositAndDelegateShuttleEphemeralAtaWithMergeAndPrivateTransferIx(
            payer,
            shuttleEphemeralAta,
            shuttleAta,
            from,
            fromAta(),
            to,
            shuttleWalletAta,
            mint,
            shuttleId,
            amount,
            exactOut,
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
        const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(
          from,
          mint,
          shuttleId,
        );
        const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
        const shuttleWalletAta = deriveShuttleWalletAta(
          mint,
          shuttleEphemeralAta,
          tokenProgram,
        );

        if (opts.legacyCleartextDestination === true) {
          if (initIfMissing) {
            const [toEphemeralAta] = deriveEphemeralAta(to, mint);

            instructions.push(
              createAssociatedTokenAccountIdempotentInstruction(
                payer,
                toAta(),
                to,
                mint,
                tokenProgram,
              ),
              initEphemeralAtaIx(toEphemeralAta, to, mint, payer),
              createEataPermissionIx(toEphemeralAta, payer),
              delegateEphemeralAtaIx(payer, toEphemeralAta, validator),
            );
          }

          return [
            ...instructions,
            setupAndDelegateShuttleEphemeralAtaWithMergeIx(
              payer,
              shuttleEphemeralAta,
              shuttleAta,
              from,
              fromAta(),
              toAta(),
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
          depositAndDelegateShuttleWithMergeToEncryptedDestinationIx(
            payer,
            shuttleEphemeralAta,
            shuttleAta,
            from,
            fromAta(),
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

      // TODO: support private transfers from base balance to ephemeral balance.
      break;

    case "public":
      if (opts.fromBalance === "base" && opts.toBalance === "base") {
        return [
          ...instructions,
          createTransferInstruction(
            fromAta(),
            toAta(),
            from,
            amount,
            [],
            tokenProgram,
          ),
        ];
      }

      // TODO: support public transfers across base/ephemeral balance boundaries.
      break;
  }

  throw new Error(
    `transferSpl route not implemented: visibility=${opts.visibility}, fromBalance=${opts.fromBalance}, toBalance=${opts.toBalance}`,
  );
}

async function buildIdempotentWithdrawSplInstructions(
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts?: WithdrawSplOptions,
): Promise<TransactionInstruction[]> {
  const payer = opts?.payer ?? owner;
  const validator = opts?.validator;
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;
  const initIfMissing = opts?.initIfMissing ?? true;
  const initAtasIfMissing = opts?.initAtasIfMissing ?? false;
  const shuttleId = opts?.shuttleId ?? randomShuttleId();

  const instructions: TransactionInstruction[] = [];

  const [ephemeralAta] = deriveEphemeralAta(owner, mint);
  const ownerAta = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    tokenProgram,
  );
  const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(
    owner,
    mint,
    shuttleId,
  );
  const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
  const shuttleWalletAta = deriveShuttleWalletAta(
    mint,
    shuttleEphemeralAta,
    tokenProgram,
  );

  // A Magic ATA source exists only in the ER, so the base ATA that the
  // shuttle withdrawal settles into cannot be assumed to exist.
  if (initAtasIfMissing || opts?.magicAtaSource === true) {
    instructions.push(
      createAssociatedTokenAccountIdempotentInstruction(
        payer,
        ownerAta,
        owner,
        mint,
        tokenProgram,
      ),
    );
  }

  if (opts?.magicAtaSource !== true) {
    if (initIfMissing) {
      instructions.push(initEphemeralAtaIx(ephemeralAta, owner, mint, payer));
    }
    instructions.push(delegateEphemeralAtaIx(payer, ephemeralAta, validator));
  }

  instructions.push(
    withdrawThroughDelegatedShuttleWithMergeIx(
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
  owner: PublicKey,
  mint: PublicKey,
  amount: bigint,
  opts?: WithdrawSplOptions,
): Promise<TransactionInstruction[]> {
  const tokenProgram = opts?.tokenProgram ?? TOKEN_PROGRAM_ID;

  if (opts?.idempotent === false) {
    if (opts.magicAtaSource === true) {
      throw new Error(
        "magicAtaSource requires the idempotent shuttle withdrawal flow",
      );
    }
    const instructions: TransactionInstruction[] = [];
    if (opts?.initAtasIfMissing === true) {
      const payer = opts.payer ?? owner;
      const ownerAta = getAssociatedTokenAddressSync(
        mint,
        owner,
        false,
        tokenProgram,
      );
      instructions.push(
        createAssociatedTokenAccountIdempotentInstruction(
          payer,
          ownerAta,
          owner,
          mint,
          tokenProgram,
        ),
      );
    }
    instructions.push(withdrawSplIx(owner, mint, amount, tokenProgram));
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
): Buffer {
  const data = Buffer.alloc(1 + 8 + suffix.length);
  data[0] = discriminator;
  data.writeBigUInt64LE(amount, 1);
  if (suffix.length > 0) {
    data.set(suffix, 9);
  }
  return data;
}
