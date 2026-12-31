import { describe, it, expect } from "vitest";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  createDelegateInstruction,
  createTopUpEscrowInstruction,
  createCloseEscrowInstruction,
  type DelegateInstructionArgs,
} from "../instructions/delegation-program";
import {
  createCommitInstruction,
  createCommitAndUndelegateInstruction,
  closeMagicAtaInstruction,
  createMagicAtaInstruction,
  isMagicAtaTokenAccount,
  magicAtaAddress,
  MAGIC_ATA_CLOSE_AUTHORITY,
} from "../instructions/magic-program";
import {
  allocateTransferQueueIx,
  delegateEataPermissionIx,
  depositAndQueueTransferIx,
  delegateSpl,
  delegateSplWithPrivateTransfer,
  delegateTransferQueueIx,
  depositAndDelegateShuttleWithMergeToEncryptedDestinationIx,
  ensureMagicAtaDestinationIx,
  deriveEphemeralAta,
  deriveHydraCrankPda,
  deriveLamportsPda,
  deriveGroupReceipt,
  deriveQueueEphemeralAta,
  deriveQueueVaultAta,
  deriveStashPda,
  deriveTransferQueue,
  deriveRentPda,
  deriveShuttleAta,
  deriveShuttleEphemeralAta,
  deriveShuttleWalletAta,
  deriveVault,
  deriveVaultAta,
  ensureTransferQueueCrankIx,
  initEphemeralAtaIx,
  initTransferQueueIx,
  initVaultIx,
  initRentPdaIx,
  lamportsDelegatedTransferIx,
  processPendingTransferQueueRefillIx,
  recoverAndCloseShuttleToOwnerIx,
  schedulePrivateTransferIx,
  transferSpl,
  undelegateAndCloseShuttleEphemeralAtaIx,
  withdrawSplIx,
  withdrawSpl,
} from "../instructions/ephemeral-spl-token-program";
import {
  DELEGATION_PROGRAM_ID,
  EPHEMERAL_VAULT_ID,
  EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  HYDRA_PROGRAM_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  PERMISSION_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../constants";
import {
  delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount,
  permissionPdaFromAccount,
} from "../pda";

function readLengthPrefixedField(
  data: Uint8Array,
  offset: number,
): [Buffer, number] {
  const len = data[offset];
  const start = offset + 1;
  const end = start + len;
  return [Buffer.from(data.subarray(start, end)), end];
}

describe("Exposed Instructions (web3.js)", () => {
  const mockPublicKey = new PublicKey("11111111111111111111111111111111");

  const differentKey = new PublicKey("11111111111111111111111111111112");

  describe("delegate instruction", () => {
    it("should create a delegate instruction with correct parameters", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      expect(instruction.keys).toHaveLength(7);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBeGreaterThan(0);
      expect(instruction.programId.toBase58()).toBe(
        DELEGATION_PROGRAM_ID.toBase58(),
      );
    });

    it("should create a delegate instruction without validator", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      expect(instruction.keys).toHaveLength(7);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBeGreaterThan(0);
    });

    it("should include all required account keys", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      const keyCount = instruction.keys.length;
      expect(keyCount).toBe(7);

      // Verify all keys are AccountMeta objects with proper structure
      instruction.keys.forEach((key) => {
        expect(key.pubkey).toBeDefined();
        expect(key.isSigner).toBeDefined();
        expect(key.isWritable).toBeDefined();
      });
    });

    it("should serialize validator in args when provided in accounts", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
          validator: mockPublicKey,
        },
        args,
      );

      expect(instruction.keys).toHaveLength(7);
      expect(instruction.data).toBeDefined();
      // Validator should be serialized in args (1 byte discriminant + 32 bytes pubkey at the end)
      expect(instruction.data.length).toBeGreaterThanOrEqual(
        8 + 4 + 4 + 1 + 32,
      );
    });

    it("should allow validator override via args", () => {
      const validatorFromArgs = new PublicKey(
        "11111111111111111111111111111112",
      );
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
          validator: mockPublicKey,
        },
        {
          commitFrequencyMs: 1000,
          seeds: [],
          validator: validatorFromArgs,
        },
      );

      expect(instruction.keys).toHaveLength(7);
      // Args validator should override accounts validator
      expect(instruction.data).toBeDefined();
    });

    it("should support different account addresses", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const instruction1 = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );
      const instruction2 = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: differentKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      // Both should be valid instructions but with different account references
      expect(instruction1.data).toBeDefined();
      expect(instruction2.data).toBeDefined();
    });

    it("should handle various commitFrequencyMs values", () => {
      const frequencies = [0, 1000, 5000, 60000];

      frequencies.forEach((freq) => {
        const args: DelegateInstructionArgs = {
          commitFrequencyMs: freq,
          seeds: [],
        };
        const instruction = createDelegateInstruction(
          {
            payer: mockPublicKey,
            delegatedAccount: mockPublicKey,
            ownerProgram: mockPublicKey,
          },
          args,
        );

        expect(instruction.data).toBeDefined();
      });
    });

    it("should use default commitFrequencyMs when args not provided", () => {
      const instruction = createDelegateInstruction({
        payer: mockPublicKey,
        delegatedAccount: mockPublicKey,
        ownerProgram: mockPublicKey,
      });

      expect(instruction.data).toBeDefined();
      expect(instruction.keys).toHaveLength(7);
      expect(instruction.programId.toBase58()).toBe(
        DELEGATION_PROGRAM_ID.toBase58(),
      );
    });

    it("should handle multiple seeds", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      expect(instruction.data).toBeDefined();
    });

    it("should serialize commitFrequencyMs as u32", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      expect(instruction.data).toBeDefined();
      // Discriminator: 8 bytes, commitFrequencyMs: 4 bytes (u32), seeds length: 4 bytes
      const minSize = 8 + 4 + 4;
      expect(instruction.data.length).toBeGreaterThanOrEqual(minSize);

      // Check commitFrequencyMs value at offset 8
      expect(instruction.data.readUInt32LE(8)).toBe(1000);
    });

    it("should serialize with default commitFrequencyMs as max u32", () => {
      const instruction = createDelegateInstruction({
        payer: mockPublicKey,
        delegatedAccount: mockPublicKey,
        ownerProgram: mockPublicKey,
      });

      expect(instruction.data).toBeDefined();
      // Check default commitFrequencyMs (0xffffffff) at offset 8
      expect(instruction.data.readUInt32LE(8)).toBe(0xffffffff);
    });

    it("should serialize seeds array correctly", () => {
      const args: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])],
      };
      const instruction = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        args,
      );

      expect(instruction.data).toBeDefined();
      // Offset 12 should have seeds array length = 2
      expect(instruction.data.readUInt32LE(12)).toBe(2);
    });
  });

  describe("initRentPdaIx (Ephemeral SPL Token Program)", () => {
    it("should derive and initialize the global rent PDA", () => {
      const [rentPda] = deriveRentPda();
      const instruction = initRentPdaIx(mockPublicKey, rentPda);

      expect(instruction.programId.toBase58()).toBe(
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys).toHaveLength(3);
      expect(instruction.keys[0].pubkey.toBase58()).toBe(
        mockPublicKey.toBase58(),
      );
      expect(instruction.keys[0].isSigner).toBe(true);
      expect(instruction.keys[1].pubkey.toBase58()).toBe(rentPda.toBase58());
      expect(instruction.data).toEqual(Buffer.from([23]));
    });
  });

  describe("topUpEscrow instruction", () => {
    it.each([0n, 1n, 9007199254740993n, 0xffffffffffffffffn])(
      "should serialize bigint amount %s exactly",
      (amount) => {
        const instruction = createTopUpEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          mockPublicKey,
          amount,
        );
        expect(instruction.data.readBigUInt64LE(8)).toBe(amount);
      },
    );

    it.each([-1n, 0x10000000000000000n])(
      "should reject bigint amount outside u64: %s",
      (amount) => {
        expect(() =>
          createTopUpEscrowInstruction(
            mockPublicKey,
            mockPublicKey,
            mockPublicKey,
            amount,
          ),
        ).toThrow("amount must fit in u64");
      },
    );

    it("should create a topUpEscrow instruction with all parameters", () => {
      const instruction = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1000000,
        255,
      );

      expect(instruction.keys).toHaveLength(4);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBe(17);
      expect(instruction.programId.toBase58()).toBe(
        DELEGATION_PROGRAM_ID.toBase58(),
      );
    });

    it("should create a topUpEscrow instruction with default index", () => {
      const instruction = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1000000,
      );

      expect(instruction.keys).toHaveLength(4);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBe(17);

      // Check discriminator (first 8 bytes)
      expect(instruction.data[0]).toBe(9);
      for (let i = 1; i < 8; i++) {
        expect(instruction.data[i]).toBe(0);
      }

      // Check amount (u64 at offset 8)
      const amount = instruction.data.readBigUInt64LE(8);
      expect(amount).toBe(BigInt(1000000));

      // Check index defaults to 255 (u8 at offset 16)
      expect(instruction.data[16]).toBe(255);
    });

    it("should convert number amount to bigint internally", () => {
      const instruction = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1234567,
      );

      // Check amount is correctly serialized (u64 at offset 8)
      const amount = instruction.data.readBigUInt64LE(8);
      expect(amount).toBe(BigInt(1234567));
    });

    it("should handle custom index values", () => {
      const testIndices = [0, 1, 100, 254, 255];

      testIndices.forEach((index) => {
        const instruction = createTopUpEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          mockPublicKey,
          1000000,
          index,
        );

        expect(instruction.data[16]).toBe(index);
      });
    });

    it("should handle zero amount", () => {
      const instruction = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        0,
      );

      const amount = instruction.data.readBigUInt64LE(8);
      expect(amount).toBe(BigInt(0));
    });

    it("should handle large amounts", () => {
      const largeAmount = 9007199254740991; // Max safe integer in JS

      const instruction = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        largeAmount,
      );

      const amount = instruction.data.readBigUInt64LE(8);
      expect(amount).toBe(BigInt(largeAmount));
    });

    it("should reject invalid amount and index values", () => {
      expect(() =>
        createTopUpEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          mockPublicKey,
          -1,
        ),
      ).toThrow("amount must be a non-negative safe integer");
      expect(() =>
        createTopUpEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          mockPublicKey,
          Number.MAX_SAFE_INTEGER + 1,
        ),
      ).toThrow("amount must be a non-negative safe integer");
      expect(() =>
        createTopUpEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          mockPublicKey,
          1,
          256,
        ),
      ).toThrow("index must fit in u8");
      expect(() =>
        createTopUpEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          mockPublicKey,
          1,
          1.5,
        ),
      ).toThrow("index must fit in u8");
    });

    it("should include correct account keys", () => {
      const instruction = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1000000,
      );

      expect(instruction.keys.length).toBe(4);
      instruction.keys.forEach((key) => {
        expect(key.pubkey).toBeDefined();
        expect(typeof key.isSigner).toBe("boolean");
        expect(typeof key.isWritable).toBe("boolean");
      });
    });

    it("should use consistent data format for the same params", () => {
      const instruction1 = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1000000,
      );
      const instruction2 = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1000000,
      );

      expect(instruction1.data).toEqual(instruction2.data);
    });
  });

  describe("closeEscrow instruction", () => {
    it("should create a closeEscrow instruction with all parameters", () => {
      const instruction = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        255,
      );

      expect(instruction.keys).toHaveLength(3);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBe(9);
      expect(instruction.programId.toBase58()).toBe(
        DELEGATION_PROGRAM_ID.toBase58(),
      );
    });

    it("should create a closeEscrow instruction with default index", () => {
      const instruction = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
      );

      expect(instruction.keys).toHaveLength(3);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBe(9);

      // Check discriminator (first 8 bytes)
      expect(instruction.data[0]).toBe(11);
      for (let i = 1; i < 8; i++) {
        expect(instruction.data[i]).toBe(0);
      }

      // Check index defaults to 255 (u8 at offset 8)
      expect(instruction.data[8]).toBe(255);
    });

    it("should handle custom index values", () => {
      const testIndices = [0, 1, 100, 254, 255];

      testIndices.forEach((index) => {
        const instruction = createCloseEscrowInstruction(
          mockPublicKey,
          mockPublicKey,
          index,
        );

        expect(instruction.data[8]).toBe(index);
      });
    });

    it("should include correct account keys", () => {
      const instruction = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
      );

      expect(instruction.keys.length).toBe(3);
      instruction.keys.forEach((key) => {
        expect(key.pubkey).toBeDefined();
        expect(typeof key.isSigner).toBe("boolean");
        expect(typeof key.isWritable).toBe("boolean");
      });
    });

    it("should use consistent data format for the same params", () => {
      const instruction1 = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
      );
      const instruction2 = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
      );

      expect(instruction1.data).toEqual(instruction2.data);
    });

    it("should have correct discriminator", () => {
      const instruction = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
      );

      // Discriminator should be 11 for closeEphemeralBalance
      expect(instruction.data[0]).toBe(11);
    });
  });

  describe("Cross-instruction consistency", () => {
    it("should all target the same delegation program", () => {
      const delegateArgs: DelegateInstructionArgs = {
        commitFrequencyMs: 1000,
        seeds: [],
      };
      const delegateInstr = createDelegateInstruction(
        {
          payer: mockPublicKey,
          delegatedAccount: mockPublicKey,
          ownerProgram: mockPublicKey,
        },
        delegateArgs,
      );

      const topUpInstr = createTopUpEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
        mockPublicKey,
        1000000,
      );

      const closeInstr = createCloseEscrowInstruction(
        mockPublicKey,
        mockPublicKey,
      );

      const programId = DELEGATION_PROGRAM_ID.toBase58();
      expect(delegateInstr.programId.toBase58()).toBe(programId);
      expect(topUpInstr.programId.toBase58()).toBe(programId);
      expect(closeInstr.programId.toBase58()).toBe(programId);
    });
  });

  describe("scheduleCommit instruction (Magic Program)", () => {
    it("should create a scheduleCommit instruction with required parameters", () => {
      const instruction = createCommitInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      expect(instruction.keys).toHaveLength(3);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBe(4);
      expect(instruction.programId.toBase58()).toBe(
        MAGIC_PROGRAM_ID.toBase58(),
      );
    });

    it("should have correct discriminator", () => {
      const instruction = createCommitInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      // Discriminator should be [1,0,0,0] for scheduleCommit
      expect(instruction.data.readUInt32LE(0)).toBe(1);
    });

    it("should include payer as signer and writable", () => {
      const instruction = createCommitInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      expect(instruction.keys[0].pubkey.toBase58()).toBe(
        mockPublicKey.toBase58(),
      );
      expect(instruction.keys[0].isSigner).toBe(true);
      expect(instruction.keys[0].isWritable).toBe(true);
    });

    it("should include magic context as writable", () => {
      const instruction = createCommitInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      expect(instruction.keys[1].pubkey.toBase58()).toBe(
        MAGIC_CONTEXT_ID.toBase58(),
      );
      expect(instruction.keys[1].isSigner).toBe(false);
      expect(instruction.keys[1].isWritable).toBe(true);
    });

    it("should include accounts to commit as readonly", () => {
      const accountsToCommit = [
        new PublicKey("11111111111111111111111111111113"),
        new PublicKey("11111111111111111111111111111114"),
      ];
      const instruction = createCommitInstruction(
        mockPublicKey,
        accountsToCommit,
      );

      expect(instruction.keys).toHaveLength(4);
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        accountsToCommit[0].toBase58(),
      );
      expect(instruction.keys[2].isSigner).toBe(false);
      expect(instruction.keys[2].isWritable).toBe(false);
      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        accountsToCommit[1].toBase58(),
      );
    });

    it("should handle single account to commit", () => {
      const instruction = createCommitInstruction(mockPublicKey, [
        differentKey,
      ]);

      expect(instruction.keys).toHaveLength(3);
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        differentKey.toBase58(),
      );
    });

    it("should handle multiple accounts to commit", () => {
      const accounts = [
        new PublicKey("11111111111111111111111111111113"),
        new PublicKey("11111111111111111111111111111114"),
        new PublicKey("11111111111111111111111111111115"),
      ];
      const instruction = createCommitInstruction(mockPublicKey, accounts);

      expect(instruction.keys).toHaveLength(5);
      accounts.forEach((account, index) => {
        expect(instruction.keys[2 + index].pubkey.toBase58()).toBe(
          account.toBase58(),
        );
      });
    });
  });

  describe("Magic ATA helpers (Magic Program)", () => {
    it("should build the tag-15 instruction", () => {
      const walletOwner = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const ata = magicAtaAddress(walletOwner, mint);
      const instruction = createMagicAtaInstruction(
        mockPublicKey,
        walletOwner,
        mint,
      );

      expect(instruction.programId.equals(MAGIC_PROGRAM_ID)).toBe(true);
      expect(instruction.keys).toHaveLength(4);
      expect(instruction.keys[0]).toMatchObject({
        isSigner: true,
        isWritable: false,
      });
      expect(instruction.keys[1].pubkey.equals(ata)).toBe(true);
      expect(instruction.keys[1].isWritable).toBe(true);
      expect(instruction.data).toHaveLength(36);
      expect(instruction.data.readUInt32LE(0)).toBe(15);
      expect(instruction.data.subarray(4, 36)).toEqual(walletOwner.toBuffer());
    });

    it("should build the tag-26 close instruction", () => {
      const owner = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const ata = magicAtaAddress(owner, mint);
      const instruction = closeMagicAtaInstruction(owner, mint);

      expect(instruction.programId.equals(MAGIC_PROGRAM_ID)).toBe(true);
      expect(instruction.keys).toHaveLength(2);
      expect(instruction.keys[0]).toMatchObject({
        isSigner: true,
        isWritable: false,
      });
      expect(instruction.keys[0].pubkey.equals(owner)).toBe(true);
      expect(instruction.keys[1].pubkey.equals(ata)).toBe(true);
      expect(instruction.keys[1].isWritable).toBe(true);
      expect(instruction.data).toHaveLength(4);
      expect(instruction.data.readUInt32LE(0)).toBe(26);
    });

    it("should derive the canonical ATA address", () => {
      const walletOwner = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const [ata] = PublicKey.findProgramAddressSync(
        [walletOwner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
        new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
      );
      const derivedAta = magicAtaAddress(walletOwner, mint);

      expect(derivedAta.toBase58()).toBe(ata.toBase58());
    });

    it("should detect Magic ATA token accounts", () => {
      const data = Buffer.alloc(165);
      data.writeUInt32LE(1, 129);
      MAGIC_ATA_CLOSE_AUTHORITY.toBuffer().copy(data, 133);

      expect(isMagicAtaTokenAccount(data)).toBe(true);
      data.writeUInt32LE(0, 129);
      expect(isMagicAtaTokenAccount(data)).toBe(false);
      expect(isMagicAtaTokenAccount(Buffer.alloc(164))).toBe(false);
    });
  });

  describe("scheduleCommitAndUndelegate instruction (Magic Program)", () => {
    it("should create a scheduleCommitAndUndelegate instruction with required parameters", () => {
      const instruction = createCommitAndUndelegateInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      expect(instruction.keys).toHaveLength(3);
      expect(instruction.data).toBeDefined();
      expect(instruction.data.length).toBe(4);
      expect(instruction.programId.toBase58()).toBe(
        MAGIC_PROGRAM_ID.toBase58(),
      );
    });

    it("should have correct discriminator", () => {
      const instruction = createCommitAndUndelegateInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      // Discriminator should be [2,0,0,0] for scheduleCommitAndUndelegate
      expect(instruction.data.readUInt32LE(0)).toBe(2);
    });

    it("should include payer as signer and writable", () => {
      const instruction = createCommitAndUndelegateInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      expect(instruction.keys[0].pubkey.toBase58()).toBe(
        mockPublicKey.toBase58(),
      );
      expect(instruction.keys[0].isSigner).toBe(true);
      expect(instruction.keys[0].isWritable).toBe(true);
    });

    it("should include magic context as writable", () => {
      const instruction = createCommitAndUndelegateInstruction(mockPublicKey, [
        mockPublicKey,
      ]);

      expect(instruction.keys[1].pubkey.toBase58()).toBe(
        MAGIC_CONTEXT_ID.toBase58(),
      );
      expect(instruction.keys[1].isSigner).toBe(false);
      expect(instruction.keys[1].isWritable).toBe(true);
    });

    it("should include accounts to commit and undelegate as writable", () => {
      const accountsToCommitAndUndelegate = [
        new PublicKey("11111111111111111111111111111113"),
        new PublicKey("11111111111111111111111111111114"),
      ];
      const instruction = createCommitAndUndelegateInstruction(
        mockPublicKey,
        accountsToCommitAndUndelegate,
      );

      expect(instruction.keys).toHaveLength(4);
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        accountsToCommitAndUndelegate[0].toBase58(),
      );
      expect(instruction.keys[2].isSigner).toBe(false);
      expect(instruction.keys[2].isWritable).toBe(true);
      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        accountsToCommitAndUndelegate[1].toBase58(),
      );
      expect(instruction.keys[3].isWritable).toBe(true);
    });

    it("should mark every delegated PDA writable across multiple accounts", () => {
      const delegatedAccounts = [
        new PublicKey("11111111111111111111111111111113"),
        new PublicKey("11111111111111111111111111111114"),
        new PublicKey("11111111111111111111111111111115"),
      ];
      const instruction = createCommitAndUndelegateInstruction(
        mockPublicKey,
        delegatedAccounts,
      );

      expect(instruction.keys).toHaveLength(5);
      delegatedAccounts.forEach((_, index) => {
        expect(instruction.keys[2 + index].isWritable).toBe(true);
      });
    });

    it("should handle single account to commit and undelegate", () => {
      const instruction = createCommitAndUndelegateInstruction(mockPublicKey, [
        differentKey,
      ]);

      expect(instruction.keys).toHaveLength(3);
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        differentKey.toBase58(),
      );
    });

    it("should handle multiple accounts to commit and undelegate", () => {
      const accounts = [
        new PublicKey("11111111111111111111111111111113"),
        new PublicKey("11111111111111111111111111111114"),
        new PublicKey("11111111111111111111111111111115"),
      ];
      const instruction = createCommitAndUndelegateInstruction(
        mockPublicKey,
        accounts,
      );

      expect(instruction.keys).toHaveLength(5);
      accounts.forEach((account, index) => {
        expect(instruction.keys[2 + index].pubkey.toBase58()).toBe(
          account.toBase58(),
        );
      });
    });
  });

  describe("delegateSpl (Ephemeral SPL Token Program)", () => {
    const owner = new PublicKey("11111111111111111111111111111113");
    const mint = new PublicKey("11111111111111111111111111111114");
    const validator = new PublicKey("11111111111111111111111111111115");

    it("should not delegate the vault eata when initializing the vault in legacy flow", async () => {
      const [vault] = deriveVault(mint);
      const [vaultEphemeralAta] = deriveEphemeralAta(vault, mint);

      const instructions = await delegateSpl(owner, mint, 1n, {
        validator,
        initIfMissing: true,
        initVaultIfMissing: true,
        idempotent: false,
      });

      expect(
        instructions.find(
          (ix) =>
            ix.data[0] === 4 && ix.keys[1]?.pubkey.equals(vaultEphemeralAta),
        ),
      ).toBeUndefined();
    });

    it("should not delegate the vault eata when initializing the vault in idempotent flow", async () => {
      const [vault] = deriveVault(mint);
      const [vaultEphemeralAta] = deriveEphemeralAta(vault, mint);

      const instructions = await delegateSpl(owner, mint, 1n, {
        validator,
        initVaultIfMissing: true,
        shuttleId: 7,
      });

      expect(
        instructions.find(
          (ix) =>
            ix.data[0] === 4 && ix.keys[1]?.pubkey.equals(vaultEphemeralAta),
        ),
      ).toBeUndefined();
    });

    it("should use setup_and_delegate_shuttle_with_merge in idempotent flow when amount is nonzero", async () => {
      const instructions = await delegateSpl(owner, mint, 1n, {
        validator,
        shuttleId: 7,
      });

      const setupAndDelegateInstruction = instructions.find(
        (ix) => ix.data[0] === 24,
      );

      expect(setupAndDelegateInstruction).toBeDefined();
      if (setupAndDelegateInstruction == null) {
        throw new Error("Expected setup_and_delegate instruction");
      }
      expect(setupAndDelegateInstruction?.keys).toHaveLength(19);
      expect(instructions.find((ix) => ix.data[0] === 11)).toBeUndefined();
      expect(
        Buffer.from(setupAndDelegateInstruction.data).readBigUInt64LE(5),
      ).toBe(1n);
      expect(
        Buffer.from(setupAndDelegateInstruction.data.subarray(13)).equals(
          validator.toBuffer(),
        ),
      ).toBe(true);
    });

    it("should use the token program override in idempotent flow", async () => {
      const [vault] = deriveVault(mint);
      const vaultAta = deriveVaultAta(mint, vault, TOKEN_2022_PROGRAM_ID);

      const instructions = await delegateSpl(owner, mint, 1n, {
        validator,
        initVaultIfMissing: true,
        initAtasIfMissing: true,
        shuttleId: 7,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      });
      const setupAndDelegateInstruction = instructions.find(
        (ix) => ix.data[0] === 24,
      );

      expect(instructions[0].keys[4].pubkey.toBase58()).toBe(
        vaultAta.toBase58(),
      );
      expect(instructions[0].keys[5].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(instructions[1].keys[1].pubkey.toBase58()).toBe(
        vaultAta.toBase58(),
      );
      expect(instructions[1].keys[5].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(setupAndDelegateInstruction?.keys[15].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(setupAndDelegateInstruction?.keys[18].pubkey.toBase58()).toBe(
        vaultAta.toBase58(),
      );
    });

    it("should keep the shuttle eata writable in the zero-amount shuttle setup flow", async () => {
      const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(owner, mint, 7);
      const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);

      const instructions = await delegateSpl(owner, mint, 0n, {
        validator,
        shuttleId: 7,
      });

      const initShuttleInstruction = instructions.find(
        (ix) => ix.data[0] === 11,
      );
      const delegateShuttleInstruction = instructions.find(
        (ix) => ix.data[0] === 13,
      );

      expect(initShuttleInstruction).toBeDefined();
      expect(delegateShuttleInstruction).toBeDefined();
      expect(initShuttleInstruction?.keys[2].pubkey.toBase58()).toBe(
        shuttleAta.toBase58(),
      );
      expect(delegateShuttleInstruction?.keys[2].pubkey.toBase58()).toBe(
        shuttleAta.toBase58(),
      );
      expect(initShuttleInstruction?.keys[2].isWritable).toBe(true);
      expect(delegateShuttleInstruction?.keys[2].isWritable).toBe(true);
    });
  });

  describe("delegateSplWithPrivateTransfer (Ephemeral SPL Token Program)", () => {
    const owner = new PublicKey("11111111111111111111111111111113");
    const mint = new PublicKey("11111111111111111111111111111114");
    const validator = Keypair.generate().publicKey;

    it("should use the private transfer shuttle flow", async () => {
      const instructions = await delegateSplWithPrivateTransfer(
        owner,
        mint,
        1n,
        {
          validator,
          shuttleId: 7,
          initTransferQueueIfMissing: true,
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
          exactOut: false,
        },
      );

      const privateTransferInstruction = instructions.find(
        (ix) => ix.data[0] === 25,
      );

      expect(instructions.find((ix) => ix.data[0] === 12)).toBeDefined();
      expect(privateTransferInstruction).toBeDefined();
      if (privateTransferInstruction == null) {
        throw new Error("Expected private transfer instruction");
      }
      expect(privateTransferInstruction?.keys).toHaveLength(19);
      const data = Buffer.from(privateTransferInstruction.data);
      expect(data.readUInt32LE(1)).toBe(7);
      expect(data.readBigUInt64LE(5)).toBe(1n);
      expect(data[13]).toBe(0);

      const destinationField = data.subarray(14, 14 + 80);
      const validatorField = data.subarray(14 + 80 + 1, 14 + 80 + 1 + 32);

      const [suffixField, endOffset] = readLengthPrefixedField(
        data,
        14 + 80 + 1 + 32,
      );

      expect(validatorField.equals(validator.toBuffer())).toBe(true);
      expect(destinationField).toHaveLength(80);
      expect(suffixField).toHaveLength(68);
      expect(endOffset).toBe(data.length);
    });

    it("should not delegate the vault eata when initializing the vault", async () => {
      const [vault] = deriveVault(mint);
      const [vaultEphemeralAta] = deriveEphemeralAta(vault, mint);

      const instructions = await delegateSplWithPrivateTransfer(
        owner,
        mint,
        1n,
        {
          validator,
          shuttleId: 7,
          initVaultIfMissing: true,
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      );

      expect(
        instructions.find(
          (ix) =>
            ix.data[0] === 4 && ix.keys[1]?.pubkey.equals(vaultEphemeralAta),
        ),
      ).toBeUndefined();
    });
  });

  describe("withdrawSpl (Ephemeral SPL Token Program)", () => {
    const owner = new PublicKey("11111111111111111111111111111113");
    const mint = new PublicKey("11111111111111111111111111111114");
    const validator = new PublicKey("11111111111111111111111111111115");

    it("should use the delegated shuttle withdrawal flow when idempotent", async () => {
      const instructions = await withdrawSpl(owner, mint, 1n, {
        validator,
        shuttleId: 7,
      });

      const withdrawInstruction = instructions.find((ix) => ix.data[0] === 26);

      expect(withdrawInstruction).toBeDefined();
      expect(withdrawInstruction?.keys).toHaveLength(16);
      expect(instructions.find((ix) => ix.data[0] === 3)).toBeUndefined();
    });

    it("should use the token program override when idempotent", async () => {
      const instructions = await withdrawSpl(owner, mint, 1n, {
        validator,
        initAtasIfMissing: true,
        shuttleId: 7,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
      });

      const ataInstruction = instructions.find((ix) =>
        ix.keys[5]?.pubkey.equals(TOKEN_2022_PROGRAM_ID),
      );
      const withdrawInstruction = instructions.find((ix) => ix.data[0] === 26);

      expect(ataInstruction).toBeDefined();
      expect(withdrawInstruction?.keys[15].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
    });

    it("should fall back to the legacy withdraw instruction when idempotent is false", async () => {
      const instructions = await withdrawSpl(owner, mint, 1n, {
        idempotent: false,
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(3);
    });

    it("should skip eATA instructions for a Magic ATA source", async () => {
      const instructions = await withdrawSpl(owner, mint, 1n, {
        validator,
        shuttleId: 7,
        magicAtaSource: true,
      });

      // The base ATA create is implied by a Magic ATA source: the balance
      // exists only in the ER, so the base ATA cannot be assumed.
      expect(instructions).toHaveLength(2);
      expect(instructions[1].data[0]).toBe(26);
      expect(instructions[1].keys).toHaveLength(16);
      expect(
        instructions.find((ix) =>
          ix.programId.equals(EPHEMERAL_SPL_TOKEN_PROGRAM_ID),
        ),
      ).toBe(instructions[1]);
    });

    it("should reject a Magic ATA source in the legacy flow", async () => {
      await expect(
        withdrawSpl(owner, mint, 1n, {
          idempotent: false,
          magicAtaSource: true,
        }),
      ).rejects.toThrow(
        "magicAtaSource requires the idempotent shuttle withdrawal flow",
      );
    });
  });

  describe("lamportsDelegatedTransferIx (Ephemeral SPL Token Program)", () => {
    const payer = Keypair.generate().publicKey;
    const destination = Keypair.generate().publicKey;
    const salt = new Uint8Array(Array.from({ length: 32 }, (_, i) => i));

    it("should derive the lamports PDA and encode the sponsored delegated transfer instruction", () => {
      const [rentPda] = deriveRentPda();
      const [lamportsPda] = deriveLamportsPda(payer, destination, salt);
      const destinationDelegationRecord =
        delegationRecordPdaFromDelegatedAccount(destination);

      const instruction = lamportsDelegatedTransferIx(
        payer,
        destination,
        25n,
        salt,
      );

      expect(instruction.programId.toBase58()).toBe(
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys).toHaveLength(11);
      expect(instruction.keys[0]).toMatchObject({
        pubkey: payer,
        isSigner: true,
        isWritable: true,
      });
      expect(instruction.keys[1].pubkey.toBase58()).toBe(rentPda.toBase58());
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        lamportsPda.toBase58(),
      );
      expect(instruction.keys[9]).toMatchObject({
        pubkey: destination,
        isSigner: false,
        isWritable: true,
      });
      expect(instruction.keys[10]).toMatchObject({
        pubkey: destinationDelegationRecord,
        isSigner: false,
        isWritable: false,
      });

      const data = Buffer.from(instruction.data);
      expect(data[0]).toBe(20);
      expect(data.readBigUInt64LE(1)).toBe(25n);
      expect(Buffer.from(data.subarray(9, 41)).equals(Buffer.from(salt))).toBe(
        true,
      );
      expect(data).toHaveLength(41);
    });
  });

  describe("depositAndDelegateShuttleWithMergeToEncryptedDestinationIx (Ephemeral SPL Token Program)", () => {
    const payer = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const destinationOwner = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const validator = Keypair.generate().publicKey;
    const shuttleId = 5;

    function buildIx(amount: bigint, withValidator?: PublicKey) {
      const [shuttleEphemeralAta] = deriveShuttleEphemeralAta(
        owner,
        mint,
        shuttleId,
      );
      const [shuttleAta] = deriveShuttleAta(shuttleEphemeralAta, mint);
      return depositAndDelegateShuttleWithMergeToEncryptedDestinationIx(
        payer,
        shuttleEphemeralAta,
        shuttleAta,
        owner,
        Keypair.generate().publicKey,
        destinationOwner,
        Keypair.generate().publicKey,
        mint,
        shuttleId,
        amount,
        withValidator,
      );
    }

    it("should encode instruction 34 with four encrypted destination fields", () => {
      const ix = buildIx(25n, validator);
      const data = Buffer.from(ix.data);

      expect(ix.programId.equals(EPHEMERAL_SPL_TOKEN_PROGRAM_ID)).toBe(true);
      expect(ix.keys).toHaveLength(18);
      expect(data).toHaveLength(1 + 4 + 8 + 2 * 80 + 1 + 32);
      expect(data[0]).toBe(34);
      expect(data.readUInt32LE(1)).toBe(shuttleId);
      expect(data.readBigUInt64LE(5)).toBe(25n);
      expect(data[data.length - 33]).toBe(1);
      expect(data.subarray(data.length - 32).equals(validator.toBuffer())).toBe(
        true,
      );

      // The ciphertexts are randomized per call and never equal plaintext.
      expect(data.includes(destinationOwner.toBuffer())).toBe(false);
      expect(
        ix.keys.find((key) => key.pubkey.equals(destinationOwner)),
      ).toBeUndefined();
    });

    it("should reject zero amounts", () => {
      expect(() => buildIx(0n, validator)).toThrow("amount must be positive");
    });

    it("should require a validator", () => {
      expect(() => buildIx(25n)).toThrow(
        "validator is required for encrypted private transfers",
      );
    });
  });

  describe("ensureMagicAtaDestinationIx (Ephemeral SPL Token Program)", () => {
    it("should encode instruction 36 with the derived destination ATA", () => {
      const payer = Keypair.generate().publicKey;
      const destinationOwner = Keypair.generate().publicKey;
      const mint = Keypair.generate().publicKey;

      const ix = ensureMagicAtaDestinationIx(payer, destinationOwner, mint);

      expect(ix.programId.equals(EPHEMERAL_SPL_TOKEN_PROGRAM_ID)).toBe(true);
      expect(Buffer.from(ix.data)).toEqual(Buffer.from([36]));
      expect(ix.keys).toHaveLength(6);
      expect(ix.keys[0].pubkey.toBase58()).toBe(payer.toBase58());
      expect(ix.keys[0].isSigner).toBe(true);
      expect(ix.keys[1].pubkey.toBase58()).toBe(destinationOwner.toBase58());
      expect(ix.keys[2].isWritable).toBe(true);
      expect(ix.keys[5].pubkey.equals(MAGIC_PROGRAM_ID)).toBe(true);
    });
  });

  describe("transferSpl (Ephemeral SPL Token Program)", () => {
    const from = Keypair.generate().publicKey;
    const to = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const validator = Keypair.generate().publicKey;

    it("should build base-to-base stealth transfers to off-curve pool PDAs", async () => {
      const [stealthPool] = PublicKey.findProgramAddressSync(
        [Buffer.from("stealth_pool"), mint.toBuffer()],
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
      );
      const [fromEphemeralAta] = deriveEphemeralAta(from, mint);

      expect(PublicKey.isOnCurve(stealthPool.toBuffer())).toBe(false);

      const instructions = await transferSpl(from, stealthPool, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "base",
        validator,
        shuttleId: 7,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      });

      expect(instructions).toHaveLength(3);
      expect(instructions[0].data[0]).toBe(0);
      expect(instructions[0].keys[0].pubkey.toBase58()).toBe(
        fromEphemeralAta.toBase58(),
      );
      expect(instructions[1].data[0]).toBe(4);
      expect(instructions[2].data[0]).toBe(25);
      expect(instructions[2].keys).toHaveLength(19);

      const data = Buffer.from(instructions[2].data);
      expect(data.readUInt32LE(1)).toBe(7);
      expect(data.readBigUInt64LE(5)).toBe(25n);

      const [suffixField, endOffset] = readLengthPrefixedField(
        data,
        14 + 80 + 1 + 32,
      );
      expect(suffixField).toHaveLength(68);
      expect(endOffset).toBe(data.length);
    });

    it("should use the shuttle private transfer instruction for private base-to-base transfers", async () => {
      const [fromEphemeralAta] = deriveEphemeralAta(from, mint);
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "base",
        validator,
        shuttleId: 7,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      });

      expect(instructions).toHaveLength(3);
      expect(instructions[0].data[0]).toBe(0);
      expect(instructions[0].keys[0].pubkey.toBase58()).toBe(
        fromEphemeralAta.toBase58(),
      );
      expect(instructions[1].data[0]).toBe(4);
      expect(instructions[1].keys[1].pubkey.toBase58()).toBe(
        fromEphemeralAta.toBase58(),
      );
      const data = Buffer.from(instructions[2].data);
      expect(data[0]).toBe(25);
      expect(instructions[2].keys).toHaveLength(19);
      expect(data.readUInt32LE(1)).toBe(7);
      expect(data.readBigUInt64LE(5)).toBe(25n);

      const destinationField = data.subarray(14, 14 + 80);
      const validatorField = data.subarray(14 + 80 + 1, 14 + 80 + 1 + 32);
      const [suffixField, endOffset] = readLengthPrefixedField(
        data,
        14 + 80 + 1 + 32,
      );

      expect(validatorField.equals(validator.toBuffer())).toBe(true);
      expect(destinationField).toHaveLength(80);
      expect(suffixField).toHaveLength(68);
      expect(endOffset).toBe(data.length);
    });

    it("should append clientRefId to the encrypted private transfer suffix when provided", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "base",
        validator,
        shuttleId: 7,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
          clientRefId: 42n,
        },
      });

      const data = Buffer.from(instructions[2].data);
      const [suffixField] = readLengthPrefixedField(data, 14 + 80 + 1 + 32);

      expect(suffixField).toHaveLength(76);
    });

    it("should initialize the destination ATA and vault when requested", async () => {
      const [queue] = deriveTransferQueue(mint, validator);
      const [queueEphemeralAta] = deriveQueueEphemeralAta(mint, validator);
      const [fromEphemeralAta] = deriveEphemeralAta(from, mint);

      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "base",
        validator,
        shuttleId: 7,
        initIfMissing: true,
        initVaultIfMissing: true,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      });

      expect(instructions).toHaveLength(6);
      expect(instructions[0].data[0]).toBe(1);
      expect(instructions[1].data[0]).toBe(1);
      expect(instructions[2].data[0]).toBe(12);
      expect(instructions[2].keys[1].pubkey.toBase58()).toBe(queue.toBase58());
      expect(instructions[2].keys[7].pubkey.toBase58()).toBe(
        queueEphemeralAta.toBase58(),
      );
      expect(instructions[3].data[0]).toBe(0);
      expect(instructions[3].keys[0].pubkey.toBase58()).toBe(
        fromEphemeralAta.toBase58(),
      );
      expect(instructions[4].data[0]).toBe(4);
      expect(instructions[4].keys[1].pubkey.toBase58()).toBe(
        fromEphemeralAta.toBase58(),
      );
      expect(instructions[5].data[0]).toBe(25);
    });

    it("should use the token program override when initializing the vault", async () => {
      const [vault] = deriveVault(mint);
      const vaultAta = deriveVaultAta(mint, vault, TOKEN_2022_PROGRAM_ID);
      const queueVaultAta = deriveQueueVaultAta(
        mint,
        validator,
        TOKEN_2022_PROGRAM_ID,
      );

      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "base",
        validator,
        shuttleId: 7,
        initVaultIfMissing: true,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      });

      expect(instructions).toHaveLength(6);
      expect(instructions[0].keys[4].pubkey.toBase58()).toBe(
        vaultAta.toBase58(),
      );
      expect(instructions[0].keys[5].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(instructions[1].keys[1].pubkey.toBase58()).toBe(
        vaultAta.toBase58(),
      );
      expect(instructions[1].keys[5].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(instructions[2].keys[8].pubkey.toBase58()).toBe(
        queueVaultAta.toBase58(),
      );
      expect(instructions[2].keys[9].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(instructions[5].keys[14].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
      expect(instructions[5].keys[17].pubkey.toBase58()).toBe(
        vaultAta.toBase58(),
      );
    });

    it("should prepend source ATA creation when initAtasIfMissing is set on base-source transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "public",
        fromBalance: "base",
        toBalance: "base",
        initAtasIfMissing: true,
      });

      expect(instructions).toHaveLength(2);
      expect(instructions[0].data[0]).toBe(1);
      expect(instructions[0].keys[2].pubkey.toBase58()).toBe(from.toBase58());
      expect(instructions[1].data[0]).toBe(3);
    });

    it("should use the encrypted-destination merge instruction for private base-to-ephemeral transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "ephemeral",
        validator,
        shuttleId: 7,
      });

      expect(instructions).toHaveLength(1);
      const data = Buffer.from(instructions[0].data);
      expect(data[0]).toBe(34);
      expect(data).toHaveLength(1 + 4 + 8 + 2 * 80 + 1 + 32);
      expect(instructions[0].keys).toHaveLength(18);
      expect(data.readUInt32LE(1)).toBe(7);
      expect(data.readBigUInt64LE(5)).toBe(25n);
      // The destination never appears in cleartext in data or account metas.
      expect(data.includes(to.toBuffer())).toBe(false);
      expect(
        instructions[0].keys.find((key) => key.pubkey.equals(to)),
      ).toBeUndefined();
      expect(data.subarray(data.length - 32).equals(validator.toBuffer())).toBe(
        true,
      );
    });

    it("should use the legacy shuttle merge instruction for private base-to-ephemeral transfers when requested", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "ephemeral",
        validator,
        shuttleId: 7,
        legacyCleartextDestination: true,
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(24);
      expect(instructions[0].keys).toHaveLength(19);
      expect(Buffer.from(instructions[0].data).readBigUInt64LE(5)).toBe(25n);
    });

    it("should not delegate the vault eata for private base-to-ephemeral vault setup", async () => {
      const [vault] = deriveVault(mint);
      const [vaultEphemeralAta] = deriveEphemeralAta(vault, mint);

      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "ephemeral",
        validator,
        shuttleId: 7,
        initVaultIfMissing: true,
      });

      expect(instructions).toHaveLength(3);
      expect(
        instructions.find(
          (ix) =>
            ix.data[0] === 4 && ix.keys[1]?.pubkey.equals(vaultEphemeralAta),
        ),
      ).toBeUndefined();
      expect(instructions[2].data[0]).toBe(34);
    });

    it("should skip cleartext destination setup for private base-to-ephemeral transfers even when initIfMissing", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "ephemeral",
        validator,
        shuttleId: 7,
        initIfMissing: true,
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(34);
    });

    it("should initialize permission and delegate the receiver eata for legacy private base-to-ephemeral transfers when requested", async () => {
      const [toEphemeralAta] = deriveEphemeralAta(to, mint);

      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "base",
        toBalance: "ephemeral",
        validator,
        shuttleId: 7,
        initIfMissing: true,
        legacyCleartextDestination: true,
      });

      expect(instructions).toHaveLength(5);
      expect(instructions[0].data[0]).toBe(1);
      expect(instructions[0].keys[2].pubkey.toBase58()).toBe(to.toBase58());
      expect(instructions[1].data[0]).toBe(0);
      expect(instructions[1].keys[0].pubkey.toBase58()).toBe(
        toEphemeralAta.toBase58(),
      );
      expect(instructions[2].data[0]).toBe(6);
      expect(instructions[2].keys[0].pubkey.toBase58()).toBe(
        toEphemeralAta.toBase58(),
      );
      expect(instructions[3].data[0]).toBe(4);
      expect(instructions[3].keys[1].pubkey.toBase58()).toBe(
        toEphemeralAta.toBase58(),
      );
      expect(instructions[4].data[0]).toBe(24);
    });

    it("should ignore initAtasIfMissing on ephemeral-source transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "ephemeral",
        toBalance: "base",
        validator,
        initAtasIfMissing: true,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(16);
    });

    it("should use depositAndQueueTransferIx for private ephemeral-to-base transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "ephemeral",
        toBalance: "base",
        validator,
        initIfMissing: true,
        initVaultIfMissing: true,
        privateTransfer: {
          minDelayMs: 100n,
          maxDelayMs: 300n,
          split: 4,
        },
      });

      expect(instructions).toHaveLength(2);
      expect(instructions[0].data[0]).toBe(12);
      expect(instructions[1].data[0]).toBe(16);
      expect(instructions[1].keys).toHaveLength(14);
      expect(instructions[1].keys[5].pubkey.toBase58()).toBe(to.toBase58());
      expect(instructions[1].keys[8].pubkey.toBase58()).toBe(
        instructions[1].keys[3].pubkey.toBase58(),
      );
      expect(instructions[1].keys[10].pubkey.toBase58()).toBe(
        EPHEMERAL_VAULT_ID.toBase58(),
      );
      expect(instructions[1].keys[11].pubkey.toBase58()).toBe(
        MAGIC_PROGRAM_ID.toBase58(),
      );
      expect(instructions[1].keys[13].pubkey.toBase58()).toBe(
        PERMISSION_PROGRAM_ID.toBase58(),
      );
      expect(Buffer.from(instructions[1].data).readBigUInt64LE(1)).toBe(25n);
      expect(Buffer.from(instructions[1].data).readUIntLE(9, 3)).not.toBe(0);
      expect(Buffer.from(instructions[1].data).readBigUInt64LE(12)).toBe(100n);
      expect(Buffer.from(instructions[1].data).readBigUInt64LE(20)).toBe(300n);
      expect(Buffer.from(instructions[1].data).readUInt32LE(28)).toBe(4);
    });

    it("should require validator for private ephemeral-to-base transfers", async () => {
      await expect(
        transferSpl(from, to, mint, 25n, {
          visibility: "private",
          fromBalance: "ephemeral",
          toBalance: "base",
        }),
      ).rejects.toThrow(
        "validator is required for private ephemeral-to-base transfers",
      );
    });

    it("should use a normal transfer for public base-to-base transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "public",
        fromBalance: "base",
        toBalance: "base",
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(3);
      expect(instructions[0].keys).toHaveLength(3);
      expect(Buffer.from(instructions[0].data).readBigUInt64LE(1)).toBe(25n);
    });

    it("should not prepend refill for public base-to-base transfers even when validator is provided", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "public",
        fromBalance: "base",
        toBalance: "base",
        validator,
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(3);
      expect(instructions[0].keys).toHaveLength(3);
    });

    it("should use a normal transfer for public ephemeral-to-ephemeral transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "public",
        fromBalance: "ephemeral",
        toBalance: "ephemeral",
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(3);
      expect(instructions[0].keys).toHaveLength(3);
      expect(Buffer.from(instructions[0].data).readBigUInt64LE(1)).toBe(25n);
    });

    it("should ensure the Magic ATA destination before public ephemeral-to-ephemeral transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "public",
        fromBalance: "ephemeral",
        toBalance: "ephemeral",
        initIfMissing: true,
      });

      expect(instructions).toHaveLength(2);
      expect(instructions[0].data[0]).toBe(36);
      expect(instructions[0].keys).toHaveLength(6);
      expect(instructions[0].keys[1].pubkey.toBase58()).toBe(to.toBase58());
      expect(instructions[1].data[0]).toBe(3);
      expect(instructions[1].keys).toHaveLength(3);
      expect(Buffer.from(instructions[1].data).readBigUInt64LE(1)).toBe(25n);
    });

    it("should ensure the Magic ATA destination before private ephemeral-to-ephemeral transfers", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "ephemeral",
        toBalance: "ephemeral",
        initIfMissing: true,
        initVaultIfMissing: true,
      });

      expect(instructions).toHaveLength(2);
      expect(instructions[0].data[0]).toBe(36);
      expect(instructions[0].keys).toHaveLength(6);
      expect(instructions[0].keys[1].pubkey.toBase58()).toBe(to.toBase58());
      expect(instructions[1].data[0]).toBe(3);
      expect(instructions[1].keys).toHaveLength(3);
      expect(Buffer.from(instructions[1].data).readBigUInt64LE(1)).toBe(25n);
    });

    it("should skip the Magic ATA destination setup unless initIfMissing", async () => {
      const instructions = await transferSpl(from, to, mint, 25n, {
        visibility: "private",
        fromBalance: "ephemeral",
        toBalance: "ephemeral",
      });

      expect(instructions).toHaveLength(1);
      expect(instructions[0].data[0]).toBe(3);
    });

    it("should reject unsupported routes", async () => {
      await expect(
        transferSpl(from, to, mint, 25n, {
          visibility: "public",
          fromBalance: "base",
          toBalance: "ephemeral",
        }),
      ).rejects.toThrow(
        "transferSpl route not implemented: visibility=public, fromBalance=base, toBalance=ephemeral",
      );
    });
  });

  describe("ensureTransferQueueCrankIx (Ephemeral SPL Token Program)", () => {
    const payer = mockPublicKey;
    const queue = differentKey;
    const magicFeeVault = new PublicKey("11111111111111111111111111111113");

    it("should include queue, magic fee vault, magic context, and magic program in order", () => {
      const instruction = ensureTransferQueueCrankIx(
        payer,
        queue,
        magicFeeVault,
      );

      expect(instruction).toBeInstanceOf(TransactionInstruction);
      expect(instruction.keys).toHaveLength(5);
      expect(instruction.keys[0].pubkey.toBase58()).toBe(payer.toBase58());
      expect(instruction.keys[1].pubkey.toBase58()).toBe(queue.toBase58());
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        magicFeeVault.toBase58(),
      );
      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        MAGIC_CONTEXT_ID.toBase58(),
      );
      expect(instruction.keys[4].pubkey.toBase58()).toBe(
        MAGIC_PROGRAM_ID.toBase58(),
      );
    });
  });

  describe("depositAndQueueTransferIx (Ephemeral SPL Token Program)", () => {
    const queue = differentKey;
    const vault = new PublicKey("11111111111111111111111111111113");
    const mint = new PublicKey("11111111111111111111111111111114");
    const source = new PublicKey("11111111111111111111111111111115");
    const vaultAta = new PublicKey("11111111111111111111111111111116");
    const destination = new PublicKey("11111111111111111111111111111117");

    it("should serialize min/max delay ms and split", () => {
      const instruction = depositAndQueueTransferIx(
        queue,
        vault,
        mint,
        source,
        vaultAta,
        destination,
        mockPublicKey,
        25n,
        100n,
        300n,
        4,
        source,
        undefined,
        TOKEN_PROGRAM_ID,
      );
      const groupId = Buffer.from(instruction.data).readUIntLE(9, 3);
      const [groupReceipt] = deriveGroupReceipt(queue, mockPublicKey, groupId);
      const groupIdSeed = Buffer.alloc(4);
      groupIdSeed.writeUInt32LE(groupId, 0);
      const [expectedGroupReceipt] = PublicKey.findProgramAddressSync(
        [
          Buffer.from("group-receipt"),
          queue.toBuffer(),
          mockPublicKey.toBuffer(),
          groupIdSeed,
        ],
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
      );

      expect(instruction).toBeInstanceOf(TransactionInstruction);
      expect(instruction.keys).toHaveLength(14);
      expect(groupId).not.toBe(0);
      expect(groupReceipt.toBase58()).toBe(expectedGroupReceipt.toBase58());
      expect(instruction.keys[8].pubkey.toBase58()).toBe(source.toBase58());
      expect(instruction.keys[8].isWritable).toBe(true);
      expect(instruction.keys[9].pubkey.toBase58()).toBe(
        groupReceipt.toBase58(),
      );
      expect(instruction.keys[9].isWritable).toBe(true);
      expect(instruction.keys[10].pubkey.toBase58()).toBe(
        EPHEMERAL_VAULT_ID.toBase58(),
      );
      expect(instruction.keys[10].isWritable).toBe(true);
      expect(instruction.keys[11].pubkey.toBase58()).toBe(
        MAGIC_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[11].isWritable).toBe(false);
      expect(instruction.keys[12].pubkey.toBase58()).toBe(
        permissionPdaFromAccount(groupReceipt).toBase58(),
      );
      expect(instruction.keys[12].isWritable).toBe(true);
      expect(instruction.keys[13].pubkey.toBase58()).toBe(
        PERMISSION_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[13].isWritable).toBe(false);
      expect(instruction.data[0]).toBe(16);
      expect(Buffer.from(instruction.data).readBigUInt64LE(1)).toBe(25n);
      expect(Buffer.from(instruction.data).readBigUInt64LE(12)).toBe(100n);
      expect(Buffer.from(instruction.data).readBigUInt64LE(20)).toBe(300n);
      expect(Buffer.from(instruction.data).readUInt32LE(28)).toBe(4);
    });

    it("should allow overriding the reimbursement token account", () => {
      const reimbursementTokenInfo = new PublicKey(
        "11111111111111111111111111111118",
      );
      const instruction = depositAndQueueTransferIx(
        queue,
        vault,
        mint,
        source,
        vaultAta,
        destination,
        mockPublicKey,
        25n,
        100n,
        300n,
        4,
        reimbursementTokenInfo,
        undefined,
        TOKEN_PROGRAM_ID,
      );

      expect(instruction.keys[8].pubkey.toBase58()).toBe(
        reimbursementTokenInfo.toBase58(),
      );
    });

    it("should append clientRefId when provided", () => {
      const instruction = depositAndQueueTransferIx(
        queue,
        vault,
        mint,
        source,
        vaultAta,
        destination,
        mockPublicKey,
        25n,
        100n,
        300n,
        4,
        source,
        42n,
        TOKEN_PROGRAM_ID,
      );

      expect(instruction.data).toHaveLength(40);
      expect(instruction.data[0]).toBe(16);
      expect(Buffer.from(instruction.data).readBigUInt64LE(1)).toBe(25n);
      expect(Buffer.from(instruction.data).readUIntLE(9, 3)).not.toBe(0);
      expect(Buffer.from(instruction.data).readBigUInt64LE(12)).toBe(100n);
      expect(Buffer.from(instruction.data).readBigUInt64LE(20)).toBe(300n);
      expect(Buffer.from(instruction.data).readUInt32LE(28)).toBe(4);
      expect(Buffer.from(instruction.data).readBigUInt64LE(32)).toBe(42n);
    });
  });

  describe("undelegateAndCloseShuttleEphemeralAtaIx (Ephemeral SPL Token Program)", () => {
    it("should include rent reimbursement and destination ATA accounts", () => {
      const rentReimbursement = new PublicKey(
        "11111111111111111111111111111113",
      );
      const shuttleEphemeralAta = new PublicKey(
        "11111111111111111111111111111114",
      );
      const shuttleAta = new PublicKey("11111111111111111111111111111115");
      const shuttleWalletAta = new PublicKey(
        "11111111111111111111111111111116",
      );
      const destinationAta = new PublicKey("11111111111111111111111111111117");
      const instruction = undelegateAndCloseShuttleEphemeralAtaIx(
        mockPublicKey,
        rentReimbursement,
        shuttleEphemeralAta,
        shuttleAta,
        shuttleWalletAta,
        destinationAta,
        3,
      );

      expect(instruction.keys).toHaveLength(9);
      expect(instruction.keys[1].pubkey.toBase58()).toBe(
        rentReimbursement.toBase58(),
      );
      expect(instruction.keys[1].isWritable).toBe(true);
      expect(instruction.keys[5].pubkey.toBase58()).toBe(
        destinationAta.toBase58(),
      );
      expect(instruction.keys[5].isWritable).toBe(true);
      expect(Array.from(instruction.data)).toEqual([14, 3]);
    });
  });

  describe("recoverAndCloseShuttleToOwnerIx (Ephemeral SPL Token Program)", () => {
    // Accounts of a recovery that landed on devnet:
    // dArwufxxK28kL8LVrLRN6iRjgLQV626PSBTyWziGrVNs7D2dSRkbiLjWu6A3kdEMtKDsMJSzJh9zGaSQwCPKefi
    const rentReimbursement = new PublicKey(
      "4RvdEGaUyChj3AketeBZoY1EotNtPveMFUXL8DVetrAp",
    );
    const shuttleEphemeralAta = new PublicKey(
      "DECEx59oHbyRYXyGTh5WhjVnPBQiwTavTkCDLbszwiKk",
    );
    const destinationAta = new PublicKey(
      "5L3vsDx7xhCTZzjNr3vfa9XyQmdGSCB5e9DKBZ8EFLAf",
    );
    const mint = new PublicKey("So11111111111111111111111111111111111111112");

    it("should match the accounts of a landed recovery", () => {
      const instruction = recoverAndCloseShuttleToOwnerIx(
        rentReimbursement,
        shuttleEphemeralAta,
        destinationAta,
        mint,
      );

      expect(
        instruction.keys.map((key) => [key.pubkey.toBase58(), key.isWritable]),
      ).toEqual([
        ["4RvdEGaUyChj3AketeBZoY1EotNtPveMFUXL8DVetrAp", true],
        ["DECEx59oHbyRYXyGTh5WhjVnPBQiwTavTkCDLbszwiKk", true],
        ["2fwfq9NVHbvfwzbVo9JZHNvnkp5a317SGDyX5YgjG1Ka", true],
        ["XnfLxMp4koh8TZwXRNt12gsGYNKEdmMFZXpz3QP5LxD", true],
        ["5L3vsDx7xhCTZzjNr3vfa9XyQmdGSCB5e9DKBZ8EFLAf", true],
        ["So11111111111111111111111111111111111111112", false],
        ["8hJLJSY3xoAhQrT1jmJ3tN94VhcrtVc1iasZEP9aVLA4", false],
        ["BhaYZFDmbfNWaebASH9J7xw23GLVnQmLyHJqXivvwM3p", true],
        ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", false],
      ]);
      expect(instruction.keys.some((key) => key.isSigner)).toBe(false);
      expect(instruction.programId.equals(EPHEMERAL_SPL_TOKEN_PROGRAM_ID)).toBe(
        true,
      );
      expect(Array.from(instruction.data)).toEqual([32]);
    });

    it("should derive the token accounts with the given token program", () => {
      const tokenProgram = new PublicKey(
        "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      );
      const [vault] = deriveVault(mint);
      const instruction = recoverAndCloseShuttleToOwnerIx(
        rentReimbursement,
        shuttleEphemeralAta,
        destinationAta,
        mint,
        tokenProgram,
      );

      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        deriveShuttleWalletAta(
          mint,
          shuttleEphemeralAta,
          tokenProgram,
        ).toBase58(),
      );
      expect(instruction.keys[7].pubkey.toBase58()).toBe(
        deriveVaultAta(mint, vault, tokenProgram).toBase58(),
      );
      expect(instruction.keys[8].pubkey.toBase58()).toBe(
        tokenProgram.toBase58(),
      );
    });
  });

  describe("delegateTransferQueueIx (Ephemeral SPL Token Program)", () => {
    const payer = mockPublicKey;
    const queue = differentKey;

    it("should serialize discriminator 19 for the delegated transfer queue opcode", () => {
      const instruction = delegateTransferQueueIx(queue, payer, mockPublicKey);

      expect(instruction).toBeInstanceOf(TransactionInstruction);
      expect(instruction.keys).toHaveLength(9);
      expect(Array.from(instruction.data)).toEqual([19]);
    });
  });

  describe("transfer queue helpers (Ephemeral SPL Token Program)", () => {
    const mint = new PublicKey("11111111111111111111111111111113");
    const validator = new PublicKey("11111111111111111111111111111114");

    it("should derive validator-scoped transfer queue PDAs", () => {
      const [queueA] = deriveTransferQueue(mint, validator);
      const [queueB] = deriveTransferQueue(mint, mockPublicKey);

      expect(queueA.toBase58()).not.toBe(queueB.toBase58());
    });

    it("should include validator and requested item count in initTransferQueueIx", () => {
      const [queue] = deriveTransferQueue(mint, validator);
      const [queueEphemeralAta] = deriveQueueEphemeralAta(mint, validator);
      const queueVaultAta = deriveQueueVaultAta(mint, validator);
      const instruction = initTransferQueueIx(
        mockPublicKey,
        queue,
        mint,
        validator,
        92,
      );

      expect(instruction).toBeInstanceOf(TransactionInstruction);
      expect(instruction.keys).toHaveLength(16);
      expect(instruction.keys[2].pubkey.toBase58()).toBe(
        permissionPdaFromAccount(queue).toBase58(),
      );
      expect(instruction.keys[4].pubkey.toBase58()).toBe(validator.toBase58());
      expect(instruction.keys[6].pubkey.toBase58()).toBe(
        PERMISSION_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[7].pubkey.toBase58()).toBe(
        queueEphemeralAta.toBase58(),
      );
      expect(instruction.keys[8].pubkey.toBase58()).toBe(
        queueVaultAta.toBase58(),
      );
      expect(instruction.keys[9].pubkey.toBase58()).toBe(
        TOKEN_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[12].pubkey.toBase58()).toBe(
        delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          queueEphemeralAta,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ).toBase58(),
      );
      expect(instruction.keys[13].pubkey.toBase58()).toBe(
        delegationRecordPdaFromDelegatedAccount(queueEphemeralAta).toBase58(),
      );
      expect(instruction.keys[14].pubkey.toBase58()).toBe(
        delegationMetadataPdaFromDelegatedAccount(queueEphemeralAta).toBase58(),
      );
      expect(instruction.keys[15].pubkey.toBase58()).toBe(
        DELEGATION_PROGRAM_ID.toBase58(),
      );
      expect(Array.from(instruction.data)).toEqual([12, 92, 0, 0, 0]);
    });

    it("should serialize discriminator 27 for allocateTransferQueueIx", () => {
      const [queue] = deriveTransferQueue(mint, validator);
      const instruction = allocateTransferQueueIx(queue);

      expect(instruction).toBeInstanceOf(TransactionInstruction);
      expect(instruction.keys).toHaveLength(2);
      expect(Array.from(instruction.data)).toEqual([27]);
    });

    it("should derive the sponsored refill accounts for processPendingTransferQueueRefillIx", () => {
      const [queue] = deriveTransferQueue(mint, validator);
      const instruction = processPendingTransferQueueRefillIx(queue);
      const [rentPda] = deriveRentPda();
      const [refillState] = PublicKey.findProgramAddressSync(
        [Buffer.from("queue-refill"), queue.toBuffer()],
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
      );
      const [lamportsPda] = deriveLamportsPda(rentPda, queue, queue.toBuffer());

      expect(instruction).toBeInstanceOf(TransactionInstruction);
      expect(instruction.keys).toHaveLength(11);
      expect(instruction.keys[0].pubkey.toBase58()).toBe(
        refillState.toBase58(),
      );
      expect(instruction.keys[1].pubkey.toBase58()).toBe(queue.toBase58());
      expect(instruction.keys[2].pubkey.toBase58()).toBe(rentPda.toBase58());
      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        lamportsPda.toBase58(),
      );
      expect(instruction.keys[4].pubkey.toBase58()).toBe(
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[5].pubkey.toBase58()).toBe(
        delegateBufferPdaFromDelegatedAccountAndOwnerProgram(
          lamportsPda,
          EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
        ).toBase58(),
      );
      expect(instruction.keys[6].pubkey.toBase58()).toBe(
        delegationRecordPdaFromDelegatedAccount(lamportsPda).toBase58(),
      );
      expect(instruction.keys[7].pubkey.toBase58()).toBe(
        delegationMetadataPdaFromDelegatedAccount(lamportsPda).toBase58(),
      );
      expect(instruction.keys[8].pubkey.toBase58()).toBe(
        DELEGATION_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[9].pubkey.toBase58()).toBe(
        SystemProgram.programId.toBase58(),
      );
      expect(instruction.keys[10].pubkey.toBase58()).toBe(
        delegationRecordPdaFromDelegatedAccount(queue).toBase58(),
      );
      expect(Array.from(instruction.data)).toEqual([28]);
    });
  });

  describe("delegateEataPermissionIx (Ephemeral SPL Token Program)", () => {
    it("should serialize only the discriminator", () => {
      const instruction = delegateEataPermissionIx(
        mockPublicKey,
        differentKey,
        mockPublicKey,
      );

      expect(Array.from(instruction.data)).toEqual([7]);
    });
  });

  describe("initEphemeralAtaIx (Ephemeral SPL Token Program)", () => {
    it("should serialize only the discriminator", () => {
      const instruction = initEphemeralAtaIx(
        mockPublicKey,
        differentKey,
        mockPublicKey,
        differentKey,
      );

      expect(Array.from(instruction.data)).toEqual([0]);
    });
  });

  describe("initVaultIx (Ephemeral SPL Token Program)", () => {
    it("should serialize only the discriminator", () => {
      const vault = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const payer = new PublicKey("11111111111111111111111111111115");
      const instruction = initVaultIx(vault, mint, payer);

      expect(Array.from(instruction.data)).toEqual([1]);
      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        deriveEphemeralAta(vault, mint)[0].toBase58(),
      );
    });

    it("should accept a token program override", () => {
      const vault = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const payer = new PublicKey("11111111111111111111111111111115");
      const instruction = initVaultIx(
        vault,
        mint,
        payer,
        TOKEN_2022_PROGRAM_ID,
      );

      expect(instruction.keys[4].pubkey.toBase58()).toBe(
        deriveVaultAta(mint, vault, TOKEN_2022_PROGRAM_ID).toBase58(),
      );
      expect(instruction.keys[5].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
    });
  });

  describe("withdrawSplIx (Ephemeral SPL Token Program)", () => {
    it("should encode only discriminator plus amount", () => {
      const owner = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const instruction = withdrawSplIx(owner, mint, 1n);

      expect(instruction.data).toHaveLength(9);
      expect(instruction.data[0]).toBe(3);
      expect(Buffer.from(instruction.data).readBigUInt64LE(1)).toBe(1n);
    });

    it("should accept a token program override", () => {
      const owner = new PublicKey("11111111111111111111111111111113");
      const mint = new PublicKey("11111111111111111111111111111114");
      const [vault] = deriveVault(mint);
      const instruction = withdrawSplIx(owner, mint, 1n, TOKEN_2022_PROGRAM_ID);

      expect(instruction.keys[4].pubkey.toBase58()).toBe(
        deriveVaultAta(mint, vault, TOKEN_2022_PROGRAM_ID).toBase58(),
      );
      expect(instruction.keys[6].pubkey.toBase58()).toBe(
        TOKEN_2022_PROGRAM_ID.toBase58(),
      );
    });
  });

  describe("schedulePrivateTransferIx (Ephemeral SPL Token Program)", () => {
    const user = new PublicKey("11111111111111111111111111111113");
    const mint = new PublicKey("11111111111111111111111111111114");
    const destinationOwner = new PublicKey("11111111111111111111111111111115");
    const validator = Keypair.generate().publicKey;
    const tokenProgram = new PublicKey(
      "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    );

    it("should build a 7-account ix with the right layout", () => {
      const instruction = schedulePrivateTransferIx(
        user,
        mint,
        7,
        destinationOwner,
        100n,
        300n,
        4,
        validator,
      );

      expect(instruction.programId.toBase58()).toBe(
        EPHEMERAL_SPL_TOKEN_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys).toHaveLength(7);

      // Account ordering: user, stash, rent, crank, hydra, system, token.
      const [stashPda] = deriveStashPda(user, mint);
      const [rentPda] = deriveRentPda();
      const [hydraCrankPda] = deriveHydraCrankPda(stashPda, 7);

      expect(instruction.keys[0].pubkey.toBase58()).toBe(user.toBase58());
      expect(instruction.keys[0].isSigner).toBe(true);
      expect(instruction.keys[0].isWritable).toBe(true);

      expect(instruction.keys[1].pubkey.toBase58()).toBe(stashPda.toBase58());
      expect(instruction.keys[1].isWritable).toBe(true);

      expect(instruction.keys[2].pubkey.toBase58()).toBe(rentPda.toBase58());
      expect(instruction.keys[2].isWritable).toBe(true);

      expect(instruction.keys[3].pubkey.toBase58()).toBe(
        hydraCrankPda.toBase58(),
      );
      expect(instruction.keys[3].isWritable).toBe(true);

      expect(instruction.keys[4].pubkey.toBase58()).toBe(
        HYDRA_PROGRAM_ID.toBase58(),
      );
      expect(instruction.keys[5].pubkey.toBase58()).toBe(
        SystemProgram.programId.toBase58(),
      );

      const data = Buffer.from(instruction.data);
      expect(data[0]).toBe(29); // discriminator
      expect(data.readUInt32LE(1)).toBe(7); // shuttle_id
      // Layout after the discriminator:
      //   [1..5) shuttle_id  [5] stash_bump  [6..38) mint
      //   [38..48) 10 bumps  → 3 vardata blobs start at 48.
      expect(data.subarray(6, 38).equals(mint.toBuffer())).toBe(true);

      const validatorField = data.subarray(48, 80);
      const destinationField = data.subarray(80, 160);
      const [suffixField, endOffset] = readLengthPrefixedField(data, 160);

      expect(validatorField.equals(validator.toBuffer())).toBe(true);
      // ChaCha20-Poly1305 encryption: 32 (ephemeral pubkey) + plaintext +
      // 16 (tag). 32 + 32 + 16 = 80 for the destination.
      expect(destinationField).toHaveLength(80);
      // Suffix plaintext is 20 bytes (min, max, split) without clientRefId;
      // encrypted length = 32 + 20 + 16 = 68.
      expect(suffixField).toHaveLength(68);
      expect(endOffset).toBe(data.length);
    });

    it("should lengthen the encrypted suffix when clientRefId is provided", () => {
      const instruction = schedulePrivateTransferIx(
        user,
        mint,
        7,
        destinationOwner,
        100n,
        300n,
        4,
        validator,
        undefined,
        42n,
      );

      const data = Buffer.from(instruction.data);
      const [suffixField] = readLengthPrefixedField(data, 160);
      // Suffix plaintext is now 28 bytes (+u64 clientRefId): 32 + 28 + 16 = 76.
      expect(suffixField).toHaveLength(76);
    });

    it("should accept a token program override when clientRefId is omitted", () => {
      const instruction = schedulePrivateTransferIx(
        user,
        mint,
        7,
        destinationOwner,
        100n,
        300n,
        4,
        validator,
        tokenProgram,
      );

      expect(instruction.keys[6].pubkey.toBase58()).toBe(
        tokenProgram.toBase58(),
      );
    });

    it("should still accept both clientRefId and token program override", () => {
      const instruction = schedulePrivateTransferIx(
        user,
        mint,
        7,
        destinationOwner,
        100n,
        300n,
        4,
        validator,
        tokenProgram,
        42n,
      );

      expect(instruction.keys[6].pubkey.toBase58()).toBe(
        tokenProgram.toBase58(),
      );

      const data = Buffer.from(instruction.data);
      const [suffixField] = readLengthPrefixedField(data, 160);
      expect(suffixField).toHaveLength(76);
    });

    it("should reject non-u32 shuttle ids", () => {
      expect(() =>
        schedulePrivateTransferIx(
          user,
          mint,
          0x1_0000_0000,
          destinationOwner,
          100n,
          300n,
          4,
          validator,
        ),
      ).toThrowError(/shuttleId must fit in u32/);
    });

    it("should reject maxDelayMs < minDelayMs", () => {
      expect(() =>
        schedulePrivateTransferIx(
          user,
          mint,
          7,
          destinationOwner,
          500n,
          100n,
          4,
          validator,
        ),
      ).toThrowError(/maxDelayMs must be greater than or equal to minDelayMs/);
    });

    it("should reject delays and clientRefId that exceed u64", () => {
      expect(() =>
        schedulePrivateTransferIx(
          user,
          mint,
          7,
          destinationOwner,
          0n,
          0x1_0000_0000_0000_0000n,
          4,
          validator,
        ),
      ).toThrowError(/delays and clientRefId must fit in u64/);

      expect(() =>
        schedulePrivateTransferIx(
          user,
          mint,
          7,
          destinationOwner,
          100n,
          300n,
          4,
          validator,
          undefined,
          0x1_0000_0000_0000_0000n,
        ),
      ).toThrowError(/delays and clientRefId must fit in u64/);
    });
  });
});
