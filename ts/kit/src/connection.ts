import {
  assertIsTransactionMessageWithBlockhashLifetime,
  Blockhash,
  Commitment,
  compileTransaction,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  getBase64EncodedWireTransaction,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessagePriorityFeeLamports,
  partiallySignTransaction,
  Rpc,
  RpcSubscriptions,
  Signature,
  SolanaRpcSubscriptionsApi,
  TransactionMessage,
  TransactionMessageWithFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  SolanaRpcApi,
  TransactionWithBlockhashLifetime,
  isFullySignedTransaction,
  Transaction,
  TransactionWithLifetime,
  assertIsTransactionWithBlockhashLifetime,
  Address,
} from "@solana/kit";

import {
  createRecentSignatureConfirmationPromiseFactory,
  getTimeoutPromise,
} from "@solana/transaction-confirmation";
import { waitForRecentTransactionConfirmationUntilTimeout } from "./confirmation";
import {
  getWritableAccounts,
  isRouter,
  parseCommitsLogsMessage,
  parseScheduleCommitsLogsMessage,
} from "./utils";
import { MAGIC_PROGRAM_ID } from "./constants";
import {
  logsFromProgram,
  parseOutboxAddresses,
  signatureFromReceipt,
} from "./settlement";

/** Optional overrides applied to an unsigned message before signing. */
export interface TransactionBudget {
  /** Simulate once for an estimate, or supply an explicit unit limit. */
  computeUnitLimit?: number | "estimate";
  /** Legacy and v0 only. Micro-lamports per compute unit. */
  computeUnitPriceMicroLamports?: bigint;
  /** V1 only. Total priority fee in lamports. */
  priorityFeeLamports?: bigint;
}

const MAX_COMPUTE_UNITS = 1_400_000;

/** Type representing a recent blockhash and its lifetime validity. */
type LatestBlockhash = Readonly<{
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}>;

const TRANSACTION_LOOKUP_TIMEOUT_MS = 30_000;
const TRANSACTION_LOOKUP_POLL_INTERVAL_MS = 1_000;
const TRANSACTION_LOOKUP_TIMEOUT_MESSAGE =
  "Timed out waiting for transaction lookup";
const SETTLEMENT_TIMEOUT_MS = 120_000;
const SETTLEMENT_POLL_INTERVAL_MS = 1_000;

class DeadlineExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeadlineExceededError";
  }
}

async function withDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  cancel: () => void,
  timeoutMessage = TRANSACTION_LOOKUP_TIMEOUT_MESSAGE,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    void promise.catch(() => undefined);
    cancel();
    throw new DeadlineExceededError(timeoutMessage);
  }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cancel();
      reject(new DeadlineExceededError(timeoutMessage));
    }, remaining);
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (Date.now() >= deadline) {
          cancel();
          reject(new DeadlineExceededError(timeoutMessage));
        } else {
          resolve(value);
        }
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (Date.now() >= deadline) {
          cancel();
          reject(new DeadlineExceededError(timeoutMessage));
        } else {
          reject(error);
        }
      },
    );
  });
}

async function getTransactionWithRetry<T>(
  getTransaction: (abortSignal: AbortSignal) => Promise<T | null>,
  hasMetadata: (transaction: T) => boolean,
): Promise<T> {
  const deadline = Date.now() + TRANSACTION_LOOKUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const request = new AbortController();
    const transaction = await withDeadline(
      getTransaction(request.signal),
      deadline,
      () => {
        request.abort();
      },
    );
    if (transaction != null && hasMetadata(transaction)) return transaction;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(TRANSACTION_LOOKUP_POLL_INTERVAL_MS, remaining),
      ),
    );
  }
  throw new Error(
    `Transaction not found or meta is null after waiting ${TRANSACTION_LOOKUP_TIMEOUT_MS}ms`,
  );
}

/**
 * Represents a connection to a Solana cluster (HTTP + WebSocket).
 * Provides RPC and subscription APIs for interacting with Solana nodes.
 *
 * This class abstracts sending transactions, confirming them, and fetching
 * blockhashes — and optionally integrates with router nodes that support
 * `getBlockhashForAccounts`.
 */
export class Connection {
  clusterUrlHttp: string;
  clusterUrlWs: string;
  rpc: Rpc<SolanaRpcApi>;
  rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi>;
  isMagicRouter: boolean;

  private constructor(
    clusterUrlHttp: string,
    clusterUrlWs: string,
    rpc: Rpc<SolanaRpcApi>,
    rpcSubscriptions: RpcSubscriptions<SolanaRpcSubscriptionsApi>,
    isRouter = false,
  ) {
    this.clusterUrlHttp = clusterUrlHttp;
    this.clusterUrlWs = clusterUrlWs;
    this.rpc = rpc;
    this.rpcSubscriptions = rpcSubscriptions;
    this.isMagicRouter = isRouter;
  }

  /**
   * Creates a new `Connection` instance for a given Solana cluster.
   * Automatically detects whether the node supports router extensions.
   *
   * @param clusterUrlHttp - The HTTP RPC endpoint of the cluster.
   * @param clusterUrlWs - (Optional) The WebSocket endpoint. Defaults to
   *                       the same URL with `ws` instead of `http`.
   *
   * @returns A ready-to-use `Connection` instance.
   */
  public static async create(
    clusterUrlHttp: string,
    clusterUrlWs?: string,
  ): Promise<Connection> {
    const isRouterResult = await isRouter(clusterUrlHttp);
    const rpc = createSolanaRpc(clusterUrlHttp);
    const rpcSubscriptions = createSolanaRpcSubscriptions(
      clusterUrlWs ?? clusterUrlHttp.replace(/^http/, "ws"),
    );
    return new Connection(
      clusterUrlHttp,
      clusterUrlWs ?? clusterUrlHttp.replace(/^http/, "ws"),
      rpc,
      rpcSubscriptions,
      isRouterResult,
    );
  }

  /**
   * Waits for a transaction to reach the desired commitment level.
   *
   * @param signature - The transaction signature to confirm.
   * @param options - Confirmation configuration.
   * @param options.commitment - Desired commitment level (e.g., "confirmed", "finalized").
   * @param options.abortSignal - Optional signal to abort waiting after a timeout.
   */
  public async confirmTransaction(
    signature: Signature,
    options?: {
      commitment?: Commitment;
      abortSignal?: AbortSignal;
    },
  ): Promise<void> {
    const {
      commitment = "confirmed",
      abortSignal = AbortSignal.timeout(12000),
    } = options ?? {};
    const solanaRpc = {
      rpc: this.rpc,
      rpcSubscriptions: this.rpcSubscriptions,
    };
    const getRecentSignatureConfirmationPromise =
      createRecentSignatureConfirmationPromiseFactory(solanaRpc);
    await waitForRecentTransactionConfirmationUntilTimeout({
      abortSignal,
      getTimeoutPromise,
      getRecentSignatureConfirmationPromise,
      signature,
      commitment,
    });
  }

  /**
   * Prepares a transaction by fetching the latest blockhash for its accounts
   * and setting the transaction’s blockhash lifetime accordingly.
   *
   * This ensures that the transaction is valid for the current Solana network state
   * before signing or sending it.
   *
   * @param transaction - The transaction message to prepare, which must include a fee payer.
   * @param budget - Optional compute and fee settings. Estimation uses the routed
   * blockhash and respects an existing limit as a ceiling.
   * @returns A new `TransactionMessage` with the blockhash lifetime set, ready for signing or sending.
   *
   * @example
   * ```ts
   * const preparedTx = await connection.prepareTransactionWithLatestBlockhash(txMessage);
   * const signature = await connection.sendTransaction(preparedTx, [signer]);
   * ```
   */
  public async prepareTransactionWithLatestBlockhash(
    transaction: TransactionMessage & TransactionMessageWithFeePayer,
    budget: TransactionBudget = {},
  ) {
    const {
      computeUnitLimit,
      computeUnitPriceMicroLamports,
      priorityFeeLamports,
    } = budget;
    if (
      computeUnitPriceMicroLamports !== undefined &&
      transaction.version === 1
    ) {
      throw new Error("Use priorityFeeLamports for v1 transactions");
    }
    if (priorityFeeLamports !== undefined && transaction.version !== 1) {
      throw new Error(
        "Use computeUnitPriceMicroLamports for legacy and v0 transactions",
      );
    }
    if (
      typeof computeUnitLimit === "number" &&
      (!Number.isInteger(computeUnitLimit) ||
        computeUnitLimit <= 0 ||
        computeUnitLimit > MAX_COMPUTE_UNITS)
    ) {
      throw new RangeError("computeUnitLimit must be between 1 and 1,400,000");
    }
    const fee = priorityFeeLamports ?? computeUnitPriceMicroLamports;
    if (fee !== undefined && (fee < 0n || fee > 0xffff_ffff_ffff_ffffn)) {
      throw new RangeError(
        "Priority fee or compute unit price must fit in a u64",
      );
    }
    const priced =
      fee === undefined
        ? transaction
        : transaction.version === 1
          ? setTransactionMessagePriorityFeeLamports(fee, transaction)
          : setTransactionMessageComputeUnitPrice(fee, transaction);
    const message =
      typeof computeUnitLimit === "number"
        ? setTransactionMessageComputeUnitLimit(computeUnitLimit, priced)
        : priced;
    const latestBlockhash =
      await this.getLatestBlockhashForTransaction(message);
    const prepared = setTransactionMessageLifetimeUsingBlockhash(
      latestBlockhash,
      message,
    );
    if (computeUnitLimit !== "estimate") return prepared;

    // Replacing a router-selected blockhash can simulate against the wrong bank.
    const ceiling = Math.min(
      MAX_COMPUTE_UNITS,
      getTransactionMessageComputeUnitLimit(prepared) ?? MAX_COMPUTE_UNITS,
    );
    // The probe's higher limit would inflate a per-unit fee. Keep the
    // instruction in place so programs inspecting instruction indices see it.
    const simulationMessage =
      prepared.version !== 1 &&
      getTransactionMessageComputeUnitPrice(prepared) !== undefined
        ? setTransactionMessageComputeUnitPrice(0n, prepared)
        : prepared;
    const probe = setTransactionMessageComputeUnitLimit(
      ceiling,
      simulationMessage,
    );
    const wire = getBase64EncodedWireTransaction(compileTransaction(probe));
    const { value } = await this.rpc
      .simulateTransaction(wire, {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: false,
      })
      .send();
    if (value.err !== null) {
      throw new Error(
        `Transaction simulation failed: ${JSON.stringify(value.err)}`,
      );
    }
    const consumed = Number(value.unitsConsumed);
    if (
      !Number.isSafeInteger(consumed) ||
      consumed <= 0 ||
      consumed > ceiling
    ) {
      throw new Error("Invalid unitsConsumed in simulation response");
    }
    const units = Math.min(ceiling, Math.ceil((consumed * 11) / 10));
    return setTransactionMessageComputeUnitLimit(units, prepared);
  }

  /**
   * Sends a transaction message to the network.
   *
   * This method:
   * 1. Fetches the latest blockhash for the writable accounts. (optional)
   * 2. Sets it as the transaction’s lifetime. (optional)
   * 3. Signs and serializes the transaction. (optional)
   * 4. Sends it to the cluster.
   *
   * @param transaction - The transaction message to send.
   * @param signers - Array of signers to partially sign the transaction.
   * @param options - (Optional) Transaction sending configuration.
   * @returns The signature of the sent transaction.
   */
  public async sendTransaction(
    transaction:
      | Transaction
      | (Transaction & TransactionWithBlockhashLifetime)
      | (TransactionMessage & TransactionMessageWithFeePayer),
    signers: CryptoKeyPair[],
    options?: { skipPreflight?: boolean; preflightCommitment?: Commitment },
  ): Promise<Signature> {
    const { skipPreflight = true, preflightCommitment = "confirmed" } =
      options ?? {};

    const hasBlockhash =
      "lifetimeConstraint" in transaction &&
      typeof transaction.lifetimeConstraint === "object" &&
      transaction.lifetimeConstraint !== null &&
      "blockhash" in transaction.lifetimeConstraint &&
      (transaction.lifetimeConstraint as { blockhash?: unknown }).blockhash !==
        undefined;

    const serializeAndSendTransaction = async (tx: Transaction) => {
      const serialized = getBase64EncodedWireTransaction(tx);
      return this.rpc
        .sendTransaction(serialized, {
          encoding: "base64",
          skipPreflight,
          preflightCommitment,
          ...options,
        })
        .send();
    };

    // Case 1: Already serialized form
    if ("signatures" in transaction && "messageBytes" in transaction) {
      const fullySigned = isFullySignedTransaction(transaction);

      if (fullySigned) {
        return serializeAndSendTransaction(transaction);
      }

      assertIsTransactionWithBlockhashLifetime(transaction);
      const signedTransaction = await this.partiallySignTransaction(
        signers,
        transaction,
      );
      isFullySignedTransaction(signedTransaction);
      return serializeAndSendTransaction(signedTransaction);
    }

    // Case 2: TransactionMessage form
    if (!hasBlockhash) {
      transaction =
        await this.prepareTransactionWithLatestBlockhash(transaction);
    }

    assertIsTransactionMessageWithBlockhashLifetime(transaction);
    const compiled = compileTransaction(transaction);
    const signedTransaction = await this.partiallySignTransaction(
      signers,
      compiled,
    );
    return serializeAndSendTransaction(signedTransaction);
  }

  /**
   * Partially signs a compiled transaction using the provided keypair signers.
   *
   * This method takes a `TransactionMessage` (which includes a fee payer and a valid blockhash lifetime),
   * compiles it, and applies partial signatures from one or more signers.
   *
   * The resulting transaction can be further signed by additional parties before being sent to the network.
   *
   * @param signers - An array of {@link CryptoKeyPair} objects used to partially sign the transaction.
   * @param transaction - The transaction message to sign, which must include a fee payer and a blockhash lifetime.
   *
   * @returns A read-only, partially signed transaction that includes:
   * - The compiled message bytes.
   * - A signatures map.
   * - The blockhash lifetime information.
   *
   * @example
   * ```ts
   * const tx = await connection.prepareTransactionWithLatestBlockhash(transaction);
   * const partiallySigned = await connection.partiallySignTransaction([signer1, signer2], tx);
   *
   * // Later, another party can add their signature:
   * const fullySigned = await connection.fullySignTransaction([signer3], partiallySigned);
   * ```
   */
  public async partiallySignTransaction(
    signers: CryptoKeyPair[],
    transaction: Transaction & TransactionWithLifetime,
  ): Promise<Transaction & TransactionWithLifetime> {
    const signedTransaction = await partiallySignTransaction(
      signers,
      transaction,
    );
    return signedTransaction;
  }

  /**
   * Sends and confirms a transaction atomically.
   * Internally combines {@link sendTransaction} and {@link confirmTransaction}.
   *
   * @param transaction - The transaction message to send.
   * @param signers - Array of signers for the transaction.
   * @param config - Optional confirmation configuration.
   * @returns The confirmed transaction signature.
   */
  public async sendAndConfirmTransaction(
    transaction: TransactionMessage & TransactionMessageWithFeePayer,
    signers: CryptoKeyPair[],
    config: SendAndConfirmTransactionConfig,
  ): Promise<Signature> {
    const signature = await this.sendTransaction(transaction, signers, config);
    await this.confirmTransaction(signature, config);
    return signature;
  }

  /**
   * Fetches the latest blockhash for a transaction.
   * Uses a router endpoint if available; otherwise falls back to standard RPC.
   *
   * @param transaction - Transaction message to inspect for writable accounts.
   * @returns The latest blockhash and last valid block height.
   */
  public async getLatestBlockhashForTransaction(
    transaction: TransactionMessage & TransactionMessageWithFeePayer,
  ): Promise<Readonly<LatestBlockhash>> {
    const writableAccounts = getWritableAccounts(transaction);

    if (this.isMagicRouter) {
      const blockHashResponse = await fetch(this.clusterUrlHttp, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getBlockhashForAccounts",
          params: [writableAccounts],
        }),
      });

      const { result } = (await blockHashResponse.json()) as {
        result: { blockhash: string; lastValidBlockHeight: number };
      };

      if (!result?.blockhash || !result?.lastValidBlockHeight) {
        throw new Error(`Invalid RPC response: ${JSON.stringify(result)}`);
      }

      return {
        blockhash: result.blockhash as Blockhash,
        lastValidBlockHeight: BigInt(result.lastValidBlockHeight),
      };
    } else {
      const blockhashResponse = await this.rpc.getLatestBlockhash().send();
      if (
        blockhashResponse?.value?.blockhash == null ||
        blockhashResponse?.value?.lastValidBlockHeight == null
      ) {
        throw new Error(
          `Invalid blockhash response: ${JSON.stringify(blockhashResponse)}`,
        );
      }
      return blockhashResponse.value;
    }
  }

  /**
   * Retrieves the final commitment signature for a given base layer transaction.
   *
   * ⚠️ **Important:** This method must be called using a `Connection` instance
   * configured for an **ephemeral rollup** (not a standard Solana RPC connection).
   * The ephemeral rollup connection is required to access the scheduling and commit logs.
   *
   * @param signature - The transaction signature of the accounts commitment transaction to the base layer.
   * @returns A `Promise<string>` that resolves with the commitment signature found in the commit logs.
   *
   * @throws {Error} If the transaction or its metadata cannot be found, if the
   *                 scheduling transaction failed (`meta.err`), or if the
   *                 expected log messages are missing from either scheduling or commit stages.
   */
  public async getCommitmentSignature(
    signature: Signature,
  ): Promise<Signature> {
    const txSchedulingSgn = await getTransactionWithRetry(
      async (abortSignal) =>
        this.rpc
          .getTransaction(signature, {
            encoding: "base64",
            // Version 1 includes legacy and version 0 transactions as well.
            maxSupportedTransactionVersion: 1,
          })
          .send({ abortSignal }),
      (transaction) => transaction.meta != null,
    );

    if (txSchedulingSgn?.meta == null) {
      throw new Error("Transaction not found or meta is null");
    }
    // A later instruction can fail after magic-program logs ScheduledCommitSent.
    // In that case the overall transaction fails and nothing was scheduled, so
    // we must not return a signature that will never land on the ER.
    if (txSchedulingSgn.meta.err != null) {
      throw new Error(
        "Transaction failed; commitment was not scheduled (ScheduledCommitSent logs from earlier instructions are not reliable when the transaction errors)",
      );
    }
    const magicLogs = logsFromProgram(
      txSchedulingSgn.meta.logMessages ?? [],
      MAGIC_PROGRAM_ID,
    );
    // Validator v1 logs the scheduled signature directly; v2 logs an outbox to poll.
    const scheduledCommitSgn = parseScheduleCommitsLogsMessage(magicLogs);
    if (scheduledCommitSgn != null) {
      await this.confirmTransaction(scheduledCommitSgn);

      const txCommitInfo = await this.rpc
        .getTransaction(scheduledCommitSgn, {
          encoding: "base64",
          commitment: "confirmed",
          // Version 1 includes legacy and version 0 transactions as well.
          maxSupportedTransactionVersion: 1,
        })
        .send();

      if (txCommitInfo?.meta == null) {
        throw new Error("Transaction not found or meta is null");
      }
      if (txCommitInfo.meta.err != null) {
        throw new Error(
          "Scheduled commit transaction failed; commitment signature is not available",
        );
      }

      const commitmentSignature = parseCommitsLogsMessage(
        logsFromProgram(txCommitInfo.meta.logMessages ?? [], MAGIC_PROGRAM_ID),
      );
      if (commitmentSignature == null) {
        throw new Error("Unable to find Commitment signature");
      }
      return commitmentSignature;
    }

    // Validator v2 publishes settlement receipts through the scheduled outbox.
    const outboxAddresses = parseOutboxAddresses(magicLogs);
    if (outboxAddresses.length > 1) {
      throw new Error(
        "Scheduling transaction created multiple intents; this method returns one signature",
      );
    }
    if (outboxAddresses.length === 0) {
      throw new Error(
        "Scheduled commit signature or settlement outbox not found",
      );
    }

    return this.waitForOutboxSignature(outboxAddresses[0] as Address);
  }

  private async waitForOutboxSignature(
    outboxAddress: Address,
  ): Promise<Signature> {
    const deadline = Date.now() + SETTLEMENT_TIMEOUT_MS;
    const timeoutMessage = `Timed out waiting for settlement outbox ${outboxAddress}`;
    const inspected = new Set<string>();

    while (Date.now() < deadline) {
      const signaturesRequest = new AbortController();
      const signaturesPromise = this.rpc
        .getSignaturesForAddress(outboxAddress, { limit: 1_000 })
        .send({ abortSignal: signaturesRequest.signal });
      const signatures = await withDeadline(
        signaturesPromise,
        deadline,
        () => {
          signaturesRequest.abort();
        },
        timeoutMessage,
      );

      for (const item of signatures) {
        if (inspected.has(item.signature)) continue;

        let tx;
        const transactionRequest = new AbortController();
        try {
          tx = await withDeadline(
            this.rpc
              .getTransaction(item.signature, {
                encoding: "jsonParsed",
                // Outbox history may contain version 1 transactions from validator v2.
                maxSupportedTransactionVersion: 1,
              })
              .send({ abortSignal: transactionRequest.signal }),
            deadline,
            () => {
              transactionRequest.abort();
            },
            timeoutMessage,
          );
        } catch (error) {
          if (error instanceof DeadlineExceededError) throw error;
          continue;
        }
        if (tx?.meta == null) continue;
        inspected.add(item.signature);
        if (tx.meta.err !== null) continue;

        const receiptSignature = signatureFromReceipt(tx, outboxAddress);
        if (receiptSignature != null) {
          if (Date.now() >= deadline) {
            throw new DeadlineExceededError(timeoutMessage);
          }
          return receiptSignature as Signature;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(SETTLEMENT_POLL_INTERVAL_MS, remaining)),
        );
      }
    }

    throw new DeadlineExceededError(timeoutMessage);
  }

  /**
   * Retrieves the balance of an account in lamports.
   *
   * @param address - The address of the account to check the balance for.
   * @param options - Optional configuration for the RPC call.
   * @param options.commitment - The desired commitment level (e.g., "confirmed", "finalized").
   * @returns A `Promise<bigint>` that resolves with the balance in lamports.
   *
   * @throws {Error} If the account is not found or the RPC call fails.
   *
   * @example
   * ```ts
   * const balance = await connection.getBalance(address);
   * console.log(`Balance: ${balance} lamports`);
   * ```
   */
  public async getBalance(
    address: Address,
    options?: { commitment?: Commitment },
  ): Promise<bigint> {
    const result = await this.rpc
      .getBalance(address, {
        commitment: options?.commitment,
      })
      .send();
    return BigInt(result.value);
  }
}

export interface SendAndConfirmTransactionConfig {
  /** Commitment level for transaction confirmation */
  commitment?: Commitment;
  /** Signal to abort waiting for confirmation */
  abortSignal?: AbortSignal;
  /** Whether to skip preflight checks */
  skipPreflight?: boolean;
  /** Commitment level for preflight checks */
  preflightCommitment?: Commitment;
  /** Optional maximum retries */
  maxRetries?: number;
  /** Optional timeout in milliseconds */
  timeout?: number;
}
