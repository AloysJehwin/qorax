/**
 * The live watch session (POST /api/guardian/sessions), kept outside React so it survives a
 * change of screen: Live subscribes with useGuardianSession(). One session per page.
 */
import { useSyncExternalStore } from "react";
import { BackendMissing } from "./backend.ts";
import type { GuardianApi, GuardianEvent } from "./guardianApi.ts";

export interface SessionState {
  status: "idle" | "starting" | "running" | "stopping" | "done" | "failed";
  events: GuardianEvent[];
  startedAt?: number;
  error?: string;
  /** The runner is not deployed on this backend (404 or unreachable). */
  missing?: boolean;
  params?: { vault?: string; minutes: number; tickSeconds: number };
}

const MAX_EVENTS = 2000;
let state: SessionState = { status: "idle", events: [] };
let abort: AbortController | undefined;
const listeners = new Set<() => void>();
const set = (patch: Partial<SessionState>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};

export const session = {
  get: () => state,
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  async start(api: GuardianApi, params: { vault?: string; minutes: number; tickSeconds: number }) {
    if (state.status === "starting" || state.status === "running") return;
    abort = new AbortController();
    set({ status: "starting", events: [], startedAt: Date.now(), error: undefined, missing: false, params });
    try {
      await api.startSession(
        params,
        (e) => {
          const events = state.events.length >= MAX_EVENTS ? [...state.events.slice(-MAX_EVENTS + 1), e] : [...state.events, e];
          set({ events, status: e.type === "done" ? "done" : e.type === "error" && e.fatal === true ? "failed" : state.status === "stopping" ? "stopping" : "running" });
        },
        abort.signal,
      );
      if (state.status !== "failed") set({ status: "done" });
    } catch (e) {
      if ((e as Error)?.name === "AbortError") set({ status: "done" });
      else set({ status: "failed", error: e instanceof Error ? e.message : String(e), missing: e instanceof BackendMissing });
    } finally {
      abort = undefined;
    }
  },
  async stop(api: GuardianApi) {
    if (state.status !== "running" && state.status !== "starting") return;
    set({ status: "stopping" });
    try {
      await api.stopSession();
    } catch {
      // the stream is closed below either way
    }
    // Give the runner a moment to send its sealed report and "done", then close our side.
    setTimeout(() => abort?.abort(), 8000);
  },
  clear() {
    if (state.status === "running" || state.status === "starting") return;
    set({ status: "idle", events: [], error: undefined, missing: false });
  },
};

export function useGuardianSession(): SessionState {
  return useSyncExternalStore(session.subscribe, session.get);
}
