/**
 * Operator tool, run by hand once (Qorax never runs it on its own): prepares a Vercel
 * Sandbox snapshot that already has the analysis libraries, so each data.analyze run can
 * start deny-all straight away instead of installing from PyPI first.
 *
 *   VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... \
 *     pnpm --filter @qorax/sandbox exec node --import tsx scripts/vercel-snapshot.ts
 *
 * It creates one sandbox (counted against the team's Sandbox usage) and one snapshot
 * (snapshot storage), and prints the setting to add: QORAX_VERCEL_SANDBOX_SNAPSHOT.
 * The snapshot holds only public packages, installed from the hash-checked lock: no task
 * data and no secrets ever enter it.
 */
import { Sandbox } from "@vercel/sandbox";
import { REQUIREMENTS_LOCK } from "../src/requirements.ts";
import { BOOTSTRAP_HOSTS, BOOTSTRAP_IMAGE, vercelCredentialsFromEnv } from "../src/vercel.ts";

const creds = vercelCredentialsFromEnv(process.env) ?? {};
const sbx = await Sandbox.create({
  ...creds,
  image: BOOTSTRAP_IMAGE,
  networkPolicy: { allow: BOOTSTRAP_HOSTS },
  persistent: false,
  resources: { vcpus: 2 },
  timeout: 10 * 60_000,
  tags: { app: "qorax", role: "sandbox-snapshot" },
});
try {
  await sbx.writeFiles([{ path: "/tmp/qorax-requirements.txt", content: REQUIREMENTS_LOCK }]);
  const install = await sbx.runCommand({
    cmd: "/bin/sh",
    args: ["-c", "python3 -m venv /opt/qorax-py && /opt/qorax-py/bin/pip install -q --disable-pip-version-check --no-cache-dir --require-hashes --only-binary=:all: --no-deps -r /tmp/qorax-requirements.txt && chmod -R a+rX /opt/qorax-py && rm /tmp/qorax-requirements.txt"],
    sudo: true,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  if (install.exitCode !== 0) throw new Error(`install failed (exit ${install.exitCode})`);
  const check = await sbx.runCommand("/opt/qorax-py/bin/python", ["-c", "import pandas, openpyxl, matplotlib; print('libraries ok', pandas.__version__)"]);
  console.log((await check.stdout()).trim());
  await sbx.update({ networkPolicy: "deny-all" });
  // No expiry: the snapshot is the reusable base image for every run.
  const snap = await sbx.snapshot({ expiration: 0 });
  console.log(`\nAdd to the environment of the process that runs data.analyze:\nQORAX_VERCEL_SANDBOX_SNAPSHOT=${snap.snapshotId}`);
} catch (e) {
  await sbx.stop().catch(() => undefined);
  throw e;
}
