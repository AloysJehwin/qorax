import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { generatePqcKeypair } from "@qorechain/sdk";
import { qoreNetwork, type UnifiedAccount } from "@qorax/core";
import { setWorkflowSkillSource } from "@qorax/mcp";
import { localFactory } from "./factory.ts";
import { TaskStore } from "./store.ts";

describe("Agent Factory on the control API", () => {
  it("says plainly that it needs the gateway when the gateway is down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qorax-factory-"));
    const owner = { cosmos: "qor1owner", evm: "0x1111111111111111111111111111111111111111", privateKey: `0x${"11".repeat(32)}`, pqc: generatePqcKeypair() } as unknown as UnifiedAccount;
    const routes = localFactory({ net: qoreNetwork({ QORE_NETWORK: "testnet" }), owner, gatewayUrl: "http://127.0.0.1:9", tasks: new TaskStore(join(dir, "tasks.json")), dataDir: join(dir, "factory"), bundleDir: join(dir, "bundles") });
    try {
      const res = await routes.request("/status");
      assert.equal(res.status, 500);
      assert.match(((await res.json()) as { reason: string }).reason, /needs the gateway at http:\/\/127\.0\.0\.1:9/);
      const tryIt = await routes.request("/propose", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ need: "compare subscription prices" }) });
      assert.equal(tryIt.status, 500);
    } finally {
      setWorkflowSkillSource(undefined);
    }
  });
});
