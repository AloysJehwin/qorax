# Confidential execution: design

**Status: design only. Nothing in this document is built.** No trusted execution hardware is available to this project, and the hosted deployment (Vercel) offers no attested execution. The last section separates what exists today from what this design needs.

Blueprint section 8.3, and the row "Compromised gateway or host" in section 14.

## The problem the sandbox does not solve

The isolated runtime ([sandbox.md](sandbox.md)) protects the host and other tasks *from the code*. It does nothing to protect the user's data and keys *from the operator*:

- **The gateway** holds the provider API keys (Anthropic, Tavily) in its environment. On Vercel they are project environment variables. Whoever operates the gateway, or compromises its host, can read them.
- **The gateway also sees every tool request and result in plaintext:** the user's spreadsheet, the research, the model's replies.
- **The gateway signs the usage receipts that release escrowed money.** The README's known limits already say it: "the gateway is trusted to meter honestly". A compromised gateway can sign false receipts, bounded only by the task's per-call cap, budget and provider allowlist.
- **Vercel Sandbox, like any managed sandbox, runs on someone else's machines.** Its operator is trusted too.

Confidential execution moves the sensitive parts into a *trusted execution environment* (TEE): hardware-isolated memory whose contents the host OS, the hypervisor and the operator cannot read. The TEE can also *prove*, with an attestation signed by the hardware vendor, exactly which code it is running. The parties who depend on it (the owner, the escrow contract, a key vault) then trust that code, not the operator.

## What would run inside the TEE

One component, the **attested worker**:

1. **The credential broker:** it decrypts provider keys and makes the upstream calls. Keys exist in plaintext only inside the TEE.
2. **The receipt signer:** it holds the ML-DSA-87 key that signs usage receipts. The key is generated inside the TEE and never leaves it.
3. **The analysis runtime:** `data.analyze` processes the user's file inside the TEE, so the operator never sees the spreadsheet in plaintext.

The rest stays outside, as untrusted plumbing: HTTP routing, the audit stream, the console and the agent. Each must assume it cannot read secrets or user data.

## Hardware options

| | AWS Nitro Enclaves | AMD SEV-SNP confidential VM | Intel TDX confidential VM |
|---|---|---|---|
| Isolation | A VM carved out of an EC2 instance: no network, no persistent storage, no interactive access. It talks only to its parent instance over vsock | A whole VM whose memory is encrypted and integrity-protected from the hypervisor | Same, as a "trust domain" |
| What attests | The Nitro hypervisor signs an attestation document (CBOR, COSE_Sign1, ECDSA P-384), chained to the AWS Nitro root certificate | The AMD secure processor signs a report with the chip's VCEK, chained to AMD's root keys | A TD quote, verified with Intel's DCAP collateral |
| What is measured | PCR0 (enclave image), PCR1 (kernel and boot), PCR2 (application), PCR3 (parent's IAM role), PCR4 (parent instance), PCR8 (image signing certificate) | `MEASUREMENT` (initial VM image) | `MRTD` plus runtime registers `RTMR0`–`RTMR3` |
| Room for our own data | `user_data`, `nonce` and `public_key` fields | `REPORT_DATA`, 64 bytes | `REPORTDATA`, 64 bytes |
| Sealed secrets | Native in AWS KMS: key policies can require `kms:RecipientAttestation:ImageSha384` or `kms:RecipientAttestation:PCR0`, and KMS returns the secret encrypted to a key only the enclave holds (`CiphertextForRecipient`) | Through a key broker that checks the report: Azure Key Vault Secure Key Release with Microsoft Azure Attestation, or Google Cloud Confidential Space with workload identity | Same as SEV-SNP (Azure, Google Cloud, or Intel Trust Authority) |
| Fits Qorax because | It has the smallest trusted code, the strongest "no operator access" story, and KMS integration with no extra service | You run an ordinary VM image, which is easier to port | Same as SEV-SNP |
| Against | It needs an EC2 instance, so it cannot run on Vercel. Enclave images are built specially (`nitro-cli build-enclave`). Networking only through a vsock proxy | A whole OS is inside the trusted boundary, so the measured image must be locked down | Same as SEV-SNP |

**Recommendation:** AWS Nitro Enclaves for the attested worker. The trusted code is small, enclaves have no network by construction (which matches our default-deny design), and KMS gives sealed secret release without operating another attestation service.

The ML-DSA-87 public key is 2,592 bytes, larger than SEV-SNP's or TDX's 64-byte report field. On every platform the attestation therefore carries a 64-byte **hash** of the key and of the task binding, never the key itself.

## Attestation flow and binding to the task grant

Today, the owner signs a grant (an ML-DSA-87 envelope) naming the agent, the tools, a call limit and an expiry. The gateway honours it. The design adds one thing: the grant also names the attested worker it is for, and the worker refuses grants that don't name it.

```mermaid
sequenceDiagram
    participant O as Owner (console)
    participant P as Parent instance (untrusted)
    participant E as Enclave (attested worker)
    participant K as AWS KMS
    participant C as QoreChain (TaskEscrow + key registry)
    E->>E: Boot from the measured image. Generate an ML-DSA-87 receipt key and a secp256k1 key inside.
    O->>P: Fresh nonce
    P->>E: nonce (vsock)
    E->>E: Ask Nitro for an attestation document with<br/>nonce, user_data = SHA-512(receipt pubkey || worker address)
    E-->>O: Attestation document + receipt pubkey (relayed by the parent)
    O->>O: Verify: certificate chain to the AWS Nitro root,<br/>nonce, PCR0/1/2 = published build, user_data = hash of the shown key
    O->>C: Register the worker: its address, receipt pubkey, PCR0, attestation hash
    O->>P: Grant signed with ML-DSA-87, naming worker = (address, PCR0)
    P->>E: Grant
    E->>E: Refuse unless the grant names this worker's address and measurement
    E->>K: Decrypt(provider key ciphertext, Recipient = attestation doc)
    K-->>E: CiphertextForRecipient (only the enclave can open it)
```

The pieces:

1. **Reproducible enclave image.** The enclave image is built from a tagged commit with a pinned toolchain. The build publishes PCR0, PCR1 and PCR2. Anyone can rebuild it and compare, so the owner trusts a measurement, not the operator's word.
2. **Keys born inside.** The enclave generates its receipt-signing ML-DSA-87 key, and the secp256k1 half of its hybrid QoreChain account, at boot. The private keys never leave enclave memory. The worker's QoreChain key registration is a transaction signed inside the enclave; the parent only relays the signed bytes.
3. **Verification by the owner's client.** The console, or a small verifier service the owner trusts, checks the attestation document:
   - the COSE signature and the certificate chain to the AWS Nitro root;
   - that the nonce matches;
   - that the PCRs equal the published build;
   - that `user_data` equals the hash of the receipt public key and worker address being registered.

   Only then does the owner approve the worker.
4. **The grant names the worker.** The grant body gains `worker: { address, pcr0 }`. The enclave rejects any grant that does not carry its own values. A parent instance that swaps in a different, unattested enclave cannot use the owner's grants.

## Binding to QoreChain receipts

Today TaskEscrow checks each receipt's ML-DSA-87 signature with `pqcVerify`, against the gateway key registered on chain (`pqcKeyStatus`). The design moves the signer into the enclave and makes the escrow insist on it:

- **`openTask` takes one more argument:** the approved worker measurement (`bytes32 pcr0Hash`). The worker's address is already the `gateway` argument.
- **A key registry holds the approved workers:** a small contract, or a mapping in TaskEscrow, set by the owner. Each entry holds `worker address → (pcr0Hash, attestationHash, approvedAt)`. `attestationHash` is the SHA-256 of the attestation document. The document itself is published off chain (for example next to the deck), so anyone can re-verify it later.
- **`charge` adds one check before the existing ones:** the task's gateway must be a registered worker whose `pcr0Hash` equals the task's.

  The receipt message stays as it is (`"Qorax:receipt:v1"`, chain id, escrow, task, receipt id, provider, amount, result hash). Because only that enclave holds the signing key, a valid signature already proves the receipt came from the attested code.

**Why not verify the attestation on chain?** QoreChain verifies ML-DSA-87 natively (`pqcVerify`), but it has no precompile for AWS's ECDSA P-384 certificate chain or CBOR/COSE. Verifying those in EVM code would cost far too much gas per task. So the chain records a commitment (measurement and document hash), the owner's client does the expensive check once per worker, and the published document lets any watchtower check it again.

## Sealed secret provisioning from the vault

Today `UPSTREAM_API_KEY`, `ANTHROPIC_API_KEY` and `TAVILY_API_KEY` are plain environment variables of the gateway process.

In the design:

1. **Encrypt the provider keys once** under an AWS KMS key. Only the ciphertext is stored: on the parent's disk, in S3, or in a secret store.
2. **Restrict decryption to the enclave.** The KMS key policy allows `kms:Decrypt` only to the parent instance's role, *and only* with the condition `kms:RecipientAttestation:ImageSha384` (or `PCR0`) equal to the approved enclave image.
3. **Decrypt inside the enclave.** At boot the enclave calls KMS through the vsock proxy, attaching its attestation document as `Recipient`. KMS returns the plaintext encrypted to the enclave's ephemeral RSA key (`CiphertextForRecipient`). The parent relays it but cannot open it.
4. **Rotate by re-encryption.** Rotating a provider key means encrypting the new one. Upgrading the enclave means publishing new PCRs and changing the key policy, so old images lose access.
5. **Scoped tokens where offered.** Where a provider offers scoped or short-lived tokens, the enclave obtains them with the sealed master key and uses those per task, as blueprint 8.1 prefers.

HashiCorp Vault, if used instead of KMS, has no built-in Nitro attestation check. It would need an auth plugin that verifies attestation documents, or it would keep its own unseal key in KMS under the same policy.

On SEV-SNP or TDX the same pattern runs through the platform's key broker (Azure Secure Key Release, Google Confidential Space): the secret is released only to a VM whose report shows the approved measurement.

## Egress control

A Nitro enclave has no network interface. Everything goes over vsock to the parent. The design keeps the plaintext inside:

- **TLS ends inside the enclave.** The enclave opens TLS sessions to `api.anthropic.com` and `api.tavily.com` itself, through a TCP-over-vsock forwarder on the parent, and verifies certificates against a CA bundle baked into the measured image. The parent forwards only ciphertext, so it never sees the keys, the prompts or the results.
- **The allowlist lives inside.** Each capability manifest's `destinations` (already in `capabilities.ts`) is compiled into the image. The enclave refuses to connect anywhere else, even if the parent offers a route.
- **Code execution stays network-less.** `data.analyze` runs with no egress at all, as it does today.
- **The parent still sees metadata.** It knows which IP the enclave connects to, when, and how many bytes flow. It can also drop or delay traffic (denial of service). Both are accepted and documented, not prevented.

## What stays trusted

Even with all of the above, these remain trusted. None of them is the Qorax operator:

- **AWS:** the Nitro hypervisor, the attestation signing keys and KMS. For SEV-SNP or TDX, AMD or Intel and the cloud's attestation service.
- **The enclave image's code.** Attestation proves *which* code runs, not that it is correct. A bug inside the enclave leaks as surely as a bug outside. Keep it small and reviewed.
- **Whoever approves measurements:** the owner, or a verifier the owner chooses.
- **External providers.** Anthropic and Tavily receive the task data their service needs. A TEE on our side does not change what they see (blueprint 8.3).
- **Side channels.** TEEs have a history of microarchitectural attacks. They raise the cost of extracting secrets; they do not make it impossible.
- **Availability.** The operator can always stop the service. The escrow's expiry and refund path already bounds what the owner loses: unused budget comes back.

What Qorax must therefore **not** claim, even with this built: "zero knowledge", "end-to-end confidential", or "unhackable". The accurate claim is that the Qorax operator cannot read the provider keys or the user's files, cannot forge receipts, and cannot run code other than the published build without the owner and the chain noticing. That holds as long as the vendor's TEE and attestation hold.

## Built today versus needed

| Piece | Today | Needed for this design |
|---|---|---|
| ML-DSA-87 receipts verified on chain with `pqcVerify` | **Built, on testnet** (gateway key registered with `pqcKeyStatus`) | Signer key generated inside the enclave instead of loaded from `GATEWAY_MNEMONIC` |
| Owner-signed grants (ML-DSA-87 envelopes, nonce, expiry) | **Built** | `worker: { address, pcr0 }` in the grant body; enforced by the worker |
| Credential isolation from the agent | **Built**: keys only in the gateway process; responses redacted | Keys only inside the enclave, released by KMS on attestation |
| Untrusted code isolation | **Built**: `@qorax/sandbox`, Docker tested adversarially; Vercel Sandbox backend built, not yet run live | The same runtime inside the TEE, or the analysis harness run directly in the enclave |
| Default-deny egress | **Built** for sandboxed code; the gateway itself has open egress | An in-enclave allowlist, TLS ending inside, a vsock forwarder on the parent |
| Attestation verification | Not built | A verifier for Nitro attestation documents in the console or a verifier service (COSE, chain, PCRs, nonce, `user_data`) |
| Measurement registry and escrow check | Not built | `pcr0Hash` in `openTask`, a worker registry, one extra check in `charge`, tests with mock workers |
| Reproducible enclave build | Not built | A pinned `nitro-cli build-enclave` pipeline that publishes PCRs |
| Sealed secrets | Not built (plain environment variables) | KMS key, key policy with `kms:RecipientAttestation` conditions, a boot-time decrypt in the enclave |
| Hosting | Vercel function (no TEE) | An EC2 instance with Nitro Enclaves enabled (for example a 4-vCPU `c6i`/`c7i`, about $0.15–0.20 per hour on demand in us-east-1, my estimate) running the attested worker; the Vercel console and API remain as the untrusted front end |

**Order to build it in**, each step useful on its own:

1. Worker registry and the `pcr0Hash` check in TaskEscrow, with mock attestations in tests.
2. Grant binding (`worker` field) in the gateway.
3. Enclave image of the gateway's signing and broker path, with a reproducible build.
4. KMS sealed secrets.
5. TLS ending inside the enclave, behind a vsock forwarder.
6. The attestation verifier in the console.
