/**
 * Where the wallet module (apps/web/src/wallet, docs/wallet.md) plugs into the console shell.
 * WalletPill and WalletHub need <WalletProvider>, which App.tsx puts around the console;
 * WalletApproveButton talks to the QoreX extension directly, so it also works on the approval
 * screen, which renders outside the console.
 */
import { WalletApproveButton, WalletHub, WalletPill } from "./wallet/index.ts";

/** Top-bar wallet pill: connect QoreX (or another EIP-6963 wallet), balances, network. */
export function WalletPillSlot(_: { onConnect?: () => void }) {
  return <WalletPill />;
}

/** The Wallet screen's main cell, full width: connect, balances, cash in and out, the charges ledger. */
export function WalletPanelSlot() {
  return <WalletHub />;
}

export interface ApproveWalletSlotProps {
  token: string;
  disabled?: boolean;
  onApproved: (a: { authorizationReference: string; expiresAt: number }) => void;
}

/** Approve with the owner's own wallet (QoreX signs) on the Qore Connect approval screen. */
export function ApproveWalletSlot(p: ApproveWalletSlotProps) {
  return <WalletApproveButton {...p} />;
}
