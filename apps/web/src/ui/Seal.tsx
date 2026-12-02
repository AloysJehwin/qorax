/**
 * The seal: Qorax's signature mark. A wax seal whose face is a small 2-D lattice (the
 * structure ML-DSA's security rests on). It marks everything that is signed and checked:
 * the brand, the PqBadge, sealed decisions, the mandate's signature line, empty states.
 */
const B1 = [5, 1.5] as const;
const B2 = [1.8, 5] as const;
const STEPS = [-1, 0, 1] as const;
const point = (i: number, j: number) => [16 + i * B1[0] + j * B2[0], 16 + i * B1[1] + j * B2[1]] as const;

export function Seal({ size = 32, title, className, filled = false }: { size?: number; title?: string; className?: string; filled?: boolean }) {
  const rows = STEPS.map((j) => STEPS.map((i) => point(i, j)));
  const cols = STEPS.map((i) => STEPS.map((j) => point(i, j)));
  const line = (pts: readonly (readonly [number, number])[]) => pts.map(([x, y], k) => `${k ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  return (
    <svg
      className={`seal${className ? ` ${className}` : ""}`}
      viewBox="0 0 32 32"
      width={size}
      height={size}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {filled && <circle cx="16" cy="16" r="15" fill="var(--wax-deep)" opacity="0.9" />}
      <circle cx="16" cy="16" r="14.6" fill="none" stroke="currentColor" strokeWidth="1.1" opacity="0.95" />
      <circle cx="16" cy="16" r="12.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="0.9 2.1" opacity="0.5" />
      <g stroke="currentColor" strokeWidth="0.7" opacity="0.38" fill="none">
        {rows.map((r, k) => (
          <path key={`r${k}`} d={line(r)} />
        ))}
        {cols.map((c, k) => (
          <path key={`c${k}`} d={line(c)} />
        ))}
      </g>
      <g fill="currentColor">
        {rows.flat().map(([x, y]) => (
          <circle key={`${x}-${y}`} cx={x} cy={y} r={x === 16 && y === 16 ? 1.7 : 1.05} />
        ))}
      </g>
    </svg>
  );
}

/** The Qorax mark: the seal in blush with a wax ground. */
export function QoraxMark({ size = 26 }: { size?: number }) {
  return <Seal size={size} className="qx-mark" filled />;
}
