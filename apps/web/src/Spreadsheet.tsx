import { useRef, useState } from "react";
import type { SpreadsheetUpload } from "./api.ts";

/** Same cap as the control API and the agent (apps/agent/src/analysis.ts). */
export const MAX_SPREADSHEET_BYTES = 1024 * 1024;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;

/**
 * One CSV or XLSX file for the task. Only the analysis agent receives it, and only inside
 * the gateway's sandbox; the presentation agent gets aggregates, never rows.
 */
export function SpreadsheetField({ value, onChange }: { value?: SpreadsheetUpload; onChange: (s: SpreadsheetUpload | undefined) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();

  async function pick(file: File | undefined) {
    setError(undefined);
    if (!file) return;
    if (!/\.(csv|xlsx)$/i.test(file.name)) return setError("Choose a .csv or .xlsx file.");
    if (file.size > MAX_SPREADSHEET_BYTES) return setError(`That file is ${kb(file.size)}; the limit is ${kb(MAX_SPREADSHEET_BYTES)}.`);
    if (file.size === 0) return setError("That file is empty.");
    onChange({ name: file.name.replace(/[^\w .()-]/g, "_").slice(0, 80), base64: toBase64(await file.arrayBuffer()), size: file.size });
  }

  return (
    <div className="field">
      <span>Spreadsheet (optional, CSV or XLSX, up to {kb(MAX_SPREADSHEET_BYTES)})</span>
      {value ? (
        <div className="sheet-chosen">
          <span>
            <strong>{value.name}</strong> <span className="muted">{value.size ? kb(value.size) : ""}</span>
          </span>
          <button
            type="button"
            className="secondary small"
            onClick={() => {
              onChange(undefined);
              if (input.current) input.current.value = "";
            }}
          >
            Remove
          </button>
        </div>
      ) : (
        <input ref={input} type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => void pick(e.target.files?.[0])} />
      )}
      <span className="muted sheet-note">Only the analysis agent receives it, inside an isolated sandbox with no network. The rest of the team sees totals and charts, never your rows.</span>
      {error && <span className="sheet-error">{error}</span>}
    </div>
  );
}
