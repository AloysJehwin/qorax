import { pqcSign } from "@qorechain/sdk";
import { bytesToHex, encodePacked, hexToBytes, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";
import type { MessageSigner } from "./accounts.ts";

/** A metered tool call, attested by the gateway and settled by TaskEscrow.charge. */
export interface UsageReceipt {
  taskId: Hex;
  receiptId: Hex;
  provider: Address;
  amountWei: bigint;
  resultHash: Hex;
}

/** Exactly TaskEscrow.receiptMessage: abi.encodePacked("Qorax:receipt:v1", chainid, escrow, ...). */
export function receiptMessage(evmChainId: number, escrow: Address, r: UsageReceipt): Uint8Array {
  return hexToBytes(
    encodePacked(
      ["string", "uint256", "address", "bytes32", "bytes32", "address", "uint256", "bytes32"],
      ["Qorax:receipt:v1", BigInt(evmChainId), escrow, r.taskId, r.receiptId, r.provider, r.amountWei, r.resultHash],
    ),
  );
}

/** The gateway signs a receipt with its ML-DSA-87 key (4,627-byte signature, hex). */
export function signReceipt(signer: MessageSigner, evmChainId: number, escrow: Address, r: UsageReceipt): Hex {
  return bytesToHex(pqcSign(signer.pqc.secretKey, receiptMessage(evmChainId, escrow, r)));
}

/** A task id from a human label, as bytes32. */
export const taskIdFrom = (label: string): Hex => keccak256(toHex(label));

/** Hash of a tool result, committed in the receipt without revealing the result. */
export const resultHashOf = (result: unknown): Hex => keccak256(toHex(JSON.stringify(result)));

/** The subset of the TaskEscrow ABI the agent and gateway use. */
export const taskEscrowAbi = parseAbi([
  "function openTask(bytes32 taskId, address agent, address gateway, uint256 perCallCap, uint64 expiresAt, address[] providers) payable",
  "function charge(bytes32 taskId, bytes32 receiptId, address provider, uint256 amount, bytes32 resultHash, bytes gatewaySignature)",
  "function close(bytes32 taskId)",
  "function receiptMessage(bytes32 taskId, bytes32 receiptId, address provider, uint256 amount, bytes32 resultHash) view returns (bytes)",
  "function tasks(bytes32 taskId) view returns (address owner, address agent, address gateway, uint64 expiresAt, bool closed, uint256 budget, uint256 perCallCap, uint256 spent)",
  "function isApprovedProvider(bytes32 taskId, address provider) view returns (bool)",
  "function receiptSettled(bytes32 receiptId) view returns (bool)",
  "event TaskOpened(bytes32 indexed taskId, address indexed owner, address agent, address gateway, uint256 budget, uint256 perCallCap, uint64 expiresAt)",
  "event Charged(bytes32 indexed taskId, bytes32 indexed receiptId, address indexed provider, uint256 amount, bytes32 resultHash)",
  "event TaskClosed(bytes32 indexed taskId, uint256 refund)",
  "error TaskExists()",
  "error UnknownTask()",
  "error NotOwner()",
  "error NotAgent()",
  "error TaskIsClosed()",
  "error TaskExpired()",
  "error ProviderNotApproved()",
  "error OverPerCallCap(uint256 amount, uint256 cap)",
  "error OverBudget(uint256 amount, uint256 remaining)",
  "error ReceiptAlreadySettled()",
  "error GatewayKeyNotRegistered()",
  "error GatewayKeyNotProven()",
  "error BadReceiptSignature()",
  "error TransferFailed()",
  "error ZeroAddress()",
  "error BadExpiry()",
]);
