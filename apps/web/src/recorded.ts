/**
 * A real Qorax run on the QoreChain testnet (qorechain-diana, 2026-11-30), shown when no
 * live gateway is reachable. Every hash below can be opened in the explorer.
 */
export const EXPLORER = "https://explore.qore.network";
export const tx = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const address = (a: string) => `${EXPLORER}/address/${a}`;

export const ESCROW = "0x1ef2ab130d4e50c80c510c2c3a9485f6896569c0";
export const TASK = "0x452b31f3ac088820033c1603bf47a026a0ac172458a910d4d7ac3cba57f57249";

export interface RecordedEvent {
  kind: "grant" | "invoke" | "blocked" | "redacted" | "receipt" | "settled" | "refused" | "info";
  message: string;
  link?: string;
}

export const RECORDED_EVENTS: RecordedEvent[] = [
  { kind: "info", message: "Owner deposited a 3 QOR budget in TaskEscrow: 1 QOR max per call, 2 hour expiry", link: tx("0x8171c1d35b1b144d7917c64793525464c09debe9cfcea24cb18fefafd4788562") },
  { kind: "grant", message: "Owner granted research.competitors, docs.outline and model.claude to the agent (ML-DSA-87 signed grant)" },
  { kind: "info", message: "Agent opened its own scoped EVM window: 12 txs, TaskEscrow as the only target", link: tx("5C9A151DFE05FE875BF7AF58B03BD352FB67A9A222741C413ED3E31D23AA4BE2") },
  { kind: "info", message: "No model key on the gateway for this run: the agent used its scripted plan" },
  { kind: "invoke", message: "research.competitors served through the gateway (the agent never saw the provider key)" },
  { kind: "receipt", message: "Gateway signed an ML-DSA-87 usage receipt: 0.5 QOR" },
  { kind: "invoke", message: "docs.outline served through the gateway" },
  { kind: "receipt", message: "Gateway signed an ML-DSA-87 usage receipt: 0.25 QOR" },
  { kind: "settled", message: "TaskEscrow verified the research receipt with pqcVerify and paid the provider 0.5 QOR (257,821 gas)", link: tx("0x94b204b31efb91814680a6960870d460ecaac6ec1445e85a1dcbb65352760302") },
  { kind: "settled", message: "TaskEscrow verified the outline receipt with pqcVerify and paid the provider 0.25 QOR (257,905 gas)", link: tx("0xfa6f55c99a800fab9ada759b740a5c2d7be722890e7693e8e1decee97f21d966") },
  { kind: "refused", message: "Earlier run: replaying an already settled receipt was refused by the contract (ReceiptAlreadySettled)" },
];

export interface Proof {
  label: string;
  detail: string;
  link: string;
}

export const PROOFS: Proof[] = [
  { label: "TaskEscrow contract", detail: "Pays only against gateway receipts verified with pqcVerify", link: address(ESCROW) },
  { label: "Owner ML-DSA-87 key", detail: "Registered, hybrid, possession proven", link: tx("D0ABE260E8665C218817AB2546CF047F3FC1DBB1A1F5F9E89B917DD541794BE5") },
  { label: "Gateway ML-DSA-87 key", detail: "The key that signs usage receipts", link: tx("4884F56C3F99819E7046460CE625146E18D2CB72D3199C6D6327EB7294F1FF51") },
  { label: "Agent ML-DSA-87 key", detail: "Signs every message the agent sends", link: tx("AA83209347B7ABFA0C88FA213B6CFE5502235642CB36DF6FF0ADCA8FEEC8060A") },
  { label: "Agent spending limits", detail: "Smart-account link: send only, 1 QOR per payment, 3 QOR per day, 24 h", link: tx("946FBFCB029AAF2DE3394186FCE521283F745700B4D3AD751F40F11307F2EF64") },
  { label: "First pqcVerify settlement", detail: "0.5 QOR to the provider against an ML-DSA-87 receipt", link: tx("0x9c461617fcbda5de4cad23f1d7c08823b15e6b9bffb5ccbfdc55b1935a95d5b6") },
];
