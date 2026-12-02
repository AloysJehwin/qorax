/**
 * Developer Console (blueprint 5.3): SDK snippets, the API and MCP endpoints, your published
 * capabilities and their versions (CapabilityRegistry), and usage and earnings from the chain.
 */
import { useMemo, useState } from "react";
import { CONTROL_URL, short, type Status } from "./api.ts";
import { useSentinel, weiToQor } from "./sentinelApi.ts";
import { AddressChip, PageHeader, Pill, TxLink } from "./ui/index.ts";

function Snippet({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="snippet">
      <button
        className="secondary small"
        onClick={() =>
          void navigator.clipboard
            ?.writeText(code)
            .then(() => setCopied(true))
            .catch(() => {})
        }
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function Developers({ status, hosted }: { status: Status; hosted: boolean }) {
  const { report, error, loading } = useSentinel();
  const base = CONTROL_URL || window.location.origin;
  const gateway = hosted ? null : status.gateway.url;
  const [tab, setTab] = useState<"x402" | "registry" | "code" | "desktop" | "http">("x402");

  const snippets = useMemo(
    () => ({
      x402: `import { qoreNetwork, x402Fetch, accountFromEnv, AGENT_ENV, qorToUqor, uqorToWei } from "@qorax/core";

// Pay per call: 402 -> pay on QoreChain from your own account and window -> retry with X-PAYMENT.
const net = qoreNetwork();                       // qorechain-diana, EVM 9800
const payer = await accountFromEnv(AGENT_ENV);   // any account with an ML-DSA-87 key on chain
const res = await x402Fetch("${gateway ?? "http://localhost:8787"}/x402/research.competitors", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ competitors: ["Notion", "Asana"] }),
}, { net, account: payer, maxAmountWei: uqorToWei(qorToUqor("1")) }); // refuses a higher price before paying
console.log(res.status, await res.json());       // result + ML-DSA-87 receipt`,
      registry: `import { qoreNetwork, registryClient } from "@qorax/core";

const reg = registryClient(qoreNetwork());                  // testnet addresses built in
const v = await reg.latestVersion("research.competitors");  // full manifest, read from the chain
const check = await reg.verifyManifestOnChain(v!.manifest!); // hash, price, x402 terms, provider, key
if (!check.ok) throw new Error("manifest does not match the chain");
const all = await reg.listManifests({ verify: true });      // the on-chain catalog`,
      code: `// .mcp.json at your project root (Claude Code)
{
  "mcpServers": {
    "qorax": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/qorax", "mcp"],
      "env": { "QORAX_MCP_URL": "${hosted ? `${base}/api/mcp` : "http://127.0.0.1:8788/api/mcp"}"${hosted ? `,\n               "QORAX_MCP_TOKEN": "<MCP access code>"` : ""} }
    }
  }
}`,
      desktop: `// claude_desktop_config.json (Claude Desktop)
{
  "mcpServers": {
    "qorax": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/qorax", "mcp"],
      "env": {
        "QORAX_MCP_URL": "${hosted ? `${base}/api/mcp` : "https://qorax-navy.vercel.app/api/mcp"}",
        "QORAX_MCP_TOKEN": "<MCP access code>"
      }
    }
  }
}`,
      http: `# The price of a call (HTTP 402 with PaymentRequirements), local gateway
curl -s -X POST ${gateway ?? "http://localhost:8787"}/x402/docs.outline \\
  -H 'content-type: application/json' -d '{"findings":["a"]}'

# Qore Sentinel's latest report (read-only, cached)
curl -s ${base}/api/sentinel | jq '.summary, .checks'

# Status: accounts, keys, limits, capabilities
curl -s ${base}/api/status

# MCP over Streamable HTTP (hosted: Authorization: Bearer <MCP access code>)
curl -s -X POST ${base}/api/mcp -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
    }),
    [base, gateway, hosted],
  );

  const endpoints: [string, string, string][] = [
    ["GET", `${base}/api/status`, "Accounts, ML-DSA-87 keys, windows, spending limits, capabilities"],
    ["POST", `${base}/api/tasks`, hosted ? "Run a task; streams NDJSON progress (access code)" : "Start a task in the background"],
    ["POST", `${base}/api/tasks/:id/close`, "Close the escrow task, refund the rest (access code online)"],
    ["GET", `${base}/api/sentinel`, "Qore Sentinel report; ?fresh=1 rescans (at most every 30-60 s)"],
    ["POST", `${base}/api/security/revoke-grant`, "Revoke a PolicyManager grant as the owner (access code online)"],
    ["POST", `${base}/api/agent/revoke`, "Revoke the agent's spending key (access code online)"],
    ["POST", `${base}/api/mcp`, "Qore Connect, MCP over Streamable HTTP (bearer token)"],
    ["GET", `${base}/api/deliverables/:tokenId`, "Verify a sealed deliverable from the chain"],
    ...(gateway
      ? ([
          ["GET", `${gateway}/v1/capabilities`, "The gateway's capability list"],
          ["POST", `${gateway}/v1/invoke`, "Call a granted capability (ML-DSA-87 envelope)"],
          ["POST", `${gateway}/x402/:capability`, "Pay per call: 402, then X-PAYMENT (qorechain-exact)"],
          ["GET", `${gateway}/v1/events`, "The gateway's audit stream (SSE)"],
        ] as [string, string, string][])
      : []),
  ];

  // A Charged event carries only the amount: name every live capability sold at that price.
  const capOfPrice = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const c of report?.registry.capabilities ?? []) if (c.latest && c.status !== "revoked") m.set(c.priceWei, [...new Set([...(m.get(c.priceWei) ?? []), c.capabilityId])]);
    return new Map([...m].map(([k, v]) => [k, v.join(" or ")]));
  }, [report]);
  const ex = status.network.explorer;

  return (
    <>
      <PageHeader eyebrow="Build · Developers" title="Developers" meta={<Pill tone="accent">x402 · qorechain-exact</Pill>}>
        SDK snippets, the API and MCP endpoints, your capabilities in CapabilityRegistry, and what they earned, read from the chain.
      </PageHeader>
    <div className="board sec dev">
      <section className="card">
        <h2>SDK and clients</h2>
        <p className="muted">TypeScript from this repository (@qorax/core), MCP for AI assistants, or plain HTTP.</p>
        <div className="snippet-tabs" role="tablist">
          {(
            [
              ["x402", "x402Fetch"],
              ["registry", "Registry client"],
              ["code", "Claude Code (MCP)"],
              ["desktop", "Claude Desktop (MCP)"],
              ["http", "Plain HTTP"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
        <Snippet code={snippets[tab]} />
        <p className="muted">
          {tab === "x402" && "The scheme is Qorax's own qorechain-exact over x402's HTTP shapes; it does not work with x402 facilitators. Served by the local gateway (pnpm gateway); the hosted function keeps its gateway in-process."}
          {tab === "registry" && "Reads need only the public RPC. Writes are simulated first and need a live EVM window that admits the registry."}
          {(tab === "code" || tab === "desktop") && "pnpm mcp holds no keys: it forwards to a Qorax backend. The assistant can propose tasks but never approve them; approval is the owner's ML-DSA-87 signature on the console."}
          {tab === "http" && "Writes need JSON; on the hosted console they also need the x-qorax-access header."}
        </p>
      </section>

      <section className="card">
        <h2>Endpoints</h2>
        <ul>
          {endpoints.map(([m, p, w]) => (
            <li key={`${m}${p}`} className="endpoint">
              <span className="method">{m}</span>
              <span className="path">{p}</span>
              <span className="what">{w}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="card sec-wide">
        <div className="row">
          <h2>Your capabilities on chain</h2>
          {report && (
            <AddressChip address={report.contracts.registries?.capabilityRegistry ?? ""} label="CapabilityRegistry" explorer={ex} />
          )}
        </div>
        {!report ? (
          <p className="muted">{error ? `Unavailable: ${error}` : loading ? "Reading CapabilityRegistry…" : ""}</p>
        ) : (
          <div className="scroll-x">
            <table className="authz">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Version</th>
                  <th>State</th>
                  <th>Price</th>
                  <th>Provider</th>
                  <th>Manifest hash</th>
                  <th>Code</th>
                  <th>x402</th>
                </tr>
              </thead>
              <tbody>
                {report.registry.capabilities.map((c) => (
                  <tr key={`${c.capabilityId}@${c.version}`}>
                    <td>{c.capabilityId}</td>
                    <td className="num">
                      {c.version}
                      {c.latest && <span className="muted"> · latest</span>}
                    </td>
                    <td>
                      <span className={`pill ${c.status === "active" ? "live" : c.status === "deprecated" ? "warn" : "bad"}`}>{c.status}</span>
                    </td>
                    <td className="num">{weiToQor(c.priceWei)} QOR</td>
                    <td className="muted">#{c.providerAgentId}</td>
                    <td className="muted" title={c.manifestHash}>
                      {short(c.manifestHash, 6)} {c.storedBytesMatch ? "✓" : "✗"}
                    </td>
                    <td>{c.codeMatches === undefined ? <span className="muted">not checked</span> : c.codeMatches ? <span className="pill live">matches</span> : <span className="pill bad">changed</span>}</td>
                    <td className="muted">{c.x402 ? c.x402.resource : "not sold per call"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted">Each version is immutable. "Code" compares the published artifact hash with the gateway source this backend runs (local only).</p>
      </section>

      <section className="card sec-wide">
        <h2>Usage and earnings</h2>
        {!report ? (
          <p className="muted">{loading ? "Reading TaskEscrow and the provider's transfers…" : ""}</p>
        ) : report.earnings.length === 0 ? (
          <p className="muted">No paid calls yet.</p>
        ) : (
          report.earnings.map((e) => {
            const total = weiToQor((BigInt(e.escrow.totalWei) + BigInt(e.x402.totalWei)).toString());
            const byCap = report.escrow.charges
              .filter((c) => c.provider.toLowerCase() === e.provider.toLowerCase())
              .reduce<Record<string, number>>((m, c) => {
                const k = `${capOfPrice.get(c.amountWei) ?? "other"} (${weiToQor(c.amountWei)} QOR)`;
                return { ...m, [k]: (m[k] ?? 0) + 1 };
              }, {});
            return (
              <div key={e.provider}>
                <p className="muted">
                  Provider{" "}
                  <AddressChip address={e.provider} explorer={ex} />
                  {e.provider.toLowerCase() === status.provider.toLowerCase() ? " (this backend's PROVIDER_ADDRESS)" : ""}
                </p>
                <div className="stats">
                  <div className="stat">
                    <span className="muted">Earned</span>
                    <strong>{total} QOR</strong>
                  </div>
                  <div className="stat">
                    <span className="muted">Escrow settlements</span>
                    <strong>{e.escrow.count}</strong>
                  </div>
                  <div className="stat">
                    <span className="muted">x402 payments</span>
                    <strong>{e.x402.count}</strong>
                  </div>
                  <div className="stat">
                    <span className="muted">Receipts re-verified</span>
                    <strong>
                      {report.escrow.signatures.verified}/{report.escrow.charges.length}
                    </strong>
                  </div>
                </div>
                <ul className="kv">
                  {Object.entries(byCap).map(([k, n]) => (
                    <li key={k}>
                      <span>{k}</span>
                      <span className="muted">{n} paid calls via TaskEscrow</span>
                    </li>
                  ))}
                  {e.x402.payments.slice(0, 5).map((p) => (
                    <li key={p.tx}>
                      <span>
                        x402 · {weiToQor(p.amountWei)} QOR from {short(p.from, 4)}
                      </span>
                      <TxLink href={`${ex}/tx/${p.tx}`} label={new Date(p.at).toLocaleString()} />
                    </li>
                  ))}
                </ul>
              </div>
            );
          })
        )}
        <p className="muted">From the chain only: TaskEscrow Charged events to the provider, and plain transfers to its x402 payTo found through QoreChain's REST index.</p>
      </section>
    </div>
    </>
  );
}
