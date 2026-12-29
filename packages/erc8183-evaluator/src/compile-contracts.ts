import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Abi, Hex } from "viem";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Works from src/, dist/, and dist-test/src/.
const PACKAGE_ROOT = path.resolve(
  __dirname,
  __dirname.includes(`${path.sep}dist-test${path.sep}`) ? "../.." : "..",
);
const CONTRACTS_DIR = path.join(PACKAGE_ROOT, "contracts");

export interface CompiledContract {
  abi: Abi;
  bytecode: Hex;
}

export interface CompiledContracts {
  MockUSDC: CompiledContract;
  ERC8183Escrow: CompiledContract;
}

interface SolcError {
  severity: string;
  formattedMessage: string;
}

interface SolcOutput {
  errors?: SolcError[];
  contracts?: Record<
    string,
    Record<
      string,
      {
        abi: Abi;
        evm: {
          bytecode: {
            object: string;
          };
        };
      }
    >
  >;
}

interface SolcModule {
  compile(input: string): string;
}

let cachedContracts: CompiledContracts | undefined;

/**
 * Compiles `MockUSDC.sol` and `ERC8183Escrow.sol` with `solc` (cached in
 * memory after the first call so repeated local demo runs are fast).
 */
export function compileContracts(): CompiledContracts {
  if (cachedContracts) {
    return cachedContracts;
  }

  const solc = require("solc") as SolcModule;

  const mockUsdcSource = readFileSync(
    path.join(CONTRACTS_DIR, "MockUSDC.sol"),
    "utf8",
  );
  const escrowSource = readFileSync(
    path.join(CONTRACTS_DIR, "ERC8183Escrow.sol"),
    "utf8",
  );

  const input = {
    language: "Solidity",
    sources: {
      "MockUSDC.sol": { content: mockUsdcSource },
      "ERC8183Escrow.sol": { content: escrowSource },
    },
    settings: {
      evmVersion: "shanghai",
      optimizer: {
        enabled: true,
        runs: 200,
      },
      outputSelection: {
        "*": {
          "*": ["abi", "evm.bytecode.object"],
        },
      },
    },
  };

  const rawOutput = solc.compile(JSON.stringify(input));
  const output = JSON.parse(rawOutput) as SolcOutput;

  const errors = (output.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `Solidity compilation failed:\n${errors.map((e) => e.formattedMessage).join("\n")}`,
    );
  }

  const mockUsdc = output.contracts?.["MockUSDC.sol"]?.["MockUSDC"];
  const escrow = output.contracts?.["ERC8183Escrow.sol"]?.["ERC8183Escrow"];

  if (!mockUsdc || !escrow) {
    throw new Error("Compiled contract artifacts missing MockUSDC or ERC8183Escrow");
  }

  cachedContracts = {
    MockUSDC: {
      abi: mockUsdc.abi,
      bytecode: `0x${mockUsdc.evm.bytecode.object}` as Hex,
    },
    ERC8183Escrow: {
      abi: escrow.abi,
      bytecode: `0x${escrow.evm.bytecode.object}` as Hex,
    },
  };

  return cachedContracts;
}
