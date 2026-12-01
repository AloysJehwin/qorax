import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants, deflateRawSync, inflateRawSync } from "node:zlib";
import {
  ML_KEM_1024_PUBLIC_KEY_LENGTH,
  X25519_KEY_LENGTH,
  isQoreSealError,
  open as qoresealOpen,
  seal as qoresealSeal,
  sealKeysFromSeed,
  validateMlkemPublicKey,
  validateX25519PublicKey,
  type SealKeyPair,
} from "@qorechain/qoreseal";
import { pqcSign, pqcVerify } from "@qorechain/sdk";
import {
  BaseError,
  ContractFunctionRevertedError,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  decodeFunctionData,
  encodePacked,
  hexToBytes,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonicalMnemonic, type MessageSigner, type UnifiedAccount } from "./accounts.ts";
import { evmChain, txUrl, type QoreNetwork } from "./network.ts";
import { taskEscrowAbi } from "./receipt.ts";

/**
 * Sealed, anchored deliverables: what the agent hands the owner is not a download but a
 * token. Each file is
 *
 *  1. compressed and sealed with QoreSeal (hybrid ML-KEM-1024 + X25519, AES-256-GCM) to
 *     the owner's key, so only the owner can open it;
 *  2. content-addressed: contentHash = sha256(file), sealedHash = sha256(sealed bytes),
 *     uri = qorax://<sealedHash>;
 *  3. signed by the agent's ML-DSA-87 key over a domain-separated message bound to the
 *     chain, the registry, the task and both hashes;
 *  4. anchored in DeliverableRegistry, which checks that signature on chain with pqcVerify
 *     against the agent's registered key and mints an ERC-721 to the task's owner.
 *
 * Anyone can verify a token from the chain alone; anyone holding the owner's phrase can
 * open it. See docs/deliverables.md for the exact construction.
 */

// ---------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------

/** SHAKE256 domain of the owner's seal key seed: "qorax:mlkem:v1|" + qor1 address + "|" + mnemonic. */
export const OWNER_KEM_SEED_DOMAIN = "qorax:mlkem:v1|";
/** What an owner publishes: the ML-KEM-1024 encapsulation key followed by the X25519 public key. */
export const OWNER_KEM_PUBLIC_KEY_LENGTH = ML_KEM_1024_PUBLIC_KEY_LENGTH + X25519_KEY_LENGTH; // 1600

/** The owner's deterministic seal keys. `publicKey` (1,600 bytes) is what goes on chain. */
export interface OwnerKemKeys extends SealKeyPair {
  /** ML-KEM-1024 encapsulation key (1,568 bytes) || X25519 public key (32 bytes). */
  publicKey: Uint8Array;
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/**
 * The owner's ML-KEM-1024 (+ X25519) key pair, derived from the recovery phrase like the
 * chain derives the ML-DSA-87 key: seed = SHAKE256("qorax:mlkem:v1|" + qor1 address + "|"
 * + mnemonic, 32 bytes), then QoreSeal's sealKeysFromSeed (FIPS 203 ML-KEM.KeyGen from
 * the seed, X25519 from the same seed). No separate backup: the phrase is the key.
 */
export function deriveOwnerKemKeypair(account: Pick<UnifiedAccount, "cosmos">, mnemonic: string): OwnerKemKeys {
  const seed = new Uint8Array(
    createHash("shake256", { outputLength: 32 }).update(utf8(`${OWNER_KEM_SEED_DOMAIN}${account.cosmos}|${canonicalMnemonic(mnemonic)}`)).digest(),
  );
  const keys = sealKeysFromSeed(seed);
  const publicKey = new Uint8Array(OWNER_KEM_PUBLIC_KEY_LENGTH);
  publicKey.set(keys.mlkemPublicKey, 0);
  publicKey.set(keys.x25519PublicKey, ML_KEM_1024_PUBLIC_KEY_LENGTH);
  return { ...keys, publicKey };
}

export class DeliverableError extends Error {
  constructor(
    readonly code: "BAD_KEY" | "MALFORMED" | "DECRYPTION_FAILED" | "SEALED_HASH_MISMATCH" | "CONTENT_HASH_MISMATCH" | "TOO_LARGE",
    message: string,
  ) {
    super(message);
    this.name = "DeliverableError";
  }
}

const toBytes = (v: Uint8Array | string): Uint8Array => (typeof v === "string" ? hexToBytes((v.startsWith("0x") ? v : `0x${v}`) as Hex) : v);

/**
 * A published owner key: 1,600 bytes (hybrid: ML-KEM-1024 || X25519) or 1,568 bytes
 * (ML-KEM-1024 only, e.g. a key taken from the chain's own KEM registry).
 */
export function parseOwnerKemPublicKey(key: Uint8Array | Hex | string): { mlkemPublicKey: Uint8Array; x25519PublicKey?: Uint8Array } {
  let bytes: Uint8Array;
  try {
    bytes = toBytes(key);
  } catch {
    throw new DeliverableError("BAD_KEY", "the owner's seal key is not valid hex");
  }
  if (bytes.length !== OWNER_KEM_PUBLIC_KEY_LENGTH && bytes.length !== ML_KEM_1024_PUBLIC_KEY_LENGTH) {
    throw new DeliverableError("BAD_KEY", `the owner's seal key must be ${OWNER_KEM_PUBLIC_KEY_LENGTH} or ${ML_KEM_1024_PUBLIC_KEY_LENGTH} bytes, got ${bytes.length}`);
  }
  const mlkemPublicKey = bytes.slice(0, ML_KEM_1024_PUBLIC_KEY_LENGTH);
  try {
    validateMlkemPublicKey(mlkemPublicKey);
    if (bytes.length === ML_KEM_1024_PUBLIC_KEY_LENGTH) return { mlkemPublicKey };
    const x25519PublicKey = bytes.slice(ML_KEM_1024_PUBLIC_KEY_LENGTH);
    validateX25519PublicKey(x25519PublicKey);
    return { mlkemPublicKey, x25519PublicKey };
  } catch (e) {
    throw new DeliverableError("BAD_KEY", `the owner's seal key is invalid: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ---------------------------------------------------------------------------------------
// Sealing
// ---------------------------------------------------------------------------------------

/** QoreSeal purpose (HKDF info "qorechain-kem-v1|<chainId>|qorax-deliverable"). */
export const DELIVERABLE_PURPOSE = "qorax-deliverable";
/** Authenticated (not encrypted) data of every deliverable envelope. */
export const DELIVERABLE_AAD = "qorax:deliverable:v1";
/** Largest file accepted, before compression. */
export const MAX_DELIVERABLE_BYTES = 32 * 1024 * 1024;

const FRAME_MAGIC = utf8("QXD1");
const CODECS = { none: 0, brotli: 1, deflate: 2 } as const;
export type DeliverableCodec = keyof typeof CODECS;

export interface DeliverableMeta {
  /** File name the owner's tool writes; never trusted as a path. */
  name?: string;
  mime?: string;
}

export interface SealDeliverableOptions extends DeliverableMeta {
  /** Cosmos chain id bound into the key derivation (default qorechain-diana). */
  chainId?: string;
  /** Default brotli: a pptxgenjs deck is stored uncompressed and shrinks ~16x. */
  codec?: DeliverableCodec;
}

export interface SealedDeliverable {
  /** The QoreSeal envelope: what is stored or posted. */
  sealed: Uint8Array;
  /** sha256 of the plaintext file, 0x hex. */
  contentHash: Hex;
  /** sha256 of `sealed`, 0x hex: the content address. */
  sealedHash: Hex;
  mode: "hybrid" | "mlkem";
}

export const deliverableSha256 = (b: Uint8Array): Hex => `0x${createHash("sha256").update(b).digest("hex")}`;

function compress(codec: DeliverableCodec, b: Uint8Array): Uint8Array {
  if (codec === "brotli") {
    return brotliCompressSync(b, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: b.length },
    });
  }
  if (codec === "deflate") return deflateRawSync(b, { level: 9 });
  return b;
}

function decompress(code: number, b: Uint8Array, size: number): Uint8Array {
  const opts = { maxOutputLength: Math.max(size, 1) };
  try {
    if (code === CODECS.brotli) return brotliDecompressSync(b, opts);
    if (code === CODECS.deflate) return inflateRawSync(b, opts);
    if (code === CODECS.none) return b;
  } catch {
    throw new DeliverableError("MALFORMED", "the deliverable's body does not decompress");
  }
  throw new DeliverableError("MALFORMED", `unknown compression codec ${code}`);
}

/** Inner frame (encrypted): "QXD1" | codec u8 | metaLen u16be | meta JSON | compressed body. */
function encodeFrame(plaintext: Uint8Array, meta: DeliverableMeta, codec: DeliverableCodec): Uint8Array {
  const m = utf8(JSON.stringify({ ...(meta.name ? { name: meta.name } : {}), ...(meta.mime ? { mime: meta.mime } : {}), size: plaintext.length }));
  if (m.length > 2048) throw new DeliverableError("MALFORMED", "file name or type too long");
  const body = compress(codec, plaintext);
  const out = new Uint8Array(4 + 1 + 2 + m.length + body.length);
  out.set(FRAME_MAGIC, 0);
  out[4] = CODECS[codec];
  out[5] = m.length >> 8;
  out[6] = m.length & 0xff;
  out.set(m, 7);
  out.set(body, 7 + m.length);
  return out;
}

function decodeFrame(frame: Uint8Array): { plaintext: Uint8Array; meta: DeliverableMeta } {
  if (frame.length < 7 || FRAME_MAGIC.some((b, i) => frame[i] !== b)) throw new DeliverableError("MALFORMED", "not a Qorax deliverable");
  const metaLen = (frame[5]! << 8) | frame[6]!;
  if (7 + metaLen > frame.length) throw new DeliverableError("MALFORMED", "truncated deliverable header");
  let meta: DeliverableMeta & { size?: unknown };
  try {
    meta = JSON.parse(new TextDecoder().decode(frame.subarray(7, 7 + metaLen))) as DeliverableMeta & { size?: unknown };
  } catch {
    throw new DeliverableError("MALFORMED", "unreadable deliverable header");
  }
  const size = Number(meta.size);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_DELIVERABLE_BYTES) throw new DeliverableError("MALFORMED", "bad size in deliverable header");
  const plaintext = new Uint8Array(decompress(frame[4]!, frame.subarray(7 + metaLen), size));
  if (plaintext.length !== size) throw new DeliverableError("MALFORMED", "deliverable size does not match its header");
  return {
    plaintext,
    meta: { ...(typeof meta.name === "string" ? { name: meta.name } : {}), ...(typeof meta.mime === "string" ? { mime: meta.mime } : {}) },
  };
}

/**
 * Seal a file to the owner. Hybrid ML-KEM-1024 + X25519 when the key carries an X25519
 * half (1,600 bytes), ML-KEM-1024 alone for a bare 1,568-byte key.
 */
export function sealDeliverable(plaintext: Uint8Array, ownerKemPublicKey: Uint8Array | Hex | string, opts: SealDeliverableOptions = {}): SealedDeliverable {
  if (plaintext.length > MAX_DELIVERABLE_BYTES) throw new DeliverableError("TOO_LARGE", `deliverables are limited to ${MAX_DELIVERABLE_BYTES} bytes`);
  const recipient = parseOwnerKemPublicKey(ownerKemPublicKey);
  const mode = recipient.x25519PublicKey ? "hybrid" : "mlkem";
  const sealed = qoresealSeal({
    chainId: opts.chainId ?? "qorechain-diana",
    purpose: DELIVERABLE_PURPOSE,
    recipients: [recipient],
    plaintext: encodeFrame(plaintext, opts, opts.codec ?? "brotli"),
    aad: utf8(DELIVERABLE_AAD),
    mode,
  });
  return { sealed, contentHash: deliverableSha256(plaintext), sealedHash: deliverableSha256(sealed), mode };
}

export interface OpenDeliverableExpectation {
  contentHash?: Hex;
  sealedHash?: Hex;
  chainId?: string;
}

export interface OpenedDeliverable extends DeliverableMeta {
  plaintext: Uint8Array;
  contentHash: Hex;
  sealedHash: Hex;
}

const sameHash = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Open a sealed deliverable with the owner's keys, checking it against the anchored hashes. */
export function openDeliverableFile(ownerKeys: SealKeyPair, sealed: Uint8Array, expect: OpenDeliverableExpectation = {}): OpenedDeliverable {
  const sealedHash = deliverableSha256(sealed);
  if (expect.sealedHash && !sameHash(expect.sealedHash, sealedHash)) {
    throw new DeliverableError("SEALED_HASH_MISMATCH", "these bytes are not the anchored deliverable (sealed hash differs)");
  }
  let frame: Uint8Array;
  try {
    frame = qoresealOpen({ chainId: expect.chainId ?? "qorechain-diana", purpose: DELIVERABLE_PURPOSE, envelope: sealed, keys: ownerKeys, aad: utf8(DELIVERABLE_AAD) });
  } catch (e) {
    const why = isQoreSealError(e) ? e.code : e instanceof Error ? e.message : String(e);
    throw new DeliverableError("DECRYPTION_FAILED", `cannot open this deliverable with these keys (${why})`);
  }
  const { plaintext, meta } = decodeFrame(frame);
  const contentHash = deliverableSha256(plaintext);
  if (expect.contentHash && !sameHash(expect.contentHash, contentHash)) {
    throw new DeliverableError("CONTENT_HASH_MISMATCH", "the opened file does not match the anchored content hash");
  }
  return { plaintext, contentHash, sealedHash, ...meta };
}

/** Open a sealed deliverable and return the file's bytes (see openDeliverableFile). */
export function openDeliverable(ownerKeys: SealKeyPair, sealed: Uint8Array, expect: OpenDeliverableExpectation = {}): Uint8Array {
  return openDeliverableFile(ownerKeys, sealed, expect).plaintext;
}

// ---------------------------------------------------------------------------------------
// Content address and the anchored message
// ---------------------------------------------------------------------------------------

export const DELIVERABLE_URI_SCHEME = "qorax://";
const HASH = /^0x[0-9a-fA-F]{64}$/;

/** qorax://<sealedHash>, lowercase. */
export function deliverableUri(sealedHash: Hex | string): string {
  if (!HASH.test(sealedHash)) throw new DeliverableError("MALFORMED", "sealedHash must be 0x followed by 64 hex characters");
  return `${DELIVERABLE_URI_SCHEME}${sealedHash.toLowerCase()}`;
}

/** The sealed hash a qorax:// uri names, or undefined. */
export function sealedHashFromUri(uri: string): Hex | undefined {
  const h = uri.startsWith(DELIVERABLE_URI_SCHEME) ? uri.slice(DELIVERABLE_URI_SCHEME.length) : "";
  return HASH.test(h) ? (h.toLowerCase() as Hex) : undefined;
}

export const DELIVERABLE_DOMAIN = "qorax:deliverable:v1";

/**
 * Exactly DeliverableRegistry.deliverableMessage:
 * abi.encodePacked("qorax:deliverable:v1", block.chainid, address(this), taskId, contentHash,
 * sealedHash, keccak256(bytes(uri))). Every field after the domain has a fixed width, so the
 * packing is unambiguous.
 */
export function deliverableSignBytes(evmChainId: number | bigint, registry: Address, taskId: Hex, contentHash: Hex, sealedHash: Hex, uri: string): Uint8Array {
  return hexToBytes(
    encodePacked(
      ["string", "uint256", "address", "bytes32", "bytes32", "bytes32", "bytes32"],
      [DELIVERABLE_DOMAIN, BigInt(evmChainId), registry, taskId, contentHash, sealedHash, keccak256(utf8(uri))],
    ),
  );
}

/** The agent signs the anchored message with its ML-DSA-87 key (4,627-byte signature, hex). */
export function signDeliverable(
  agentSigner: MessageSigner,
  net: Pick<QoreNetwork, "evmChainId">,
  registryAddress: Address,
  taskId: Hex,
  contentHash: Hex,
  sealedHash: Hex,
  uri: string,
): Hex {
  return bytesToHex(pqcSign(agentSigner.pqc.secretKey, deliverableSignBytes(net.evmChainId, registryAddress, taskId, contentHash, sealedHash, uri)));
}

// ---------------------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------------------

/**
 * DeliverableRegistry (contracts/contracts/DeliverableRegistry.sol, an OpenZeppelin ERC-721):
 * the subset the agent, the owner and verifiers use. readDeliverable falls back to the
 * anchor transaction's own arguments if `deliverables` ever stops decoding.
 */
export const deliverableRegistryClientAbi = parseAbi([
  "struct Deliverable { bytes32 taskId; bytes32 contentHash; bytes32 sealedHash; address agent; address owner; uint64 anchoredAt; uint64 acceptedAt; bool accepted; string uri; }",
  "function anchor(bytes32 taskId, bytes32 contentHash, bytes32 sealedHash, string uri, bytes agentSignature) returns (uint256 tokenId)",
  "function accept(uint256 tokenId)",
  "function deliverableMessage(bytes32 taskId, bytes32 contentHash, bytes32 sealedHash, string uri) view returns (bytes)",
  "function deliverables(uint256 tokenId) view returns (Deliverable)",
  "function tokenOf(bytes32 taskId, bytes32 contentHash) view returns (uint256)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function escrow() view returns (address)",
  "event DeliverableAnchored(bytes32 indexed taskId, uint256 indexed tokenId, bytes32 contentHash, bytes32 sealedHash, string uri)",
  "event DeliverableAccepted(bytes32 indexed taskId, uint256 indexed tokenId, address indexed owner)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
  "error ZeroHash()",
  "error UriTooLong()",
  "error UnknownTask()",
  "error NotTaskAgent()",
  "error DeliverableAlreadyAnchored(uint256 tokenId)",
  "error UnknownDeliverable()",
  "error NotTaskOwner()",
  "error AlreadyAccepted()",
  "error SignerKeyNotRegistered(address signer)",
  "error SignerKeyNotProven(address signer)",
  "error BadPqcSignature(address signer)",
  "error ERC721NonexistentToken(uint256 tokenId)",
]);

/**
 * The seal-key part of AgentRegistry (contracts/contracts/AgentRegistry.sol): an identity
 * per EVM address, whose `mlkemPublicKey` is the key deliverables are sealed to.
 */
export const agentRegistryKemAbi = parseAbi([
  "struct IdentityInput { string qorAddress; address evmAddress; bytes mlkemPublicKey; string endpoint; bytes32 metadataHash; }",
  "struct Identity { uint256 agentId; address owner; string qorAddress; address evmAddress; bytes32 mldsaKeyRef; bytes mlkemPublicKey; string endpoint; bytes32 metadataHash; uint64 registeredAt; uint64 updatedAt; bool revoked; }",
  "function register(IdentityInput input, bytes consentSignature) returns (uint256 agentId)",
  "function setMlkemPublicKey(uint256 agentId, bytes mlkemPublicKey)",
  "function agentIdOf(address evmAddress) view returns (uint256)",
  "function getIdentity(uint256 agentId) view returns (Identity)",
  "error AlreadyRegistered(address evmAddress)",
  "error QorAddressTaken()",
  "error UnknownAgent()",
  "error IdentityIsRevoked()",
  "error NotAuthorized()",
  "error FieldTooLong()",
  "error EmptyField()",
  "error SignerKeyNotRegistered(address signer)",
  "error SignerKeyNotProven(address signer)",
]);

/** QoreChain's key-status precompile (0x...0a02), the same source the contracts use. */
export const DELIVERABLE_PQC_KEY_STATUS_ADDRESS: Address = "0x0000000000000000000000000000000000000a02";
export const deliverablePqcKeyStatusAbi = parseAbi([
  "function pqcKeyStatus(address account) view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)",
]);

/** Optional clients and signing hooks; tests inject a local chain and the mock precompile's scheme. */
export interface DeliverableDeps {
  publicClient?: PublicClient;
  walletClient?: WalletClient;
  /** Signs the anchored message (default: the agent's ML-DSA-87 key). */
  sign?: (message: Uint8Array) => Hex;
  /** Checks a signature (default: ML-DSA-87 via @qorechain/sdk). */
  verifySignature?: (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => boolean;
  /** Where to start looking for the mint log when the record has no block number. */
  fromBlock?: bigint;
}

export const deliverablePublicClient = (net: QoreNetwork, deps?: DeliverableDeps): PublicClient =>
  deps?.publicClient ?? (createPublicClient({ chain: evmChain(net), transport: http() }) as PublicClient);

export function deliverableWalletClient(net: QoreNetwork, acc: Pick<UnifiedAccount, "privateKey">, deps?: DeliverableDeps): WalletClient {
  return deps?.walletClient ?? createWalletClient({ account: privateKeyToAccount(acc.privateKey as Hex), chain: evmChain(net), transport: http() });
}

/** The custom error name of a revert, else viem's short message. */
export function deliverableRevertReason(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? r.shortMessage;
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * Simulate (a refusal shows its reason and costs nothing), estimate, send with x1.3 (the
 * chain bills at least half the limit), wait. Returns the receipt.
 */
export async function sendDeliverableTx(
  pub: PublicClient,
  wallet: WalletClient,
  call: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] },
) {
  const account = wallet.account;
  if (!account) throw new Error("the wallet client has no account");
  const c = { ...call, account, chain: wallet.chain } as Parameters<PublicClient["simulateContract"]>[0];
  await pub.simulateContract(c);
  const gas = ((await pub.estimateContractGas(c as Parameters<PublicClient["estimateContractGas"]>[0])) * 13n) / 10n;
  const hash = await wallet.writeContract({ ...(c as Parameters<WalletClient["writeContract"]>[0]), gas });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`transaction reverted: ${hash}`);
  return receipt;
}

export interface AnchorDeliverableArgs {
  taskId: Hex;
  contentHash: Hex;
  sealedHash: Hex;
  /** Default qorax://<sealedHash>. */
  uri?: string;
  /** Default: signed here with the agent's ML-DSA-87 key. */
  signature?: Hex;
}

export interface AnchorDeliverableResult {
  tokenId: bigint;
  txHash: Hex;
  gasUsed: bigint;
  blockNumber: bigint;
  uri: string;
}

/**
 * Anchor a sealed deliverable from the agent's own account (inside its scoped window, which
 * must admit the registry). Checks first that the contract asks for exactly the bytes we
 * sign, so a layout mismatch fails loudly instead of as BadAgentSignature.
 */
export async function anchorDeliverable(
  net: QoreNetwork,
  agentAccount: Pick<UnifiedAccount, "privateKey" | "cosmos" | "pqc">,
  registryAddress: Address,
  a: AnchorDeliverableArgs,
  deps?: DeliverableDeps,
): Promise<AnchorDeliverableResult> {
  const pub = deliverablePublicClient(net, deps);
  const wallet = deliverableWalletClient(net, agentAccount, deps);
  const uri = a.uri ?? deliverableUri(a.sealedHash);
  const chainId = BigInt(await pub.getChainId());
  const local = deliverableSignBytes(chainId, registryAddress, a.taskId, a.contentHash, a.sealedHash, uri);
  const onChain = await pub.readContract({
    address: registryAddress,
    abi: deliverableRegistryClientAbi,
    functionName: "deliverableMessage",
    args: [a.taskId, a.contentHash, a.sealedHash, uri],
  });
  if (onChain.toLowerCase() !== bytesToHex(local)) {
    throw new Error("DeliverableRegistry.deliverableMessage differs from the bytes Qorax signs: align deliverableSignBytes() in packages/core/src/deliver.ts");
  }
  const signature = a.signature ?? (deps?.sign ? deps.sign(local) : bytesToHex(pqcSign(agentAccount.pqc.secretKey, local)));
  const receipt = await sendDeliverableTx(pub, wallet, {
    address: registryAddress,
    abi: deliverableRegistryClientAbi,
    functionName: "anchor",
    args: [a.taskId, a.contentHash, a.sealedHash, uri, signature],
  });
  const tokenId = mintedTokenId(registryAddress, receipt.logs);
  if (tokenId === undefined) throw new Error(`anchored, but no mint log found in ${receipt.transactionHash}`);
  return { tokenId, txHash: receipt.transactionHash, gasUsed: receipt.gasUsed, blockNumber: receipt.blockNumber, uri };
}

/** The token minted in a transaction: the ERC-721 Transfer from 0x0, else DeliverableAnchored. */
function mintedTokenId(registry: Address, logs: readonly { address: Address; data: Hex; topics: readonly Hex[] }[]): bigint | undefined {
  let anchored: bigint | undefined;
  for (const log of logs) {
    if (!isAddressEqual(log.address, registry)) continue;
    try {
      const ev = decodeEventLog({ abi: deliverableRegistryClientAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (ev.eventName === "Transfer" && BigInt(ev.args.from) === 0n) return ev.args.tokenId;
      if (ev.eventName === "DeliverableAnchored") anchored = ev.args.tokenId;
    } catch {
      // another event
    }
  }
  return anchored;
}

/** The owner accepts a delivered token (from the owner's account, inside a window that admits the registry). */
export async function acceptDeliverable(
  net: QoreNetwork,
  ownerAccount: Pick<UnifiedAccount, "privateKey">,
  registryAddress: Address,
  tokenId: bigint,
  deps?: DeliverableDeps,
): Promise<{ txHash: Hex; gasUsed: bigint }> {
  const r = await sendDeliverableTx(deliverablePublicClient(net, deps), deliverableWalletClient(net, ownerAccount, deps), {
    address: registryAddress,
    abi: deliverableRegistryClientAbi,
    functionName: "accept",
    args: [tokenId],
  });
  return { txHash: r.transactionHash, gasUsed: r.gasUsed };
}

// ---------------------------------------------------------------------------------------
// Owner seal keys in AgentRegistry
// ---------------------------------------------------------------------------------------

/** The seal key an owner published in AgentRegistry (live identity of that EVM address), or undefined. */
export async function readOwnerKemKey(net: QoreNetwork, agentRegistry: Address, owner: Address, deps?: DeliverableDeps): Promise<Uint8Array | undefined> {
  const pub = deliverablePublicClient(net, deps);
  const id = await pub.readContract({ address: agentRegistry, abi: agentRegistryKemAbi, functionName: "agentIdOf", args: [owner] });
  if (id === 0n) return undefined;
  const identity = await pub.readContract({ address: agentRegistry, abi: agentRegistryKemAbi, functionName: "getIdentity", args: [id] });
  if (identity.revoked || identity.mlkemPublicKey === "0x" || !isAddressEqual(identity.evmAddress, owner)) return undefined;
  return hexToBytes(identity.mlkemPublicKey);
}

/**
 * Publish (or replace) the owner's seal key in AgentRegistry, from the owner's own account:
 * a new identity for the address (no consent signature needed when registering yourself),
 * else setMlkemPublicKey on the existing one.
 */
export async function publishOwnerKemKey(
  net: QoreNetwork,
  ownerAccount: Pick<UnifiedAccount, "privateKey" | "evm" | "cosmos">,
  agentRegistry: Address,
  publicKey: Uint8Array,
  deps?: DeliverableDeps,
): Promise<{ txHash: Hex; gasUsed: bigint; updated: boolean; agentId?: bigint }> {
  parseOwnerKemPublicKey(publicKey);
  const pub = deliverablePublicClient(net, deps);
  const evm = ownerAccount.evm as Address;
  const id = await pub.readContract({ address: agentRegistry, abi: agentRegistryKemAbi, functionName: "agentIdOf", args: [evm] });
  const key = bytesToHex(publicKey);
  const r = await sendDeliverableTx(
    pub,
    deliverableWalletClient(net, ownerAccount, deps),
    id !== 0n
      ? { address: agentRegistry, abi: agentRegistryKemAbi, functionName: "setMlkemPublicKey", args: [id, key] }
      : {
          address: agentRegistry,
          abi: agentRegistryKemAbi,
          functionName: "register",
          args: [{ qorAddress: ownerAccount.cosmos, evmAddress: evm, mlkemPublicKey: key, endpoint: "", metadataHash: `0x${"0".repeat(64)}` }, "0x"],
        },
  );
  return { txHash: r.transactionHash, gasUsed: r.gasUsed, updated: id !== 0n, ...(id !== 0n ? { agentId: id } : {}) };
}

// ---------------------------------------------------------------------------------------
// Verification: from the chain alone
// ---------------------------------------------------------------------------------------

export interface AnchoredDeliverableRecord {
  tokenId: bigint;
  taskId: Hex;
  /** The task's owner, to whom the token was minted. */
  owner: Address;
  /** Who holds the token now (ERC-721 ownerOf). */
  holder?: Address;
  agent?: Address;
  contentHash: Hex;
  sealedHash: Hex;
  uri: string;
  accepted?: boolean;
  /** Unix seconds, from the registry. */
  anchoredAt?: number;
  /** The anchor transaction and its block, once found. */
  anchorTx?: Hex;
  anchoredBlock?: bigint;
}

export type DeliverableCheckState = "ok" | "failed" | "skipped";

export interface DeliverableVerification {
  ok: boolean;
  record: AnchoredDeliverableRecord | null;
  problems: string[];
  checks: { record: DeliverableCheckState; uri: DeliverableCheckState; escrow: DeliverableCheckState; signature: DeliverableCheckState; sealedBytes: DeliverableCheckState };
}

/** The sealed bytes, or a way to fetch them for a record (from DeliverableData or a store). */
export type SealedDeliverableSource = Uint8Array | ((record: AnchoredDeliverableRecord) => Promise<Uint8Array | undefined>);

export interface VerifyDeliverableOptions extends DeliverableDeps {
  /** TaskEscrow to cross-check owner and agent (default: the registry's escrow()). */
  escrow?: Address;
  /** The anchor transaction, when known (skips the log search). */
  anchorTx?: Hex;
}

type AnchorCall = { taskId: Hex; contentHash: Hex; sealedHash: Hex; uri: string; agentSignature: Hex; from: Address; hash: Hex; blockNumber: bigint };

async function anchorTxDetails(pub: PublicClient, registry: Address, hash: Hex): Promise<AnchorCall | undefined> {
  const tx = await pub.getTransaction({ hash });
  if (!tx.to || !isAddressEqual(tx.to, registry)) return undefined;
  const d = decodeFunctionData({ abi: deliverableRegistryClientAbi, data: tx.input });
  if (d.functionName !== "anchor") return undefined;
  const [taskId, contentHash, sealedHash, uri, agentSignature] = d.args;
  return { taskId, contentHash, sealedHash, uri, agentSignature, from: tx.from, hash, blockNumber: tx.blockNumber ?? 0n };
}

/** The block the chain was at around `timestamp` (unix seconds), from the recent block rate. */
async function estimateBlockAt(pub: PublicClient, latest: bigint, timestamp: number): Promise<bigint> {
  const head = await pub.getBlock({ blockNumber: latest });
  const back = latest > 5_000n ? 5_000n : latest;
  if (back === 0n) return latest;
  const past = await pub.getBlock({ blockNumber: latest - back });
  const perBlock = Math.max(Number(head.timestamp - past.timestamp) / Number(back), 0.1);
  const ago = BigInt(Math.max(0, Math.round((Number(head.timestamp) - timestamp) / perBlock)));
  return ago >= latest ? 0n : latest - ago;
}

/**
 * Find the transaction that minted `tokenId` (ERC-721 Transfer from 0x0). The public RPC
 * serves eth_getLogs 10,000 blocks at a time, so: the block given, else a window around the
 * block estimated from the anchoring time, else a scan back to `fromBlock` (default 50,000 blocks).
 */
async function findMintTx(
  pub: PublicClient,
  registry: Address,
  tokenId: bigint,
  hint: { block?: bigint; anchoredAt?: number; fromBlock?: bigint } = {},
): Promise<Hex | undefined> {
  const event = deliverableRegistryClientAbi.find((x) => x.type === "event" && x.name === "Transfer") as Extract<
    (typeof deliverableRegistryClientAbi)[number],
    { type: "event"; name: "Transfer" }
  >;
  const args = { from: "0x0000000000000000000000000000000000000000" as Address, tokenId };
  const search = async (fromBlock: bigint, toBlock: bigint) => {
    const logs = await pub.getLogs({ address: registry, event, args, fromBlock, toBlock });
    return logs[0]?.transactionHash ?? undefined;
  };
  if (hint.block !== undefined) {
    const found = await search(hint.block, hint.block);
    if (found) return found;
  }
  const latest = await pub.getBlockNumber();
  if (hint.anchoredAt) {
    const mid = await estimateBlockAt(pub, latest, hint.anchoredAt).catch(() => undefined);
    if (mid !== undefined) {
      const from = mid > 5_000n ? mid - 5_000n : 0n;
      const to = mid + 5_000n < latest ? mid + 5_000n : latest;
      const found = await search(from, to).catch(() => undefined);
      if (found) return found;
    }
  }
  const floor = hint.fromBlock ?? (latest > 50_000n ? latest - 50_000n : 0n);
  for (let to = latest; to >= floor; to -= 10_000n) {
    const from = to - 9_999n > floor ? to - 9_999n : floor;
    const found = await search(from, to);
    if (found) return found;
    if (from === floor) break;
  }
  return undefined;
}

/** The registry's record for a token, or null when the token does not exist. */
export async function readDeliverable(net: QoreNetwork, registryAddress: Address, tokenId: bigint, deps?: DeliverableDeps): Promise<AnchoredDeliverableRecord | null> {
  const pub = deliverablePublicClient(net, deps);
  let holder: Address;
  try {
    holder = await pub.readContract({ address: registryAddress, abi: deliverableRegistryClientAbi, functionName: "ownerOf", args: [tokenId] });
  } catch {
    return null;
  }
  try {
    const d = await pub.readContract({ address: registryAddress, abi: deliverableRegistryClientAbi, functionName: "deliverables", args: [tokenId] });
    return {
      tokenId,
      taskId: d.taskId,
      owner: d.owner,
      holder,
      agent: d.agent,
      contentHash: d.contentHash,
      sealedHash: d.sealedHash,
      uri: d.uri,
      accepted: d.accepted,
      anchoredAt: Number(d.anchoredAt),
    };
  } catch {
    // A different field layout: rebuild the record from the anchor transaction itself.
    const hash = await findMintTx(pub, registryAddress, tokenId, { fromBlock: deps?.fromBlock });
    const call = hash ? await anchorTxDetails(pub, registryAddress, hash) : undefined;
    if (!call) return null;
    return { tokenId, taskId: call.taskId, owner: holder, holder, agent: call.from, contentHash: call.contentHash, sealedHash: call.sealedHash, uri: call.uri, anchorTx: call.hash, anchoredBlock: call.blockNumber };
  }
}

/**
 * Verify a delivered token with nothing but the chain (and, optionally, the sealed bytes):
 *  - the record exists and its uri is qorax://<sealedHash>;
 *  - TaskEscrow agrees on the task's owner and agent;
 *  - the agent's ML-DSA-87 signature, taken from the anchor transaction's calldata, verifies
 *    OFF chain against the key the agent registered on chain (pqcKeyStatus);
 *  - given bytes hash to sealedHash.
 */
export async function verifyDeliverable(
  net: QoreNetwork,
  registryAddress: Address,
  tokenId: bigint,
  fetchSealedDeliverable?: SealedDeliverableSource,
  opts: VerifyDeliverableOptions = {},
): Promise<DeliverableVerification> {
  const pub = deliverablePublicClient(net, opts);
  const problems: string[] = [];
  const checks: DeliverableVerification["checks"] = { record: "failed", uri: "skipped", escrow: "skipped", signature: "skipped", sealedBytes: "skipped" };
  const record = await readDeliverable(net, registryAddress, tokenId, opts);
  if (!record) return { ok: false, record: null, problems: [`token ${tokenId} does not exist in ${registryAddress}`], checks };
  checks.record = "ok";

  checks.uri = sealedHashFromUri(record.uri) === record.sealedHash.toLowerCase() ? "ok" : "failed";
  if (checks.uri === "failed") problems.push(`uri ${record.uri} does not name the sealed hash ${record.sealedHash}`);

  // The anchor transaction carries the agent's signature.
  let call: AnchorCall | undefined;
  try {
    const hash = opts.anchorTx ?? record.anchorTx ?? (await findMintTx(pub, registryAddress, tokenId, { block: record.anchoredBlock, anchoredAt: record.anchoredAt, fromBlock: opts.fromBlock }));
    call = hash ? await anchorTxDetails(pub, registryAddress, hash) : undefined;
  } catch (e) {
    problems.push(`could not read the anchor transaction: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (call) {
    record.anchorTx = call.hash;
    const same =
      call.taskId === record.taskId && sameHash(call.contentHash, record.contentHash) && sameHash(call.sealedHash, record.sealedHash) && call.uri === record.uri;
    if (!same) problems.push("the anchor transaction's arguments differ from the stored record");
    if (record.agent && !isAddressEqual(call.from, record.agent)) problems.push("the anchor transaction was not sent by the recorded agent");
    record.agent ??= call.from;
  }

  // TaskEscrow: the task exists, and its owner and agent are the ones on the token.
  try {
    const escrow =
      opts.escrow ?? (await pub.readContract({ address: registryAddress, abi: deliverableRegistryClientAbi, functionName: "escrow" }).catch(() => undefined));
    if (escrow) {
      const [owner, agent] = await pub.readContract({ address: escrow, abi: taskEscrowAbi, functionName: "tasks", args: [record.taskId] });
      const bad: string[] = [];
      if (BigInt(owner) === 0n) bad.push("the task does not exist in TaskEscrow");
      else {
        if (!isAddressEqual(owner, record.owner)) bad.push("the token's owner is not the task's owner");
        if (record.agent && !isAddressEqual(agent, record.agent)) bad.push("the anchoring agent is not the task's agent");
        record.agent ??= agent;
      }
      checks.escrow = bad.length ? "failed" : "ok";
      problems.push(...bad);
    }
  } catch (e) {
    checks.escrow = "failed";
    problems.push(`could not read TaskEscrow: ${e instanceof Error ? e.message : String(e)}`);
  }

  // The agent's ML-DSA-87 signature, re-verified off chain against its registered key.
  if (!call) {
    checks.signature = "failed";
    problems.push("the anchor transaction was not found, so the agent's signature could not be re-verified");
  } else {
    try {
      const [registered, , pubkey] = await pub.readContract({
        address: DELIVERABLE_PQC_KEY_STATUS_ADDRESS,
        abi: deliverablePqcKeyStatusAbi,
        functionName: "pqcKeyStatus",
        args: [call.from],
      });
      if (!registered || pubkey === "0x") {
        checks.signature = "failed";
        problems.push("the agent has no ML-DSA-87 key registered on chain");
      } else {
        const chainId = await pub.getChainId();
        const message = deliverableSignBytes(chainId, registryAddress, record.taskId, record.contentHash, record.sealedHash, record.uri);
        const verify = opts.verifySignature ?? ((k: Uint8Array, m: Uint8Array, s: Uint8Array) => pqcVerify(k, m, s));
        const ok = verify(hexToBytes(pubkey), message, hexToBytes(call.agentSignature));
        checks.signature = ok ? "ok" : "failed";
        if (!ok) problems.push("the agent's ML-DSA-87 signature does not verify against its registered key");
      }
    } catch (e) {
      checks.signature = "failed";
      problems.push(`could not check the agent's key: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // The sealed bytes, when given or fetchable.
  if (fetchSealedDeliverable) {
    try {
      const bytes = typeof fetchSealedDeliverable === "function" ? await fetchSealedDeliverable(record) : fetchSealedDeliverable;
      if (!bytes) {
        checks.sealedBytes = "failed";
        problems.push("the sealed bytes could not be fetched");
      } else {
        checks.sealedBytes = sameHash(deliverableSha256(bytes), record.sealedHash) ? "ok" : "failed";
        if (checks.sealedBytes === "failed") problems.push("the sealed bytes do not hash to the anchored sealedHash");
      }
    } catch (e) {
      checks.sealedBytes = "failed";
      problems.push(`could not fetch the sealed bytes: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const ok = Object.values(checks).every((c) => c !== "failed") && problems.length === 0;
  return { ok, record, problems, checks };
}

/** A link to the anchor transaction, for events and the console. */
export const deliverableExplorerUrl = (net: QoreNetwork, txHash: string): string => txUrl(net, txHash);
