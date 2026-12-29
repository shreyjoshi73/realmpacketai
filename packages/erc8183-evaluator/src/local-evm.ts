import { createBlock } from "@ethereumjs/block";
import { Common, Hardfork, Mainnet } from "@ethereumjs/common";
import { createTxFromRLP } from "@ethereumjs/tx";
import {
  bytesToHex,
  createAccount,
  createAddressFromString,
  hexToBytes,
} from "@ethereumjs/util";
import { createVM, runTx, type VM } from "@ethereumjs/vm";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

interface RpcLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  removed: boolean;
}

interface RpcReceipt {
  transactionHash: Hex;
  transactionIndex: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  from: Address;
  to: Address | null;
  cumulativeGasUsed: Hex;
  gasUsed: Hex;
  effectiveGasPrice: Hex;
  contractAddress: Address | null;
  logs: RpcLog[];
  logsBloom: Hex;
  status: Hex;
  type: Hex;
}

interface RpcTransaction {
  hash: Hex;
  nonce: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
  from: Address;
  to: Address | null;
  value: Hex;
  gasPrice: Hex;
  gas: Hex;
  input: Hex;
  type: Hex;
}

interface RpcBlock {
  number: Hex;
  hash: Hex;
  parentHash: Hex;
  timestamp: Hex;
  gasLimit: Hex;
  gasUsed: Hex;
  baseFeePerGas: Hex;
  transactions: Hex[];
}

export interface LocalEvm {
  chain: Chain;
  vm: VM;
  publicClient: PublicClient;
  createWallet(account: PrivateKeyAccount): WalletClient;
  fundEth(address: Address, wei: bigint): Promise<void>;
  advanceTime(seconds: number): void;
  getTimestamp(): bigint;
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

const DEFAULT_GAS_LIMIT = 30_000_000n;
const DEFAULT_BASE_FEE = 1_000_000_000n;
const ZERO_BLOOM = `0x${"00".repeat(256)}` as Hex;
const ZERO_HASH = `0x${"00".repeat(32)}` as Hex;

function toHexQty(value: bigint | number): Hex {
  return `0x${BigInt(value).toString(16)}` as Hex;
}

function fakeBlockHash(blockNumber: bigint): Hex {
  return `0x${blockNumber.toString(16).padStart(64, "0")}` as Hex;
}

function parseBlockTag(tag: unknown, latestBlock: bigint): bigint {
  if (tag === undefined || tag === null || tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized") {
    return latestBlock;
  }
  if (tag === "earliest") {
    return 0n;
  }
  if (typeof tag === "string") {
    return BigInt(tag);
  }
  if (typeof tag === "bigint" || typeof tag === "number") {
    return BigInt(tag);
  }
  return latestBlock;
}

interface CallObject {
  from?: Address;
  to?: Address;
  gas?: Hex;
  gasPrice?: Hex;
  value?: Hex;
  data?: Hex;
}

function makeRpcRevertError(revertData?: Uint8Array): Error & { code: number; data?: Hex } {
  const err = new Error("execution reverted") as Error & {
    code: number;
    data?: Hex;
  };
  err.code = 3;
  if (revertData && revertData.length > 0) {
    err.data = bytesToHex(revertData) as Hex;
  }
  return err;
}

/**
 * Pure-JS, zero-native-binary in-process EVM powered by `@ethereumjs/vm` v10
 * exposed through a minimal EIP-1193 provider compatible with `viem`.
 */
export async function createLocalEvm(options?: {
  chainId?: number;
  initialAccounts?: Address[];
  initialEthWei?: bigint;
}): Promise<LocalEvm> {
  const chainId = options?.chainId ?? 31337;
  const common = new Common({
    chain: {
      ...Mainnet,
      chainId,
      name: "realm-local-evm",
    },
    hardfork: Hardfork.Shanghai,
  });

  const vm = await createVM({ common });

  let blockNumber = 0n;
  let timestamp = BigInt(Math.floor(Date.now() / 1000));

  const blocks = new Map<bigint, RpcBlock>();
  const txs = new Map<Hex, RpcTransaction>();
  const receipts = new Map<Hex, RpcReceipt>();
  const allLogs: RpcLog[] = [];

  const genesis: RpcBlock = {
    number: "0x0",
    hash: fakeBlockHash(0n),
    parentHash: ZERO_HASH,
    timestamp: toHexQty(timestamp),
    gasLimit: toHexQty(DEFAULT_GAS_LIMIT),
    gasUsed: "0x0",
    baseFeePerGas: toHexQty(DEFAULT_BASE_FEE),
    transactions: [],
  };
  blocks.set(0n, genesis);

  const fundEth = async (address: Address, wei: bigint): Promise<void> => {
    const addr = createAddressFromString(address);
    const existing = await vm.stateManager.getAccount(addr);
    const next = createAccount({
      nonce: existing?.nonce ?? 0n,
      balance: wei,
      storageRoot: existing?.storageRoot,
      codeHash: existing?.codeHash,
    });
    await vm.stateManager.putAccount(addr, next);
  };

  if (options?.initialAccounts) {
    const initialWei = options.initialEthWei ?? 100n * 10n ** 18n;
    for (const addr of options.initialAccounts) {
      await fundEth(addr, initialWei);
    }
  }

  const makeHeaderBlock = (num: bigint, ts: bigint) =>
    createBlock(
      {
        header: {
          number: num,
          timestamp: ts,
          gasLimit: DEFAULT_GAS_LIMIT,
          baseFeePerGas: DEFAULT_BASE_FEE,
        },
      },
      { common },
    );

  const executeCall = async (callObj: CallObject) => {
    const caller = callObj.from ? createAddressFromString(callObj.from) : undefined;
    const to = callObj.to ? createAddressFromString(callObj.to) : undefined;
    const data = callObj.data ? hexToBytes(callObj.data) : new Uint8Array();
    const value = callObj.value ? BigInt(callObj.value) : 0n;
    const gasLimit = callObj.gas ? BigInt(callObj.gas) : DEFAULT_GAS_LIMIT;

    await vm.stateManager.checkpoint();
    try {
      return await vm.evm.runCall({
        caller,
        origin: caller,
        to,
        data,
        value,
        gasLimit,
        block: makeHeaderBlock(blockNumber, timestamp),
      });
    } finally {
      await vm.stateManager.revert();
    }
  };

  const request = async ({
    method,
    params = [],
  }: {
    method: string;
    params?: unknown[];
  }): Promise<unknown> => {
    switch (method) {
      case "eth_chainId":
        return toHexQty(chainId);

      case "net_version":
        return String(chainId);

      case "eth_accounts":
        return [];

      case "eth_blockNumber":
        return toHexQty(blockNumber);

      case "eth_gasPrice":
        return toHexQty(DEFAULT_BASE_FEE);

      case "eth_maxPriorityFeePerGas":
        return "0x0";

      case "eth_feeHistory": {
        const count = Number(parseBlockTag(params[0], 1n));
        return {
          oldestBlock: toHexQty(blockNumber),
          baseFeePerGas: Array.from({ length: count + 1 }, () =>
            toHexQty(DEFAULT_BASE_FEE),
          ),
          gasUsedRatio: Array.from({ length: count }, () => 0.1),
          reward: Array.from({ length: count }, () => ["0x0"]),
        };
      }

      case "eth_getBlockByNumber": {
        const requested = parseBlockTag(params[0], blockNumber);
        const includeTxs = Boolean(params[1]);
        const block = blocks.get(requested) ?? null;
        if (!block) return null;
        if (!includeTxs) return block;
        return {
          ...block,
          transactions: block.transactions.map((h) => txs.get(h)).filter(Boolean),
        };
      }

      case "eth_getBalance": {
        const addr = createAddressFromString(params[0] as Address);
        const account = await vm.stateManager.getAccount(addr);
        return toHexQty(account?.balance ?? 0n);
      }

      case "eth_getTransactionCount": {
        const addr = createAddressFromString(params[0] as Address);
        const account = await vm.stateManager.getAccount(addr);
        return toHexQty(account?.nonce ?? 0n);
      }

      case "eth_getCode": {
        const addr = createAddressFromString(params[0] as Address);
        const code = await vm.stateManager.getCode(addr);
        return code.length > 0 ? bytesToHex(code) : "0x";
      }

      case "eth_getStorageAt": {
        const addr = createAddressFromString(params[0] as Address);
        const slotHex = (params[1] as Hex).replace(/^0x/, "").padStart(64, "0");
        const val = await vm.stateManager.getStorage(
          addr,
          hexToBytes(`0x${slotHex}` as Hex),
        );
        return `0x${Buffer.from(val).toString("hex").padStart(64, "0")}` as Hex;
      }

      case "eth_call": {
        const callObj = (params[0] ?? {}) as CallObject;
        const result = await executeCall(callObj);
        if (result.execResult.exceptionError) {
          throw makeRpcRevertError(result.execResult.returnValue);
        }
        return result.execResult.returnValue.length > 0
          ? bytesToHex(result.execResult.returnValue)
          : "0x";
      }

      case "eth_estimateGas": {
        const callObj = (params[0] ?? {}) as CallObject;
        const result = await executeCall(callObj);
        if (result.execResult.exceptionError) {
          throw makeRpcRevertError(result.execResult.returnValue);
        }
        const dataBytes = callObj.data ? hexToBytes(callObj.data) : new Uint8Array();
        let calldataGas = 0n;
        for (const byte of dataBytes) {
          calldataGas += byte === 0 ? 4n : 16n;
        }
        const baseGas = callObj.to ? 21_000n : 53_000n;
        const total = baseGas + calldataGas + result.execResult.executionGasUsed;
        const estimated = (total * 12n) / 10n + 50_000n;
        return toHexQty(estimated < DEFAULT_GAS_LIMIT ? estimated : DEFAULT_GAS_LIMIT);
      }

      case "eth_sendRawTransaction": {
        const rawTxHex = params[0] as Hex;
        const tx = createTxFromRLP(hexToBytes(rawTxHex), { common });

        const nextBlockNumber = blockNumber + 1n;
        timestamp += 1n;
        const block = makeHeaderBlock(nextBlockNumber, timestamp);

        const result = await runTx(vm, {
          tx,
          block,
          skipHardForkValidation: true,
        });

        blockNumber = nextBlockNumber;
        const blockHash = fakeBlockHash(blockNumber);
        const txHash = bytesToHex(tx.hash()) as Hex;
        const from = tx.getSenderAddress().toString() as Address;
        const to = tx.to ? (tx.to.toString() as Address) : null;
        const contractAddress = result.createdAddress
          ? (result.createdAddress.toString() as Address)
          : null;

        const rpcLogs: RpcLog[] = [];
        const rawLogs = "logs" in result.receipt ? result.receipt.logs : [];
        rawLogs.forEach((rawLog, idx) => {
          const [logAddr, rawTopics, logData] = rawLog;
          const rpcLog: RpcLog = {
            address: bytesToHex(logAddr) as Address,
            topics: rawTopics.map((t) => bytesToHex(t) as Hex),
            data: logData.length > 0 ? (bytesToHex(logData) as Hex) : "0x",
            blockNumber: toHexQty(blockNumber),
            blockHash,
            transactionHash: txHash,
            transactionIndex: "0x0",
            logIndex: toHexQty(idx),
            removed: false,
          };
          rpcLogs.push(rpcLog);
          allLogs.push(rpcLog);
        });

        const txStatus = result.execResult.exceptionError ? "0x0" : "0x1";
        const effectiveGasPrice =
          "gasPrice" in tx
            ? tx.gasPrice
            : DEFAULT_BASE_FEE;

        const rpcTx: RpcTransaction = {
          hash: txHash,
          nonce: toHexQty(tx.nonce),
          blockHash,
          blockNumber: toHexQty(blockNumber),
          transactionIndex: "0x0",
          from,
          to,
          value: toHexQty(tx.value),
          gasPrice: toHexQty(effectiveGasPrice),
          gas: toHexQty(tx.gasLimit),
          input: tx.data.length > 0 ? (bytesToHex(tx.data) as Hex) : "0x",
          type: toHexQty(tx.type),
        };
        txs.set(txHash, rpcTx);

        const rpcReceipt: RpcReceipt = {
          transactionHash: txHash,
          transactionIndex: "0x0",
          blockHash,
          blockNumber: toHexQty(blockNumber),
          from,
          to,
          cumulativeGasUsed: toHexQty(result.totalGasSpent),
          gasUsed: toHexQty(result.totalGasSpent),
          effectiveGasPrice: toHexQty(effectiveGasPrice),
          contractAddress,
          logs: rpcLogs,
          logsBloom: ZERO_BLOOM,
          status: txStatus,
          type: toHexQty(tx.type),
        };
        receipts.set(txHash, rpcReceipt);

        blocks.set(blockNumber, {
          number: toHexQty(blockNumber),
          hash: blockHash,
          parentHash: fakeBlockHash(blockNumber - 1n),
          timestamp: toHexQty(timestamp),
          gasLimit: toHexQty(DEFAULT_GAS_LIMIT),
          gasUsed: toHexQty(result.totalGasSpent),
          baseFeePerGas: toHexQty(DEFAULT_BASE_FEE),
          transactions: [txHash],
        });

        return txHash;
      }

      case "eth_getTransactionByHash": {
        const hash = (params[0] as Hex).toLowerCase() as Hex;
        return txs.get(hash) ?? null;
      }

      case "eth_getTransactionReceipt": {
        const hash = (params[0] as Hex).toLowerCase() as Hex;
        return receipts.get(hash) ?? null;
      }

      case "eth_getLogs": {
        const filter = (params[0] ?? {}) as {
          address?: Address | Address[];
          topics?: Array<Hex | Hex[] | null>;
          fromBlock?: Hex | string;
          toBlock?: Hex | string;
        };
        const fromBlock = parseBlockTag(filter.fromBlock ?? "earliest", blockNumber);
        const toBlock = parseBlockTag(filter.toBlock ?? "latest", blockNumber);

        const addrFilter =
          filter.address === undefined
            ? null
            : (Array.isArray(filter.address)
                ? filter.address
                : [filter.address]
              ).map((a) => a.toLowerCase());

        return allLogs.filter((log) => {
          const logBlock = BigInt(log.blockNumber);
          if (logBlock < fromBlock || logBlock > toBlock) {
            return false;
          }
          if (addrFilter && !addrFilter.includes(log.address.toLowerCase())) {
            return false;
          }
          if (filter.topics) {
            for (let i = 0; i < filter.topics.length; i += 1) {
              const expected = filter.topics[i];
              if (expected === null || expected === undefined) {
                continue;
              }
              const actual = log.topics[i]?.toLowerCase();
              if (!actual) return false;
              if (Array.isArray(expected)) {
                if (!expected.some((t) => t.toLowerCase() === actual)) {
                  return false;
                }
              } else if (expected.toLowerCase() !== actual) {
                return false;
              }
            }
          }
          return true;
        });
      }

      default:
        throw new Error(`Unsupported local EVM RPC method: ${method}`);
    }
  };

  const chain = defineChain({
    id: chainId,
    name: "RealmPacketAI Local EVM",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: {
      default: { http: ["http://127.0.0.1:0"] },
    },
  });

  const transport = custom({ request });

  const publicClient = createPublicClient({
    chain,
    transport,
    pollingInterval: 10,
  });

  const createWallet = (account: PrivateKeyAccount): WalletClient =>
    createWalletClient({
      account,
      chain,
      transport,
    });

  return {
    chain,
    vm,
    publicClient,
    createWallet,
    fundEth,
    advanceTime(seconds: number) {
      timestamp += BigInt(seconds);
    },
    getTimestamp() {
      return timestamp;
    },
    request,
  };
}

export const TEST_ACCOUNTS = {
  client: privateKeyToAccount(
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  ),
  provider: privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  ),
  evaluator: privateKeyToAccount(
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  ),
  bystander: privateKeyToAccount(
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  ),
};
