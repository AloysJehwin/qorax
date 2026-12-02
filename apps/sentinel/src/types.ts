/**
 * The Sentinel report. Pure types with no runtime imports, so the console (apps/web) can
 * import them too.
 */

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];

export type Area = "receipts" | "registry" | "policy" | "authorizations" | "rollup" | "gateway" | "sentinel" | "guardian" | "l2";

export interface Evidence {
  label: string;
  url?: string;
  value?: string;
}

export interface Finding {
  /** Stable across scans for the same fact, so alerts fire once. */
  id: string;
  severity: Severity;
  area: Area;
  title: string;
  detail: string;
  evidence: Evidence[];
}

/** One invariant or check, and whether it held. */
export interface Check {
  area: Area;
  name: string;
  ok: boolean;
  detail: string;
}

export interface TaskView {
  taskId: string;
  owner: string;
  agent: string;
  gateway: string;
  budgetWei: string;
  perCallWei: string;
  spentWei: string;
  /** What is still in the escrow (0 once closed). */
  remainingWei: string;
  charges: number;
  expiresAt: number;
  closed: boolean;
  refundWei?: string;
  openedTx: string;
  closedTx?: string;
  expired: boolean;
}

export interface ChargeView {
  taskId: string;
  receiptId: string;
  provider: string;
  amountWei: string;
  block: string;
  tx: string;
  /** Off-chain ML-DSA-87 re-verification of the gateway's signature from the charge calldata. */
  signature?: "verified" | "failed" | "unchecked";
}

export interface CapabilityView {
  capabilityId: string;
  version: string;
  status: "active" | "deprecated" | "revoked";
  latest: boolean;
  priceWei: string;
  providerAgentId: string;
  providerId: string;
  manifestHash: string;
  /** sha-256 of the stored manifest bytes equals the stored manifest hash. */
  storedBytesMatch: boolean;
  artifactHash?: string;
  /** artifactHash equals the gateway source in this checkout; absent when not checked. */
  codeMatches?: boolean;
  x402?: { resource: string; payTo: string; maxAmountRequired: string };
  publishedAt: number;
}

export interface IdentityView {
  agentId: string;
  qorAddress: string;
  evmAddress: string;
  owner: string;
  endpoint: string;
  revoked: boolean;
  role?: string;
  /** The account's ML-DSA-87 key on chain still matches the identity's key reference. */
  keyMatches?: boolean;
  registeredAt: number;
}

export interface GrantView {
  grantHash: string;
  taskId: string;
  agent: string;
  issuer: string;
  parent: string;
  depth: number;
  revoked: boolean;
  active: boolean;
  expiresAt: number;
  budgetWei: string;
  perCallWei: string;
  maxCalls: number;
  capabilities: string[];
  recordedTx?: string;
  revokedTx?: string;
}

export interface LinkView {
  owner: string;
  pubkeyHex: string;
  label: string;
  permissions: string[];
  expiresAt: number;
  revoked: boolean;
  perTxUqor?: string;
  dailyUqor?: string;
  active: boolean;
}

export interface WindowView {
  role: string;
  address: string;
  found: boolean;
  live: boolean;
  remainingTxs: string;
  remainingBlocks: string;
  remainingValueUqor: string;
  allowedTargets: string[];
  nativeOnly: boolean;
}

export interface AccountView {
  role: "owner" | "agent" | "gateway" | "provider";
  evm: string;
  qor: string;
  pqcRegistered?: boolean;
  pqcProven?: boolean;
}

export interface AuditEventView {
  id: number;
  at: string;
  kind: string;
  taskId?: string;
  actor?: string;
  message: string;
}

export interface EarningsView {
  provider: string;
  escrow: { count: number; totalWei: string; byPrice: Record<string, number> };
  x402: { count: number; totalWei: string; payments: { tx: string; amountWei: string; from: string; height: string; at: string }[]; source: string };
}

export interface RollupView {
  mode: "simulated" | "testnet" | "unknown";
  rollupId: string | null;
  demo?: { rollupId: string; charges: number; violations: string[]; stepsOk: number; steps: number };
  audits: { rollupId: string; checkedAt: string; verdicts: Record<string, number> }[];
  frauds: { rollupId: string; submitted: string; upheld?: string }[];
  note: string;
}

export interface SentinelReport {
  version: 1;
  generatedAt: string;
  tookMs: number;
  network: { name: string; chainId: string; evmChainId: number; explorer: string };
  contracts: { escrow: string; registries: Record<string, string> | null };
  scanned: {
    fromBlock: string;
    toBlock: string;
    chunks: number;
    /** False when the log scan was cut short (chunk budget) or a read failed. */
    complete: boolean;
    rpcCalls: number;
    rateLimited: number;
  };
  summary: Record<Severity, number> & { checks: number; checksPassed: number };
  findings: Finding[];
  checks: Check[];
  accounts: AccountView[];
  escrow: {
    tasks: TaskView[];
    charges: ChargeView[];
    signatures: { checked: number; verified: number; failed: number; skipped: number };
    localReceipts: { files: number; verified: number; failed: number; settled: number };
  };
  registry: { capabilities: CapabilityView[]; identities: IdentityView[]; events: { name: string; detail: string; block: string; tx: string }[] };
  policy: { grants: GrantView[]; anchors: { receiptId: string; signer: string; settledInEscrow: boolean; tx: string }[] };
  authorizations: { openTasks: number; activeGrants: number; activeLinks: number; liveWindows: number; links: LinkView[]; windows: WindowView[] };
  gateway: { source: string; reachable: boolean; counts: Record<string, number>; events: AuditEventView[] };
  earnings: EarningsView[];
  rollup: RollupView;
  notes: string[];
}
