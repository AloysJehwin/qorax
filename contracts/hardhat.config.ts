import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

// PRIVATE_KEY comes from the root .env (pnpm derive-key fills it) or the environment.
try {
  process.loadEnvFile("../.env");
} catch {
  // No .env: rely on the environment or `npx hardhat keystore set PRIVATE_KEY`.
}

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  solidity: {
    profiles: {
      default: { version: "0.8.28" },
      production: { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 200 } } },
    },
  },
  networks: {
    hardhatMainnet: { type: "edr-simulated", chainType: "l1" },
    qorechainTestnet: {
      type: "http",
      chainType: "l1",
      chainId: 9800,
      url: process.env.QORE_EVM_RPC_URL || "https://evm-testnet.qore.host",
      accounts: [configVariable("PRIVATE_KEY")],
    },
  },
});
