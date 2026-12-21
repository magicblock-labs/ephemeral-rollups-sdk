import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  blockhash,
  createTransactionMessage,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  getTransactionMessagePriorityFeeLamports,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayer,
} from "@solana/kit";
import { Connection } from "../connection";

const payer = address("11111111111111111111111111111111");
const routedBlockhash = blockhash("11111111111111111111111111111111");

function message(version: "legacy" | 0 | 1) {
  return appendTransactionMessageInstruction(
    {
      programAddress: address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
      accounts: [{ address: payer, role: AccountRole.READONLY }],
      data: new TextEncoder().encode("budget regression"),
    },
    setTransactionMessageFeePayer(payer, createTransactionMessage({ version })),
  );
}

function stubRouterRpc(unitsConsumed: number | undefined, err: unknown = null) {
  const methods: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as {
      id: number;
      method: string;
      params: [string, Record<string, unknown>];
    };
    methods.push(request.method);
    if (request.method === "getBlockhashForAccounts") {
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: { blockhash: routedBlockhash, lastValidBlockHeight: 123 },
      });
    }
    expect(request.method).toBe("simulateTransaction");
    expect(request.params[1]).toMatchObject({
      encoding: "base64",
      replaceRecentBlockhash: false,
      sigVerify: false,
    });
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: { context: { slot: 1 }, value: { err, unitsConsumed } },
    });
  });
  return methods;
}

afterEach(() => vi.unstubAllGlobals());

describe("Connection transaction budgets", () => {
  it.each(["legacy", 0] as const)(
    "applies a rounded estimate and micro-lamport price to %s messages",
    async (version) => {
      const methods = stubRouterRpc(100_001);
      const connection = await Connection.create("http://127.0.0.1:8899/");
      const input = message(version);
      const before = structuredClone(input);

      const prepared = await connection.prepareTransactionWithLatestBlockhash(
        input,
        {
          computeUnitLimit: "estimate",
          computeUnitPriceMicroLamports: 2_500n,
        },
      );

      expect(getTransactionMessageComputeUnitLimit(prepared)).toBe(110_002);
      if (prepared.version === 1) throw new Error("Expected legacy or v0");
      expect(getTransactionMessageComputeUnitPrice(prepared)).toBe(2_500n);
      expect(prepared.lifetimeConstraint).toEqual({
        blockhash: routedBlockhash,
        lastValidBlockHeight: 123n,
      });
      expect(input).toEqual(before);
      expect(methods).toEqual([
        "getBlockhashForAccounts",
        "getBlockhashForAccounts",
        "simulateTransaction",
      ]);
    },
  );

  it("caps an estimate at 1.4 million units", async () => {
    const methods = stubRouterRpc(1_400_000);
    const connection = await Connection.create("http://127.0.0.1:8899/");

    const prepared = await connection.prepareTransactionWithLatestBlockhash(
      message(0),
      { computeUnitLimit: "estimate" },
    );

    expect(getTransactionMessageComputeUnitLimit(prepared)).toBe(1_400_000);
    expect(methods).toHaveLength(3);
  });

  it("preserves a lower caller-supplied ceiling on v1", async () => {
    stubRouterRpc(98_000);
    const connection = await Connection.create("http://127.0.0.1:8899/");
    const input = setTransactionMessageComputeUnitLimit(100_000, message(1));
    const prepared = await connection.prepareTransactionWithLatestBlockhash(
      input,
      {
        computeUnitLimit: "estimate",
        priorityFeeLamports: 500n,
      },
    );
    expect(getTransactionMessageComputeUnitLimit(prepared)).toBe(100_000);
    if (prepared.version !== 1) throw new Error("Expected v1");
    expect(getTransactionMessagePriorityFeeLamports(prepared)).toBe(500n);
  });

  it("uses a manual limit without simulating and preserves the input", async () => {
    const methods = stubRouterRpc(undefined);
    const connection = await Connection.create("http://127.0.0.1:8899/");
    const input = message(0);
    const before = structuredClone(input);

    const prepared = await connection.prepareTransactionWithLatestBlockhash(
      input,
      { computeUnitLimit: 350_000 },
    );

    expect(getTransactionMessageComputeUnitLimit(prepared)).toBe(350_000);
    expect(methods).toEqual([
      "getBlockhashForAccounts",
      "getBlockhashForAccounts",
    ]);
    expect(input).toEqual(before);
  });

  it("uses total priority lamports for v1 messages", async () => {
    stubRouterRpc(undefined);
    const connection = await Connection.create("http://127.0.0.1:8899/");
    const prepared = await connection.prepareTransactionWithLatestBlockhash(
      message(1),
      { computeUnitLimit: 400_000, priorityFeeLamports: 75_000n },
    );

    expect(getTransactionMessageComputeUnitLimit(prepared)).toBe(400_000);
    if (prepared.version !== 1) throw new Error("Expected v1");
    expect(getTransactionMessagePriorityFeeLamports(prepared)).toBe(75_000n);
  });

  it.each([
    [message(1), { computeUnitPriceMicroLamports: 1n }],
    [message(0), { priorityFeeLamports: 1n }],
    [message(0), { computeUnitLimit: -1 }],
    [message(1), { computeUnitLimit: 1_400_001 }],
    [message(1), { computeUnitLimit: 0 }],
    [message(1), { priorityFeeLamports: -1n }],
    [message(0), { computeUnitPriceMicroLamports: 1n << 64n }],
  ] as const)("rejects invalid budget %o", async (input, budget) => {
    const methods = stubRouterRpc(undefined);
    const connection = await Connection.create("http://127.0.0.1:8899/");
    await expect(
      connection.prepareTransactionWithLatestBlockhash(input, budget),
    ).rejects.toThrow();
    expect(methods).toEqual(["getBlockhashForAccounts"]);
  });

  it.each([
    { err: { InstructionError: [0, "Custom"] }, unitsConsumed: 10 },
    { err: null, unitsConsumed: undefined },
  ])("fails when simulation has no usable estimate", async (simulation) => {
    stubRouterRpc(simulation.unitsConsumed, simulation.err);
    const connection = await Connection.create("http://127.0.0.1:8899/");

    await expect(
      connection.prepareTransactionWithLatestBlockhash(message(0), {
        computeUnitLimit: "estimate",
      }),
    ).rejects.toThrow();
  });
});
