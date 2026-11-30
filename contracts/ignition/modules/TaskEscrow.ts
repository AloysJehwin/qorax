import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

export default buildModule("TaskEscrowModule", (m) => {
  const escrow = m.contract("TaskEscrow");
  return { escrow };
});
