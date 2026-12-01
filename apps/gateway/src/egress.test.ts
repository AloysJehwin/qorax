import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EgressDeniedError,
  blockedAddressReason,
  guardedFetch,
  type EgressCapability,
  type LookupFn,
  type ResolvedAddress,
  type Transport,
} from "./egress.ts";

const cap: EgressCapability = { id: "research.competitors", allowedDestinations: ["api.tavily.com"] };
const PUBLIC: ResolvedAddress = { address: "93.184.215.14", family: 4 };
const publicDns: LookupFn = async () => [PUBLIC];
const ok: Transport = async () => new Response("{}", { status: 200 });

async function denied(p: Promise<unknown>, code: EgressDeniedError["code"]): Promise<EgressDeniedError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof EgressDeniedError, `expected EgressDeniedError, got ${e}`);
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected egress to be blocked (${code})`);
}

describe("egress: destinations", () => {
  it("allows https to an allowed host on a public address", async () => {
    const res = await guardedFetch(cap, "https://api.tavily.com/search", { method: "POST", body: "{}" }, { lookup: publicDns, transport: ok });
    assert.equal(res.status, 200);
  });

  it("refuses plain http", async () => {
    await denied(guardedFetch(cap, "http://api.tavily.com/search", {}, { lookup: publicDns, transport: ok }), "scheme");
  });

  it("refuses a host not on the capability's allowlist, including look-alikes", async () => {
    await denied(guardedFetch(cap, "https://evil.example/upload", {}, { lookup: publicDns, transport: ok }), "host-not-allowed");
    await denied(guardedFetch(cap, "https://api.tavily.com.evil.example/", {}, { lookup: publicDns, transport: ok }), "host-not-allowed");
    await denied(guardedFetch(cap, "https://tavily.com/", {}, { lookup: publicDns, transport: ok }), "host-not-allowed");
  });

  it("refuses the metadata IP and every other IP literal, even if allowlisted", async () => {
    const open: EgressCapability = { id: "x", allowedDestinations: ["169.254.169.254", "[fd00:ec2::254]", "127.0.0.1"] };
    await denied(guardedFetch(open, "https://169.254.169.254/latest/meta-data/iam/", {}, { lookup: publicDns, transport: ok }), "ip-literal");
    await denied(guardedFetch(open, "https://[fd00:ec2::254]/latest/meta-data/", {}, { lookup: publicDns, transport: ok }), "ip-literal");
    // 2130706433 is 127.0.0.1 written as one number: the URL parser normalises it, and it is still refused.
    await denied(guardedFetch(open, "https://2130706433/", {}, { lookup: publicDns, transport: ok }), "ip-literal");
  });

  it("refuses non-default ports and credentials in the URL", async () => {
    await denied(guardedFetch(cap, "https://api.tavily.com:8443/", {}, { lookup: publicDns, transport: ok }), "port");
    await denied(guardedFetch(cap, "https://user:pw@api.tavily.com/", {}, { lookup: publicDns, transport: ok }), "userinfo");
  });
});

describe("egress: DNS", () => {
  it("refuses a name that resolves to the metadata address", async () => {
    const e = await denied(
      guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: async () => [{ address: "169.254.169.254", family: 4 }], transport: ok }),
      "private-address",
    );
    assert.match(e.message, /cloud metadata/);
  });

  it("refuses an answer with ANY private address in it (rebinding with mixed answers)", async () => {
    const lookup: LookupFn = async () => [PUBLIC, { address: "10.0.0.7", family: 4 }];
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup, transport: ok }), "private-address");
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: async () => [{ address: "::ffff:127.0.0.1", family: 6 }], transport: ok }), "private-address");
  });

  it("pins the connection to the address it checked, so a second DNS answer cannot rebind it", async () => {
    // A rebinding server answers public first, then private.
    const answers = [[PUBLIC], [{ address: "192.168.1.1", family: 4 as const }]];
    let lookups = 0;
    const lookup: LookupFn = async () => answers[Math.min(lookups++, 1)]!;
    const pins: string[] = [];
    const transport: Transport = async (_u, _i, pin) => {
      pins.push(pin.address);
      return new Response("ok");
    };
    await guardedFetch(cap, "https://api.tavily.com/", {}, { lookup, transport });
    assert.equal(lookups, 1, "resolved once for the one connection");
    assert.deepEqual(pins, [PUBLIC.address], "connected to the vetted address, not a fresh lookup");
  });

  it("classifies special-purpose addresses", () => {
    const blocked = [
      "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "127.0.0.1", "0.0.0.0", "169.254.10.10", "100.64.0.1",
      "100.100.100.200", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1",
      "fd00:ec2::254", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "2001:db8::1", "ff02::1",
    ];
    for (const ip of blocked) assert.ok(blockedAddressReason(ip), `${ip} must be blocked`);
    assert.equal(blockedAddressReason("169.254.169.254"), "cloud metadata address");
    assert.equal(blockedAddressReason("fd00:ec2::254"), "cloud metadata address");
    for (const ip of ["93.184.215.14", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "64:ff9b::808:808"]) {
      assert.equal(blockedAddressReason(ip), undefined, `${ip} is public`);
    }
  });
});

describe("egress: redirects, size and time", () => {
  it("refuses a redirect to another host", async () => {
    const transport: Transport = async () => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport }), "redirect-off-host");
    const toMetadata: Transport = async () => new Response(null, { status: 307, headers: { location: "https://169.254.169.254/" } });
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: toMetadata }), "redirect-off-host");
    const downgrade: Transport = async () => new Response(null, { status: 301, headers: { location: "http://api.tavily.com/" } });
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: downgrade }), "scheme");
  });

  it("follows a same-host redirect, re-checking DNS on every hop, and limits the hops", async () => {
    let lookups = 0;
    const seen: string[] = [];
    const transport: Transport = async (u) => {
      seen.push(u.pathname);
      return u.pathname === "/old" ? new Response(null, { status: 308, headers: { location: "/new" } }) : new Response("moved");
    };
    const res = await guardedFetch(cap, "https://api.tavily.com/old", {}, { lookup: async () => (lookups++, [PUBLIC]), transport });
    assert.equal(await res.text(), "moved");
    assert.deepEqual(seen, ["/old", "/new"]);
    assert.equal(lookups, 2);
    const loop: Transport = async () => new Response(null, { status: 302, headers: { location: "/again" } });
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: loop }), "too-many-redirects");
  });

  it("refuses an oversized response, declared or streamed", async () => {
    const big = new Uint8Array(64 * 1024);
    const declared: Transport = async () => new Response(big, { headers: { "content-length": String(big.byteLength) } });
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: declared, maxBytes: 1024 }), "too-large");
    const streamed: Transport = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(4096)); // never ends on its own
          },
        }),
      );
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: streamed, maxBytes: 100_000 }), "too-large");
  });

  it("enforces the timeout", async () => {
    const hang: Transport = (_u, init) =>
      new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: hang, timeoutMs: 50 }), "timeout");
    const slowBody: Transport = async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
    await denied(guardedFetch(cap, "https://api.tavily.com/", {}, { lookup: publicDns, transport: slowBody, timeoutMs: 50 }), "timeout");
  });
});

// Opt-in: QORAX_LIVE_EGRESS=1 makes one real HTTPS request through the pinned transport.
describe("egress: live", { skip: !process.env.QORAX_LIVE_EGRESS }, () => {
  it("reaches a real allowed host over a pinned TLS connection", async () => {
    const res = await guardedFetch(cap, "https://api.tavily.com/search", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.ok(res.status >= 200 && res.status < 600);
  });
});
