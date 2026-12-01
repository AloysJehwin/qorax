/**
 * The Sentinel report for the Security Center and the Developer Console: GET /api/sentinel on
 * the control API or the hosted function. One request is shared by both screens.
 */
import { useCallback, useEffect, useState } from "react";
import type { SentinelReport } from "../../sentinel/src/types.ts";
import { ApiError, CONTROL_URL, accessCode } from "./api.ts";

export type { SentinelReport };
export type Report = SentinelReport & { cache?: { hit: boolean; ageMs: number } };

let shared: { at: number; promise: Promise<Report> } | undefined;

async function fetchReport(fresh: boolean): Promise<Report> {
  const res = await fetch(`${CONTROL_URL}/api/sentinel${fresh ? "?fresh=1" : ""}`);
  const body = (await res.json().catch(() => ({}))) as Report & { reason?: string };
  if (!res.ok) throw new ApiError(body.reason ?? `HTTP ${res.status}`);
  return body;
}

/** The latest report; `refresh(true)` asks the backend to rescan (it limits how often). */
export function useSentinel() {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const refresh = useCallback((fresh = false) => {
    if (fresh || !shared || Date.now() - shared.at > 60_000) shared = { at: Date.now(), promise: fetchReport(fresh) };
    setLoading(true);
    setError(undefined);
    shared.promise
      .then(setReport)
      .catch((e: unknown) => {
        shared = undefined;
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => refresh(false), [refresh]);
  return { report, error, loading, refresh };
}

/** POST /api/security/revoke-grant (behind the access code on the hosted console). */
export async function revokeGrant(grantHash: string): Promise<{ url: string; windowUrl?: string }> {
  const code = accessCode.get();
  const res = await fetch(`${CONTROL_URL}/api/security/revoke-grant`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(code ? { "x-qorax-access": code } : {}) },
    body: JSON.stringify({ grantHash }),
  });
  const body = (await res.json().catch(() => ({}))) as { url?: string; windowUrl?: string; reason?: string };
  if (!res.ok || !body.url) throw new ApiError(body.reason ?? `HTTP ${res.status}`);
  return { url: body.url, windowUrl: body.windowUrl };
}

export const weiToQor = (wei: string) => Number(BigInt(wei) / 1_000_000_000_000n) / 1e6;
export const ago = (unix: number) => {
  const s = Math.round(Date.now() / 1000 - unix);
  const abs = Math.abs(s);
  const txt = abs < 90 ? `${abs} s` : abs < 5400 ? `${Math.round(abs / 60)} min` : abs < 172800 ? `${Math.round(abs / 3600)} h` : `${Math.round(abs / 86400)} d`;
  return s >= 0 ? `${txt} ago` : `in ${txt}`;
};
