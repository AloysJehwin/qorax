/**
 * The Agent Factory pipeline (blueprint 12, steps 1-9), behind one service the control API,
 * the hosted function, the CLI and the tests all use:
 *
 *   search -> propose (generate) -> checks + quarantine tests -> human review (approve/reject)
 *   -> publish (provider signs, bundle stored content-addressed, CapabilityRegistry entry)
 *   -> revoke / roll back
 *
 * Proposals persist in an @qorax/store when there is one (the local control API). Without a
 * store (the hosted function) the service is stateless: every proposal travels as a sealed
 * token (deflated JSON + HMAC-SHA256 under a key derived from the owner's key), so the
 * browser holds it but cannot change a check result or the code that was checked.
 */
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Store } from "@qorax/store";
import { artifactHashOf, bundleBytes } from "./bundle.ts";
import type { FactoryChain, PublishedCapability } from "./chain.ts";
import { allPassed, staticChecks, testsCheck } from "./checks.ts";
import type { ToolGenerator } from "./generate.ts";
import { factoryManifest, nextPatch } from "./manifest.ts";
import { quarantineTests, type SandboxLike } from "./quarantine.ts";
import { FIT_THRESHOLD, searchCapabilities } from "./search.ts";
import type { Bundle, CapabilityMatch, CheckResult, ProposalRecord, ToolBundle } from "./types.ts";
import { compileWorkflow, type TaskRecordLike } from "./workflow.ts";

export class FactoryError extends Error {
  override name = "FactoryError";
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 502 | 503 = 400,
  ) {
    super(message);
  }
}

export interface FactoryServiceDeps {
  chain: FactoryChain;
  /** Where proposals persist. Absent: stateless, proposals travel as sealed tokens. */
  store?: Store;
  /** HMAC key for sealed proposal tokens (factoryTokenKey). */
  tokenKey: Uint8Array;
  /** The quarantine sandbox; undefined when no isolated backend is available. */
  sandbox: () => Promise<SandboxLike | undefined>;
  /** Claude through the gateway when it has a model key, else the template generator. */
  generator: () => Promise<ToolGenerator>;
  /** Who approves (shown in the review record), e.g. the owner's qor1 address. */
  reviewer: string;
  now?: () => Date;
}

export interface ProposalRef {
  id?: string;
  token?: string;
}

export interface ProposalView {
  record: ProposalRecord;
  token: string;
}

const TOKEN_PREFIX = "qxf1.";
const b64u = (b: Buffer) => b.toString("base64url");

/** The token key: HKDF of the owner's secret, bound to this purpose. */
export function factoryTokenKey(secret: string | Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", typeof secret === "string" ? Buffer.from(secret) : secret, Buffer.from("qorax-factory"), Buffer.from("qorax:factory-token:v1"), 32));
}

export function sealProposal(key: Uint8Array, r: ProposalRecord): string {
  const body = b64u(deflateRawSync(Buffer.from(JSON.stringify(r))));
  const mac = createHmac("sha256", key).update(`${TOKEN_PREFIX}${body}`).digest();
  return `${TOKEN_PREFIX}${body}.${b64u(mac)}`;
}

export function openProposal(key: Uint8Array, token: string): ProposalRecord {
  if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX) || token.length > 400_000) throw new FactoryError("not a factory proposal token");
  const [body, mac] = token.slice(TOKEN_PREFIX.length).split(".");
  if (!body || !mac) throw new FactoryError("not a factory proposal token");
  const expected = createHmac("sha256", key).update(`${TOKEN_PREFIX}${body}`).digest();
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new FactoryError("the proposal token was changed or made elsewhere");
  return JSON.parse(inflateRawSync(Buffer.from(body, "base64url"), { maxOutputLength: 2_000_000 }).toString("utf8")) as ProposalRecord;
}

const ID = /^[0-9a-f]{16}$/;

export class FactoryService {
  private readonly now: () => Date;

  constructor(private readonly d: FactoryServiceDeps) {
    this.now = d.now ?? (() => new Date());
  }

  get stateless(): boolean {
    return !this.d.store;
  }

  /** What this backend can do right now (shown in Studio). */
  async info() {
    const [generator, sandbox] = await Promise.all([this.d.generator().catch(() => undefined), this.d.sandbox().catch(() => undefined)]);
    return {
      stateless: this.stateless,
      generator: generator?.kind ?? "none",
      sandbox: Boolean(sandbox),
      provider: this.d.chain.providerId,
      creator: this.d.chain.creator,
      reviewer: this.d.reviewer,
    };
  }

  private view(record: ProposalRecord): ProposalView {
    return { record, token: sealProposal(this.d.tokenKey, record) };
  }

  private async save(r: ProposalRecord): Promise<ProposalView> {
    r.updatedAt = this.now().toISOString();
    if (this.d.store) await this.d.store.put(`factory/proposals/${r.id}`, r);
    return this.view(r);
  }

  /** The proposal behind a reference: the store's copy when there is a store, else the sealed token. */
  async get(ref: ProposalRef): Promise<ProposalRecord> {
    if (this.d.store && ref.id) {
      if (!ID.test(ref.id)) throw new FactoryError("bad proposal id");
      const r = await this.d.store.get<ProposalRecord>(`factory/proposals/${ref.id}`);
      if (r) return r;
      if (!ref.token) throw new FactoryError("no such proposal", 404);
    }
    if (!ref.token) throw new FactoryError(this.d.store ? "give the proposal id" : "this backend keeps no proposals: send the proposal token", 400);
    const r = openProposal(this.d.tokenKey, ref.token);
    if (this.d.store) {
      // With a store, a token only names a proposal; the stored copy is the truth.
      const stored = await this.d.store.get<ProposalRecord>(`factory/proposals/${r.id}`);
      if (!stored) throw new FactoryError("no such proposal", 404);
      return stored;
    }
    return r;
  }

  async list(): Promise<ProposalRecord[]> {
    if (!this.d.store) return [];
    const keys = await this.d.store.list("factory/proposals/");
    const out: ProposalRecord[] = [];
    for (const k of keys) {
      const r = await this.d.store.get<ProposalRecord>(k);
      if (r) out.push(r);
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Step 1: does a published capability already do this? */
  async search(need: string): Promise<{ matches: CapabilityMatch[]; fits?: CapabilityMatch }> {
    if (typeof need !== "string" || need.trim().length < 8 || need.length > 2000) throw new FactoryError("describe the need in 8 to 2000 characters");
    const matches = searchCapabilities(need, await this.d.chain.catalog().catch(() => []));
    const fits = matches.find((m) => m.score >= FIT_THRESHOLD);
    return { matches, ...(fits ? { fits } : {}) };
  }

  /** The next free version of a capability id: above everything on chain and every open proposal. */
  private async nextVersion(capabilityId: string): Promise<string> {
    const onChain = await this.d.chain.versionsOf(capabilityId).catch(() => [] as string[]);
    const pending = (await this.list()).filter((r) => r.bundle.capabilityId === capabilityId && r.status !== "rejected").map((r) => r.bundle.version);
    return nextPatch([...onChain, ...pending]);
  }

  /** Steps 4-5: the automated checks and the quarantine tests. */
  private async evaluate(bundle: Bundle): Promise<Pick<ProposalRecord, "checks" | "quarantine" | "status" | "artifactHash" | "bundleBytes">> {
    const checks: CheckResult[] = staticChecks(bundle);
    let quarantine;
    if (bundle.kind === "tool") {
      const sandbox = await this.d.sandbox().catch(() => undefined);
      quarantine = await quarantineTests(sandbox, bundle);
      checks.push(testsCheck(quarantine));
    }
    return {
      checks,
      ...(quarantine ? { quarantine } : {}),
      status: allPassed(checks) ? "checked" : "failed-checks",
      artifactHash: artifactHashOf(bundle),
      bundleBytes: bundleBytes(bundle).length,
    };
  }

  private fresh(kind: ProposalRecord["kind"], bundle: Bundle, priceQor: string, extra: Partial<ProposalRecord>): Omit<ProposalRecord, "checks" | "status" | "artifactHash" | "bundleBytes"> {
    const at = this.now().toISOString();
    return { id: randomBytes(8).toString("hex"), kind, createdAt: at, updatedAt: at, bundle, priceQor, notes: [], ...extra };
  }

  /**
   * Steps 1-5 for a tool: search, and unless something fits (or `force`), generate a bundle,
   * run the checks and the quarantine tests.
   */
  async proposeTool(need: string, o: { force?: boolean } = {}): Promise<ProposalView & { existing?: CapabilityMatch }> {
    const { matches, fits } = await this.search(need);
    if (fits && !o.force) {
      throw new FactoryError(`${fits.capabilityId}@${fits.version} already fits this need (match ${Math.round(fits.score * 100)}%). Use it, or generate anyway with force.`, 409);
    }
    const generator = await this.d.generator();
    const first = await generator.generate(need, { version: "1.0.0" }).catch((e: unknown) => {
      throw new FactoryError((e as Error).message, 502);
    });
    const version = await this.nextVersion(first.bundle.capabilityId);
    const bundle: ToolBundle = { ...first.bundle, version };
    const base = this.fresh("tool", bundle, first.priceQor, { need: need.slice(0, 2000), matches, notes: first.notes });
    const record: ProposalRecord = { ...base, ...(await this.evaluate(bundle)) };
    if (version !== "1.0.0") record.notes.push(`${bundle.capabilityId} already has versions on chain or in review; this is ${version}.`);
    return this.save(record);
  }

  /** A changed tool: edited code (and optionally tests), checked and tested again as a new proposal. */
  async revise(ref: ProposalRef, change: { code?: string; tests?: ToolBundle["tests"] }): Promise<ProposalView> {
    const prev = await this.get(ref);
    if (prev.bundle.kind !== "tool") throw new FactoryError("only a tool's code can be revised");
    if (change.code !== undefined && (typeof change.code !== "string" || change.code.length > 40_000)) throw new FactoryError("code must be text up to 40,000 characters");
    const version = prev.status === "published" ? await this.nextVersion(prev.bundle.capabilityId) : prev.bundle.version;
    const bundle: ToolBundle = {
      ...prev.bundle,
      version,
      ...(change.code !== undefined ? { code: change.code } : {}),
      ...(change.tests ? { tests: change.tests } : {}),
      generator: { kind: "revision", name: `edited from proposal ${prev.id}` },
    };
    const base = this.fresh("tool", bundle, prev.priceQor, {
      ...(prev.need ? { need: prev.need } : {}),
      revises: prev.id,
      notes: [`Revision of proposal ${prev.id} (${prev.bundle.capabilityId}@${prev.bundle.version}): code edited by the reviewer, checked and tested again from scratch.`],
    });
    return this.save({ ...base, ...(await this.evaluate(bundle)) });
  }

  /** Workflow-to-skill: compile a completed task into a skill proposal and check it. */
  async proposeSkill(task: TaskRecordLike, o: { capabilityId?: string; title?: string } = {}): Promise<ProposalView> {
    const catalog = await this.d.chain.catalog().catch(() => []);
    let bundle;
    try {
      bundle = compileWorkflow(task, catalog, { version: "1.0.0", ...o });
      bundle = { ...bundle, version: await this.nextVersion(bundle.capabilityId) };
    } catch (e) {
      throw new FactoryError((e as Error).message);
    }
    const base = this.fresh("workflow", bundle, "0", {
      notes: [
        "Compiled from a completed task's record by the workflow compiler (deterministic, no model).",
        "A workflow skill is a recipe: its own price is 0 and whoever runs it pays each step it calls.",
      ],
    });
    return this.save({ ...base, ...(await this.evaluate(bundle)) });
  }

  /** Step 6: a person approves. Only a proposal whose every check passed can be approved. */
  async approve(ref: ProposalRef, note?: string): Promise<ProposalView> {
    const r = await this.get(ref);
    if (r.status !== "checked") throw new FactoryError(`a ${r.status} proposal can't be approved`, 409);
    // Re-derive what can be: the hash and the static checks (the token or store copy could be stale).
    const fresh = staticChecks(r.bundle);
    if (artifactHashOf(r.bundle) !== r.artifactHash || !allPassed(fresh)) throw new FactoryError("the bundle no longer passes its checks", 409);
    if (r.bundle.kind === "tool" && !testsCheck(r.quarantine).ok) throw new FactoryError("the quarantine tests did not pass", 409);
    r.status = "approved";
    r.review = { decision: "approved", at: this.now().toISOString(), by: this.d.reviewer, ...(note ? { note: note.slice(0, 500) } : {}) };
    return this.save(r);
  }

  async reject(ref: ProposalRef, note?: string): Promise<ProposalView> {
    const r = await this.get(ref);
    if (r.status === "published") throw new FactoryError("a published version can't be rejected; revoke it instead", 409);
    r.status = "rejected";
    r.review = { decision: "rejected", at: this.now().toISOString(), by: this.d.reviewer, ...(note ? { note: note.slice(0, 500) } : {}) };
    return this.save(r);
  }

  /** Step 7: the provider signs, the bundle is stored, the version is published on chain. */
  async publish(ref: ProposalRef, onStep?: (s: string) => void): Promise<ProposalView> {
    const r = await this.get(ref);
    if (r.status !== "approved") throw new FactoryError(r.status === "published" ? "already published" : "approve the proposal first", 409);
    const manifest = factoryManifest(r.bundle, { providerId: this.d.chain.providerId, payTo: this.d.chain.creator, priceQor: r.priceQor });
    if (manifest.artifactHash !== r.artifactHash) throw new FactoryError("the bundle changed since it was checked", 409);
    try {
      r.publication = await this.d.chain.publish(manifest, bundleBytes(r.bundle), onStep);
    } catch (e) {
      const msg = (e as Error).message;
      throw new FactoryError(`publishing failed: ${msg}`, /refused|window/i.test(msg) ? 409 : 502);
    }
    r.status = "published";
    return this.save(r);
  }

  published(): Promise<PublishedCapability[]> {
    return this.d.chain.listPublished();
  }

  /** Step 9: revoke a version for good (it can't start a new call). */
  async revoke(capabilityId: string, version: string, reason: string) {
    if (!/^(gen|skill)\./.test(capabilityId)) throw new FactoryError("only factory capabilities (gen.*, skill.*) are managed here");
    if (!reason?.trim()) throw new FactoryError("give a reason (it is recorded on chain)");
    return this.d.chain.revoke(capabilityId, version, reason.trim());
  }

  /** Step 9: roll back by pointing "latest" at an earlier active version. */
  async rollback(capabilityId: string, version: string) {
    if (!/^(gen|skill)\./.test(capabilityId)) throw new FactoryError("only factory capabilities (gen.*, skill.*) are managed here");
    return this.d.chain.setLatest(capabilityId, version);
  }
}
