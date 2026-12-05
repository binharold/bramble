/**
 * A signed privacy write whose send lost its answer is released as dropped only
 * when its sender's nonce is already spent past it in an ACCEPTED_ON_L1 block
 * at least PROVING_BLOCK_DEPTH below the tip, read at that block's hash, and a
 * second status lookup still misses (#705). Depth alone never releases it, since
 * Starknet has reorganized deeper than PROVING_BLOCK_DEPTH; every malformed,
 * unfinalized, or failing block, tip, or nonce answer keeps `submitting` closed.
 */

import { describe, expect, test } from "bun:test";
import {
  memoryStrk20MaturityStore,
  STRK20_PRIOR_WRITE_UNRESOLVED,
  type Strk20MaturityRecord,
} from "@bramble/privacy/maturity";
import { createStrk20MaturityRuntime } from "@bramble/privacy/official-sdk-maturity";
import { STARK_FIELD_PRIME } from "@bramble/wallet-model/networks";
import type { RpcProvider } from "starknet";
import { PROVING_BLOCK_DEPTH } from "../../src/sdk/official-sdk-maturity-resolution";

const scope = {
  accountId: "SN_SEPOLIA:0xabc",
  networkId: "SN_SEPOLIA" as const,
  poolAddress: "0x123",
};
const signed = { nonce: "0x5", senderAddress: "0xdef", transactionHash: "0x456" };
const stuck: Strk20MaturityRecord = { ...signed, state: "submitting" };

const notFound = (): Error =>
  Object.assign(new Error("RPC: starknet_getTransactionStatus"), { baseError: { code: 29 } });

const hashOf = (block: number): string => `0x${(0xb000 + block).toString(16)}`;

type NonceRead = { readonly address: string; readonly block: unknown };

type ChainOptions = {
  readonly block?: (number: number) => Promise<unknown> | unknown;
  readonly l1?: number;
  readonly nonce?: (block: unknown) => Promise<unknown> | unknown;
  readonly tip: number | (() => Promise<unknown> | unknown);
};

const chain = (options: ChainOptions) => {
  const { l1 = 60, tip } = options;
  const blockReads: number[] = [];
  const nonceReads: NonceRead[] = [];
  const statusReads: string[] = [];
  const provider = {
    getBlockNumber: async () => (typeof tip === "function" ? await tip() : tip),
    getBlockWithTxHashes: async (number: number) => {
      blockReads.push(number);
      if (options.block) {
        return await options.block(number);
      }
      return {
        block_hash: hashOf(number),
        block_number: number,
        status: number <= l1 ? "ACCEPTED_ON_L1" : "ACCEPTED_ON_L2",
      };
    },
    getNonceForAddress: async (address: string, block: unknown) => {
      nonceReads.push({ address, block });
      return options.nonce ? await options.nonce(block) : "0x6";
    },
    getTransactionStatus: async (hash: string) => {
      statusReads.push(hash);
      throw notFound();
    },
  } as unknown as RpcProvider;
  return { blockReads, nonceReads, provider, statusReads };
};

const seeded = async () => {
  const store = memoryStrk20MaturityStore();
  await store.write(scope, stuck);
  return store;
};

const runtimeFor = (store: ReturnType<typeof memoryStrk20MaturityStore>) =>
  createStrk20MaturityRuntime({ maturityBudgetMs: 50, pause: async () => undefined, store });

describe("releasing a dropped signed write on L1-final nonce evidence (#705)", () => {
  test("stays closed when no block is ACCEPTED_ON_L1, even if L2 shows the nonce spent", async () => {
    const store = await seeded();
    const { nonceReads, provider, statusReads } = chain({
      l1: -1,
      nonce: () => "0x6",
      tip: 100,
    });

    await expect(runtimeFor(store).provingBlock(provider, scope)).rejects.toThrow(
      STRK20_PRIOR_WRITE_UNRESOLVED,
    );
    expect(nonceReads).toEqual([]);
    expect(statusReads).toEqual([signed.transactionHash]);
    expect(await store.read(scope)).toEqual(stuck);
  });

  test("stays closed when the nonce is only spent in an L2 block above L1 finality", async () => {
    const store = await seeded();
    const { nonceReads, provider, statusReads } = chain({
      l1: 60,
      // Spent at the L2 ceiling block 90, but still unspent at L1-finalized block 60.
      nonce: (block) => (block === hashOf(60) ? "0x5" : "0x6"),
      tip: 100,
    });

    await expect(runtimeFor(store).provingBlock(provider, scope)).rejects.toThrow(
      STRK20_PRIOR_WRITE_UNRESOLVED,
    );
    expect(nonceReads).toEqual([{ address: signed.senderAddress, block: hashOf(60) }]);
    expect(statusReads).toEqual([signed.transactionHash]);
    expect(await store.read(scope)).toEqual(stuck);
  });

  test("releases when the nonce is spent at the latest L1-finalized block hash", async () => {
    const store = await seeded();
    const { nonceReads, provider, statusReads } = chain({
      l1: 60,
      nonce: (block) => (block === hashOf(60) ? "0x6" : "0x5"),
      tip: 100,
    });

    await expect(runtimeFor(store).provingBlock(provider, scope)).resolves.toBe(
      100 - PROVING_BLOCK_DEPTH,
    );
    expect(nonceReads).toEqual([{ address: signed.senderAddress, block: hashOf(60) }]);
    expect(statusReads).toEqual([signed.transactionHash, signed.transactionHash]);
    expect(await store.read(scope)).toBeNull();
  });

  test("releases when the ceiling block itself is ACCEPTED_ON_L1 (tip = PROVING_BLOCK_DEPTH, l1 = 0)", async () => {
    const store = await seeded();
    const { blockReads, nonceReads, provider, statusReads } = chain({
      l1: 0,
      nonce: (block) => (block === hashOf(0) ? "0x6" : "0x5"),
      tip: PROVING_BLOCK_DEPTH,
    });

    await expect(runtimeFor(store).provingBlock(provider, scope)).resolves.toBe(0);
    expect(blockReads).toEqual([0]);
    expect(nonceReads).toEqual([{ address: signed.senderAddress, block: hashOf(0) }]);
    expect(statusReads).toEqual([signed.transactionHash, signed.transactionHash]);
    expect(await store.read(scope)).toBeNull();
  });

  test("stays closed when tip is below PROVING_BLOCK_DEPTH", async () => {
    const store = await seeded();
    const { blockReads, nonceReads, provider, statusReads } = chain({
      l1: 0,
      nonce: () => "0x6",
      tip: PROVING_BLOCK_DEPTH - 1,
    });

    await expect(runtimeFor(store).provingBlock(provider, scope)).rejects.toThrow(
      STRK20_PRIOR_WRITE_UNRESOLVED,
    );
    expect(blockReads).toEqual([]);
    expect(nonceReads).toEqual([]);
    expect(statusReads).toEqual([signed.transactionHash]);
    expect(await store.read(scope)).toEqual(stuck);
  });

  test("stays closed on unsafe, malformed, or throwing tip heights", async () => {
    const badTips: ReadonlyArray<readonly [string, () => Promise<unknown> | unknown]> = [
      ["above MAX_SAFE_INTEGER", () => Number.MAX_SAFE_INTEGER + 1],
      ["NaN", () => Number.NaN],
      ["Infinity", () => Number.POSITIVE_INFINITY],
      ["non-integer", () => PROVING_BLOCK_DEPTH + 0.5],
      ["negative", () => -1],
      ["string", () => "100"],
      ["throwing getBlockNumber", () => Promise.reject(new Error("tip unavailable"))],
    ];

    for (const [label, tip] of badTips) {
      const store = await seeded();
      const { blockReads, nonceReads, provider, statusReads } = chain({
        l1: 60,
        nonce: () => "0x6",
        tip,
      });

      await expect(runtimeFor(store).provingBlock(provider, scope), label).rejects.toThrow(
        STRK20_PRIOR_WRITE_UNRESOLVED,
      );
      expect(blockReads, label).toEqual([]);
      expect(nonceReads, label).toEqual([]);
      expect(statusReads, label).toEqual([signed.transactionHash]);
      expect(await store.read(scope), label).toEqual(stuck);
    }
  });

  test("stays closed on malformed, zero, negative, out-of-field, wrong-number, or throwing block answers", async () => {
    const primeHex = `0x${STARK_FIELD_PRIME.toString(16)}`;
    const maxHex = `0x${"f".repeat(64)}`;
    const badBlocks: ReadonlyArray<
      readonly [string, (number: number) => Promise<unknown> | unknown]
    > = [
      ["null block", () => null],
      ["undefined block", () => undefined],
      ["primitive block", () => "ACCEPTED_ON_L1"],
      [
        "non-hex block_hash",
        (number) => ({ block_hash: "not-hex", block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "zero block_hash",
        (number) => ({ block_hash: "0x0", block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "empty block_hash",
        (number) => ({ block_hash: "", block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "negative decimal block_hash",
        (number) => ({ block_hash: "-1", block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "negative hex block_hash",
        (number) => ({ block_hash: "-0x1", block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "field-prime block_hash",
        (number) => ({ block_hash: primeHex, block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "out-of-field block_hash",
        (number) => ({ block_hash: maxHex, block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "non-string block_hash",
        (number) => ({ block_hash: 123, block_number: number, status: "ACCEPTED_ON_L1" }),
      ],
      [
        "wrong block_number",
        (number) => ({
          block_hash: hashOf(number),
          block_number: number + 1,
          status: "ACCEPTED_ON_L1",
        }),
      ],
      ["throwing getBlockWithTxHashes", () => Promise.reject(new Error("block lookup failed"))],
    ];

    for (const [label, block] of badBlocks) {
      const store = await seeded();
      const { nonceReads, provider, statusReads } = chain({
        block,
        nonce: () => "0x6",
        tip: 100,
      });

      await expect(runtimeFor(store).provingBlock(provider, scope), label).rejects.toThrow(
        STRK20_PRIOR_WRITE_UNRESOLVED,
      );
      expect(nonceReads, label).toEqual([]);
      expect(statusReads, label).toEqual([signed.transactionHash]);
      expect(await store.read(scope), label).toEqual(stuck);
    }
  });

  test("stays closed on malformed, negative, out-of-field, or throwing nonce answers", async () => {
    const primeHex = `0x${STARK_FIELD_PRIME.toString(16)}`;
    const maxHex = `0x${"f".repeat(64)}`;
    const badNonces: ReadonlyArray<readonly [string, () => Promise<unknown> | unknown]> = [
      ["null nonce", () => null],
      ["undefined nonce", () => undefined],
      ["numeric nonce", () => 6],
      ["non-hex nonce", () => "not-hex"],
      ["negative decimal nonce", () => "-6"],
      ["negative hex nonce", () => "-0x6"],
      ["field-prime nonce", () => primeHex],
      ["out-of-field nonce", () => maxHex],
      ["throwing getNonceForAddress", () => Promise.reject(new Error("nonce lookup failed"))],
    ];

    for (const [label, nonce] of badNonces) {
      const store = await seeded();
      const { nonceReads, provider, statusReads } = chain({
        l1: 60,
        nonce,
        tip: 100,
      });

      await expect(runtimeFor(store).provingBlock(provider, scope), label).rejects.toThrow(
        STRK20_PRIOR_WRITE_UNRESOLVED,
      );
      expect(nonceReads, label).toEqual([{ address: signed.senderAddress, block: hashOf(60) }]);
      expect(statusReads, label).toEqual([signed.transactionHash]);
      expect(await store.read(scope), label).toEqual(stuck);
    }
  });
});
