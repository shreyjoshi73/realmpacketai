import { createPublicClient, createWalletClient, formatEther, http } from "viem";
import { baseSepolia } from "viem/chains";
import { compileContracts } from "../src/compile-contracts.js";
import { deriveEvaluatorAddressFromEnv } from "../src/env.js";
import {
  BASESCAN_SEPOLIA_URL,
  BASE_SEPOLIA_CHAIN_ID,
  DEPLOYMENT_FILE_PATH,
  getBaseSepoliaRpcUrl,
  loadPrivateKeyAccount,
  saveBaseSepoliaDeployment,
} from "./base-sepolia-utils.js";

async function main(): Promise<void> {
  const rpcUrl = getBaseSepoliaRpcUrl();
  const deployer = loadPrivateKeyAccount("BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY");
  const evaluatorAddress = deriveEvaluatorAddressFromEnv();

  const publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(rpcUrl),
  });

  const walletClient = createWalletClient({
    account: deployer,
    chain: baseSepolia,
    transport: http(rpcUrl),
  });

  console.log(`Network:   Base Sepolia (chainId ${BASE_SEPOLIA_CHAIN_ID})`);
  console.log(`RPC URL:   ${rpcUrl}`);
  console.log(`Deployer:  ${deployer.address}`);
  if (evaluatorAddress) {
    console.log(`Evaluator: ${evaluatorAddress}`);
  }

  const balance = await publicClient.getBalance({ address: deployer.address });
  console.log(`Balance:   ${formatEther(balance)} ETH`);

  if (balance === 0n) {
    console.error(
      [
        "",
        `Error: Deployer wallet ${deployer.address} has 0 Base Sepolia ETH.`,
        "Fund it with Base Sepolia ETH from a faucet before deploying:",
        "  https://www.alchemy.com/faucets/base-sepolia",
        "  https://portal.cdp.coinbase.com/products/faucet",
      ].join("\n"),
    );
    process.exitCode = 1;
    return;
  }

  console.log("\nCompiling MockUSDC.sol and ERC8183Escrow.sol with solc...");
  const compiled = compileContracts();

  console.log("Deploying MockUSDC...");
  const mockUsdcTxHash = await walletClient.deployContract({
    abi: compiled.MockUSDC.abi,
    bytecode: compiled.MockUSDC.bytecode,
    account: deployer,
    chain: baseSepolia,
  });
  console.log(`  tx: ${BASESCAN_SEPOLIA_URL}/tx/${mockUsdcTxHash}`);
  const mockUsdcReceipt = await publicClient.waitForTransactionReceipt({
    hash: mockUsdcTxHash,
  });
  if (mockUsdcReceipt.status !== "success" || !mockUsdcReceipt.contractAddress) {
    throw new Error(`MockUSDC deployment failed (tx: ${mockUsdcTxHash})`);
  }
  const mockUsdcAddress = mockUsdcReceipt.contractAddress;

  console.log("Deploying ERC8183Escrow...");
  const escrowTxHash = await walletClient.deployContract({
    abi: compiled.ERC8183Escrow.abi,
    bytecode: compiled.ERC8183Escrow.bytecode,
    args: [mockUsdcAddress],
    account: deployer,
    chain: baseSepolia,
  });
  console.log(`  tx: ${BASESCAN_SEPOLIA_URL}/tx/${escrowTxHash}`);
  const escrowReceipt = await publicClient.waitForTransactionReceipt({
    hash: escrowTxHash,
  });
  if (escrowReceipt.status !== "success" || !escrowReceipt.contractAddress) {
    throw new Error(`ERC8183Escrow deployment failed (tx: ${escrowTxHash})`);
  }
  const escrowAddress = escrowReceipt.contractAddress;

  const deployment = {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    deployedAt: new Date().toISOString(),
    deployerAddress: deployer.address,
    evaluatorAddress,
    mockUsdcAddress,
    escrowAddress,
    mockUsdcTxHash,
    escrowTxHash,
  };

  saveBaseSepoliaDeployment(deployment);

  console.log("\nDeployment complete!");
  console.log(`  MockUSDC:      ${mockUsdcAddress}`);
  console.log(`                 ${BASESCAN_SEPOLIA_URL}/address/${mockUsdcAddress}`);
  console.log(`  ERC8183Escrow: ${escrowAddress}`);
  console.log(`                 ${BASESCAN_SEPOLIA_URL}/address/${escrowAddress}`);
  console.log(`  Saved to:      ${DEPLOYMENT_FILE_PATH}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
