import { useEffect, useState } from "react";
import { CONTROL_URL, short } from "./api.ts";
import "./market.css";

/**
 * Explore (blueprint 5.3): every capability in the on-chain CapabilityRegistry, with its
 * provider's verified identity, versions and their pinned / revoked status, price and x402
 * terms, permissions and destinations, reputation from paying clients, validations, the
 * result of verifyManifestOnChain, and the interfaces it can be reached through.
 * Data: GET /api/market (public, read-only), read from the chain by the backend.
 */

interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}
interface Validation {
  requestHash: string;
  validator: string;
  responded: boolean;
  response?: number;
  requestUri: string;
  responseUri?: string;
}
interface X402Terms {
  scheme: string;
  network: string;
  resource: string;
  payTo: string;
  maxAmountRequired: string;
  asset: string;
}
interface Version {
  version: string;
  versionKey: string;
  manifestHash: string;
  status: "active" | "deprecated" | "revoked";
  latest: boolean;
  pinned: boolean;
  publishedAt: number;
  priceQor: string;
  x402TermsHash: string;
  x402?: X402Terms;
  requiredPermissions: string[];
  allowedDestinations: string[];
  artifactHash?: string;
  inputSchemaHash?: string;
  runtimeProfile?: string;
  verified: { ok: boolean; checks: Check[] };
  validations: Validation[];
}
interface Provider {
  agentId: string;
  found: boolean;
  qorAddress?: string;
  evmAddress?: string;
  endpoint?: string;
  revoked?: boolean;
  keyCurrent?: boolean;
  sealKeyPublished?: boolean;
  reputation: { count: string; averageScore: string };
  thisGateway?: boolean;
}
interface Capability {
  capabilityId: string;
  title?: string;
  description?: string;
  latestVersion?: string;
  provider: Provider;
  versions: Version[];
  interfaces: { name: "MCP" | "x402" | "HTTP"; supported: boolean; detail: string }[];
}
interface Snapshot {
  network: { chainId: string; explorer: string };
  registries: { agentRegistry: string; capabilityRegistry: string; receiptRegistry: string; deliverableRegistry: string };
  block?: string;
  readAt: string;
  capabilities: Capability[];
}

const date = (unix: number) => new Date(unix * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export function Market() {
  const [snap, setSnap] = useState<Snapshot>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  async function load() {
    setLoading(true);
    setError(undefined);
    try {
      const res = await fetch(`${CONTROL_URL}/api/market`);
      const body = (await res.json().catch(() => ({}))) as Snapshot & { reason?: string };
      if (!res.ok) throw new Error(body.reason ?? `HTTP ${res.status}`);
      setSnap(body);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const explorer = snap?.network.explorer ?? "https://explore.qore.network";
  return (
    <div className="market">
      <section className="card market-head">
        <div className="row">
          <div>
            <h2>Explore capabilities</h2>
            <p className="muted">
              Everything here is read from QoreChain, not from this server's word: each capability is a provider-signed manifest in CapabilityRegistry,
              its provider an identity in AgentRegistry, and each version is checked against the chain before it is shown as verified.
            </p>
          </div>
          <button className="secondary small" onClick={() => void load()} disabled={loading}>
            {loading ? "Reading the chain..." : "Refresh"}
          </button>
        </div>
        {snap && (
          <ul className="registries">
            <li>
              <span className="muted">CapabilityRegistry</span>{" "}
              <a href={`${explorer}/address/${snap.registries.capabilityRegistry}`} target="_blank" rel="noreferrer">
                {short(snap.registries.capabilityRegistry, 6)}
              </a>
            </li>
            <li>
              <span className="muted">AgentRegistry</span>{" "}
              <a href={`${explorer}/address/${snap.registries.agentRegistry}`} target="_blank" rel="noreferrer">
                {short(snap.registries.agentRegistry, 6)}
              </a>
            </li>
            <li>
              <span className="muted">{snap.network.chainId}</span>
              {snap.block ? ` · block ${Number(snap.block).toLocaleString()}` : ""} · read {new Date(snap.readAt).toLocaleTimeString()}
            </li>
          </ul>
        )}
      </section>

      {error && <p className="banner bad">Could not read the registries: {error}</p>}
      {!snap && !error && <p className="empty">Reading CapabilityRegistry and AgentRegistry from the chain...</p>}
      {snap && snap.capabilities.length === 0 && <p className="empty">No capability is registered on chain yet.</p>}

      {snap?.capabilities.map((c) => <CapabilityCard key={c.capabilityId} c={c} explorer={explorer} />)}
    </div>
  );
}

function CapabilityCard({ c, explorer }: { c: Capability; explorer: string }) {
  const live = c.versions.find((v) => v.latest) ?? c.versions.find((v) => v.status !== "revoked") ?? c.versions[0];
  const p = c.provider;
  const verified = Boolean(live?.verified.ok);
  return (
    <section className="card cap">
      <header className="cap-head">
        <div>
          <h2>{c.title ?? c.capabilityId}</h2>
          <code>{c.capabilityId}</code>
          {c.latestVersion && <span className="muted"> · latest {c.latestVersion}</span>}
        </div>
        <span className={verified ? "verdict ok" : "verdict bad"} title="verifyManifestOnChain on the stored manifest">
          {verified ? "✓ Verified against chain" : "✗ Not verified"}
        </span>
      </header>
      {c.description && <p className="muted">{c.description}</p>}

      <div className="cap-grid">
        <div>
          <h3>Provider</h3>
          {p.found ? (
            <ul className="kv">
              <li>
                <span>Identity</span>
                <span>
                  agent #{p.agentId}
                  {p.thisGateway && <span className="badge done">this gateway</span>}
                  {p.revoked && <span className="badge failed">revoked</span>}
                </span>
              </li>
              <li>
                <span>Address</span>
                <a href={`${explorer}/address/${p.qorAddress}`} target="_blank" rel="noreferrer" title={p.evmAddress}>
                  {short(p.qorAddress ?? "", 8)}
                </a>
              </li>
              <li>
                <span>ML-DSA-87 key</span>
                <span className={p.keyCurrent ? "okmark" : "badmark"}>{p.keyCurrent ? "on chain, unchanged since registration" : "rotated or unproven"}</span>
              </li>
              <li>
                <span>Endpoint</span>
                <span className="mono">{p.endpoint || "none"}</span>
              </li>
              <li>
                <span>Reputation</span>
                <span>
                  {p.reputation.count === "0" ? (
                    <span className="muted">no rating yet</span>
                  ) : (
                    <>
                      <strong>{p.reputation.averageScore}</strong>/100 from {p.reputation.count} paying client{p.reputation.count === "1" ? "" : "s"}
                    </>
                  )}
                </span>
              </li>
            </ul>
          ) : (
            <p className="banner bad">Provider identity #{p.agentId} is not in AgentRegistry.</p>
          )}
        </div>

        <div>
          <h3>Price and x402 terms</h3>
          {live ? (
            <ul className="kv">
              <li>
                <span>Price</span>
                <span className="price">{live.priceQor} QOR per call</span>
              </li>
              {live.x402 ? (
                <>
                  <li>
                    <span>Scheme</span>
                    <span>
                      {live.x402.scheme} on {live.x402.network}, {live.x402.asset} QOR
                    </span>
                  </li>
                  <li>
                    <span>Pays</span>
                    <a href={`${explorer}/address/${live.x402.payTo}`} target="_blank" rel="noreferrer">
                      {short(live.x402.payTo, 6)}
                    </a>
                  </li>
                  <li>
                    <span>Resource</span>
                    <code>{live.x402.resource}</code>
                  </li>
                  <li>
                    <span>Terms hash</span>
                    <code title={live.x402TermsHash}>{short(live.x402TermsHash, 6)}</code>
                  </li>
                </>
              ) : (
                <li>
                  <span>x402</span>
                  <span className="muted">no terms</span>
                </li>
              )}
            </ul>
          ) : (
            <p className="muted">No version.</p>
          )}
        </div>

        <div>
          <h3>Permissions and destinations</h3>
          <div className="chips">
            {(live?.requiredPermissions ?? []).map((x) => (
              <span key={`p-${x}`} className="chip perm">
                {x}
              </span>
            ))}
            {(live?.allowedDestinations ?? []).map((x) => (
              <span key={`d-${x}`} className="chip dest" title="the only host the gateway may contact for it">
                → {x}
              </span>
            ))}
            {!live?.requiredPermissions.length && !live?.allowedDestinations.length && <span className="muted">none declared</span>}
          </div>
          <h3>Reach it through</h3>
          <ul className="ifaces">
            {c.interfaces.map((i) => (
              <li key={i.name} className={i.supported ? "on" : "off"} title={i.detail}>
                <strong>{i.name}</strong>
                <span>{i.supported ? "✓" : "–"}</span>
                <small className="muted">{i.detail}</small>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <h3>Versions</h3>
      <div className="versions-wrap">
        <table className="accounts versions">
          <thead>
            <tr>
              <th>Version</th>
              <th>Status</th>
              <th>Price</th>
              <th>Manifest</th>
              <th>Artifact</th>
              <th>Published</th>
              <th>Validations</th>
            </tr>
          </thead>
          <tbody>
            {c.versions.map((v) => (
              <tr key={v.versionKey} className={v.status === "revoked" ? "revoked" : undefined}>
                <td>
                  <strong>{v.version}</strong>
                  {v.latest && <span className="badge closed">latest</span>}
                </td>
                <td>
                  {v.status === "revoked" ? (
                    <span className="badge failed">revoked</span>
                  ) : v.pinned ? (
                    <span className="badge done" title="isPinned(id, version, manifestHash) is true">
                      pinned
                    </span>
                  ) : (
                    <span className="badge running">not pinned</span>
                  )}
                  {v.status === "deprecated" && <span className="badge running">deprecated</span>}
                </td>
                <td>{v.priceQor} QOR</td>
                <td>
                  <code title={v.manifestHash}>{short(v.manifestHash, 4)}</code>
                </td>
                <td>{v.artifactHash ? <code title={`${v.artifactHash} (${v.runtimeProfile ?? ""})`}>{short(v.artifactHash, 4)}</code> : "–"}</td>
                <td className="muted">{date(v.publishedAt)}</td>
                <td>
                  {v.validations.length === 0 ? (
                    <span className="muted">none</span>
                  ) : (
                    v.validations.map((x) => (
                      <span key={x.requestHash} className="chip" title={`validator ${x.validator}`}>
                        {x.responded ? `${x.response}/100` : "pending"} by {short(x.validator, 4)}
                      </span>
                    ))
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {live && (
        <details className="checks">
          <summary>
            {live.verified.checks.filter((x) => x.ok).length}/{live.verified.checks.length} checks against the chain for {live.version}
          </summary>
          <ul>
            {live.verified.checks.map((x) => (
              <li key={x.name}>
                <span className={x.ok ? "okmark" : "badmark"}>{x.ok ? "✓" : "✗"}</span> {x.name}
                {x.detail && <span className="muted"> · {x.detail.length > 80 ? `${x.detail.slice(0, 80)}…` : x.detail}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
