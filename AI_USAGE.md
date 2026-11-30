# AI usage

This project was built with AI assistance, disclosed here for the *Best AI-Native Build* award.

## Tools

- **Claude Code** (Anthropic), in the Claude desktop app.

## What the AI did

- Read the QoreChain docs, the Build Before Q-Day rules and the official workshop code, and checked them against the live testnet. The result is [docs/validation-notes.md](docs/validation-notes.md).
- Proposed the scope cut for the three-day deadline and the layered enforcement design.
- Wrote the initial scaffold:
  - the `@qorax/core` package, `TaskEscrow.sol`, the gateway, the agent CLI, the owner scripts and the web UI;
  - their tests: envelopes, escrow and gateway.

## What people did

- Defined the product (the QoreOS blueprint) and chose the category and scope.
- Reviewed and directed the work, and ran the testnet flow with their own development wallet.

## Guardrails used while building

- The AI never read or printed wallet secrets. Key derivation writes to the gitignored `.env` and prints addresses only.
- Every QoreChain API used was taken from the SDK's type definitions or the official examples, not guessed.
- Security properties are claimed only where a test or a testnet transaction shows them. See the status table in the README.
