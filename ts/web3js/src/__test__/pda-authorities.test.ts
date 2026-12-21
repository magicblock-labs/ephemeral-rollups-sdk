import { describe, expect, it } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  delegateSpl,
  delegateSplWithPrivateTransfer,
  transferSpl,
  withdrawSpl,
  withdrawSplIx,
} from "../instructions/ephemeral-spl-token-program/index.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../constants.js";

const mint = new PublicKey("11111111111111111111111111111114");
const payer = Keypair.generate().publicKey;
const validator = Keypair.generate().publicKey;
const [owner] = PublicKey.findProgramAddressSync(
  [Buffer.from("cpi-authority")],
  EPHEMERAL_SPL_TOKEN_PROGRAM_ID,
);

function ata(ownerKey: PublicKey, tokenProgram: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [ownerKey.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

describe("off-curve SPL authorities", () => {
  it.each([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID])(
    "requires explicit opt-in for direct delegation and derives the %s ATA",
    async (tokenProgram) => {
      const options = {
        idempotent: false,
        initIfMissing: true,
        initVaultIfMissing: true,
        payer,
        tokenProgram,
        validator,
      } as const;
      await expect(delegateSpl(owner, mint, 7n, options)).rejects.toThrow(
        "Owner public key is off-curve",
      );

      const instructions = await delegateSpl(owner, mint, 7n, {
        ...options,
        allowOwnerOffCurve: true,
      });
      const spend = instructions.find((ix) => ix.data[0] === 2);
      expect(spend).toBeDefined();
      expect(spend?.keys[3].pubkey).toEqual(ata(owner, tokenProgram));
      expect(spend?.keys[5]).toMatchObject({ pubkey: owner, isSigner: true });
      expect(instructions[0].keys[1]).toMatchObject({
        pubkey: payer,
        isSigner: true,
      });
    },
  );

  it("keeps the explicit opt-in on the idempotent delegation path", async () => {
    await expect(
      delegateSpl(owner, mint, 1n, {
        validator,
        shuttleId: 9,
        initAtasIfMissing: true,
      }),
    ).rejects.toThrow("Owner public key is off-curve");

    const instructions = await delegateSpl(owner, mint, 1n, {
      allowOwnerOffCurve: true,
      initAtasIfMissing: true,
      payer,
      shuttleId: 9,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      validator,
    });
    const createAta = instructions.find((ix) =>
      ix.keys.some((key) =>
        key.pubkey.equals(ata(owner, TOKEN_2022_PROGRAM_ID)),
      ),
    );
    expect(createAta?.keys[0]).toMatchObject({ pubkey: payer, isSigner: true });
    expect(createAta?.keys[2]).toMatchObject({
      pubkey: owner,
      isSigner: false,
    });
  });

  it.each([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID])(
    "allows an off-curve source only when opted in for public transfers",
    async (tokenProgram) => {
      const options = {
        fromBalance: "base" as const,
        initAtasIfMissing: true,
        payer,
        toBalance: "base" as const,
        tokenProgram,
        visibility: "public" as const,
      };
      await expect(
        transferSpl(owner, payer, mint, 3n, options),
      ).rejects.toThrow("Owner public key is off-curve");

      const instructions = await transferSpl(owner, payer, mint, 3n, {
        ...options,
        allowOwnerOffCurve: true,
      });
      expect(instructions[0].keys[0]).toMatchObject({
        pubkey: payer,
        isSigner: true,
      });
      expect(instructions[0].keys[1].pubkey).toEqual(ata(owner, tokenProgram));
      const spend = instructions[instructions.length - 1];
      expect(spend?.keys[2]).toMatchObject({ pubkey: owner, isSigner: true });
    },
  );

  it.each([TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID])(
    "derives the withdraw ATA with the selected token program while retaining owner signing",
    async (tokenProgram) => {
      await expect(
        withdrawSpl(owner, mint, 2n, {
          idempotent: false,
          tokenProgram,
        }),
      ).rejects.toThrow("Owner public key is off-curve");

      const instructions = await withdrawSpl(owner, mint, 2n, {
        allowOwnerOffCurve: true,
        idempotent: false,
        initAtasIfMissing: true,
        payer,
        tokenProgram,
      });
      const withdraw = instructions[instructions.length - 1];
      expect(withdraw).toEqual(
        withdrawSplIx(owner, mint, 2n, tokenProgram, true),
      );
      expect(withdraw?.keys[0]).toMatchObject({
        pubkey: owner,
        isSigner: true,
      });
      expect(withdraw?.keys[5].pubkey).toEqual(ata(owner, tokenProgram));
    },
  );

  it.each([delegateSplWithPrivateTransfer, withdrawSpl])(
    "requires opt-in and keeps the owner signer on %s shuttle instructions",
    async (build) => {
      const options = {
        payer,
        validator,
        shuttleId: 7,
        initAtasIfMissing: true,
      };
      await expect(build(owner, mint, 7n, options)).rejects.toThrow(
        "Owner public key is off-curve",
      );
      const instructions = await build(owner, mint, 7n, {
        ...options,
        allowOwnerOffCurve: true,
      });
      const spend = instructions[instructions.length - 1];
      expect(spend.keys).toContainEqual(
        expect.objectContaining({ pubkey: owner, isSigner: true }),
      );
      expect(spend.keys).toContainEqual(
        expect.objectContaining({ pubkey: ata(owner, TOKEN_PROGRAM_ID) }),
      );
    },
  );
});
