/**
 * The template generator: hand-written, pure-compute Python tools the factory can propose
 * without a model. Used when the gateway has no Anthropic key. Everything it produces is
 * labelled "template-generated" in the proposal and in the bundle (generator.kind).
 */
import type { JsonSchema } from "./schema.ts";
import type { ToolTest } from "./types.ts";

export interface ToolTemplate {
  /** Template name, recorded in bundle.generator.name. */
  name: string;
  capabilityId: string;
  title: string;
  description: string;
  /** Words in a need that point at this template. */
  keywords: string[];
  priceQor: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  code: string;
  tests: ToolTest[];
  docs: string;
  skill: string;
}

const pricingCode = `"""Compare subscription prices on one basis: the monthly and annual total for a team."""
import math


def monthly_cost(item, seats):
    price = float(item["price"])
    if price < 0 or not math.isfinite(price):
        raise ValueError("price must be a finite, non-negative number")
    period = item.get("period", "month")
    if period == "year":
        price = price / 12
    elif period != "month":
        raise ValueError("period must be month or year")
    if item.get("perSeat", True):
        price = price * seats
    return price


def run(input):
    items = input["items"]
    seats = int(input.get("seats", 1))
    if seats < 1:
        raise ValueError("seats must be at least 1")
    if not items:
        raise ValueError("give at least one item")
    rows = []
    for item in items:
        monthly = monthly_cost(item, seats)
        rows.append({"name": str(item["name"]), "monthlyTotal": round(monthly, 2), "annualTotal": round(monthly * 12, 2)})
    rows.sort(key=lambda r: (r["monthlyTotal"], r["name"]))
    for i, row in enumerate(rows):
        row["rank"] = i + 1
    totals = [r["monthlyTotal"] for r in rows]
    n = len(totals)
    mid = n // 2
    median = totals[mid] if n % 2 else (totals[mid - 1] + totals[mid]) / 2
    low = rows[0]["monthlyTotal"]
    spread = 0.0 if low == 0 else (rows[-1]["monthlyTotal"] - low) / low * 100
    return {
        "seats": seats,
        "rows": rows,
        "cheapest": rows[0]["name"],
        "priciest": rows[-1]["name"],
        "medianMonthly": round(median, 2),
        "spreadPercent": round(spread, 1),
    }
`;

const unitCode = `"""Convert measurements to one unit. Every value must be in the same family: length, mass, data or time."""

FACTORS = {
    "length": {"mm": 0.001, "cm": 0.01, "m": 1.0, "km": 1000.0, "in": 0.0254, "ft": 0.3048, "yd": 0.9144, "mi": 1609.344},
    "mass": {"mg": 0.001, "g": 1.0, "kg": 1000.0, "oz": 28.349523125, "lb": 453.59237},
    "data": {"B": 1.0, "KB": 1000.0, "MB": 1e6, "GB": 1e9, "TB": 1e12, "KiB": 1024.0, "MiB": 1048576.0, "GiB": 1073741824.0},
    "time": {"ms": 0.001, "s": 1.0, "min": 60.0, "h": 3600.0, "day": 86400.0},
}


def family_of(unit):
    for name, units in FACTORS.items():
        if unit in units:
            return name
    raise ValueError("unknown unit: " + str(unit))


def run(input):
    target = input["target"]
    family = family_of(target)
    digits = int(input.get("digits", 6))
    values = []
    total = 0.0
    for v in input["values"]:
        unit = v["unit"]
        if family_of(unit) != family:
            raise ValueError("cannot convert " + unit + " to " + target)
        value = float(v["value"]) * FACTORS[family][unit] / FACTORS[family][target]
        total += value
        values.append({"value": round(value, digits), "from": str(v["value"]) + " " + unit})
    return {"target": target, "family": family, "values": values, "total": round(total, digits)}
`;

const tableCode = `"""Summarise a table: a profile of every column and, optionally, totals per group."""
import statistics


def is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def run(input):
    columns = input["columns"]
    rows = input["rows"]
    if len(set(columns)) != len(columns):
        raise ValueError("column names must be unique")
    for r in rows:
        if len(r) != len(columns):
            raise ValueError("every row needs one cell per column")
    profile = []
    for i, name in enumerate(columns):
        cells = [r[i] for r in rows if r[i] is not None and r[i] != ""]
        nums = [c for c in cells if is_number(c)]
        entry = {"name": name, "nonEmpty": len(cells), "distinct": len(set(str(c) for c in cells))}
        if cells and len(nums) == len(cells):
            entry["type"] = "number"
            entry["min"] = min(nums)
            entry["max"] = max(nums)
            entry["mean"] = round(statistics.fmean(nums), 4)
        else:
            entry["type"] = "text"
        profile.append(entry)
    result = {"rowCount": len(rows), "columns": profile}
    group_by = input.get("groupBy")
    if group_by is not None:
        metric = input.get("metric")
        if group_by not in columns or metric not in columns:
            raise ValueError("groupBy and metric must be column names")
        gi = columns.index(group_by)
        mi = columns.index(metric)
        groups = {}
        for r in rows:
            if not is_number(r[mi]):
                continue
            key = str(r[gi])
            g = groups.setdefault(key, {"key": key, "count": 0, "sum": 0.0})
            g["count"] += 1
            g["sum"] += r[mi]
        ordered = sorted(groups.values(), key=lambda x: (-x["sum"], x["key"]))
        result["groups"] = [
            {"key": g["key"], "count": g["count"], "sum": round(g["sum"], 4), "mean": round(g["sum"] / g["count"], 4)}
            for g in ordered[:50]
        ]
    return result
`;

export const TEMPLATES: ToolTemplate[] = [
  {
    name: "pricing-comparison",
    capabilityId: "gen.pricing-compare",
    title: "Pricing comparison",
    description: "Puts subscription prices on one basis (monthly and annual total for a team of N seats), ranks them and reports the median and spread. Pure computation: no network.",
    keywords: ["price", "pricing", "prices", "plan", "plans", "subscription", "cost", "costs", "cheapest", "seat", "seats", "compare", "comparison", "vendor", "tier"],
    priceQor: "0.05",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, maxLength: 80 },
              price: { type: "number", minimum: 0 },
              period: { type: "string", enum: ["month", "year"] },
              perSeat: { type: "boolean", description: "Price is per seat (default true)" },
            },
            required: ["name", "price"],
            additionalProperties: false,
          },
        },
        seats: { type: "integer", minimum: 1, maximum: 100000 },
      },
      required: ["items"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        seats: { type: "integer" },
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, monthlyTotal: { type: "number" }, annualTotal: { type: "number" }, rank: { type: "integer" } },
            required: ["name", "monthlyTotal", "annualTotal", "rank"],
          },
        },
        cheapest: { type: "string" },
        priciest: { type: "string" },
        medianMonthly: { type: "number" },
        spreadPercent: { type: "number" },
      },
      required: ["seats", "rows", "cheapest", "priciest", "medianMonthly", "spreadPercent"],
    },
    code: pricingCode,
    tests: [
      {
        name: "per-seat monthly and yearly plans, 5 seats",
        input: {
          items: [
            { name: "Notion", price: 10, period: "month" },
            { name: "Asana", price: 120, period: "year" },
            { name: "ClickUp", price: 7, period: "month" },
          ],
          seats: 5,
        },
        expect: {
          seats: 5,
          cheapest: "ClickUp",
          priciest: "Notion",
          medianMonthly: 50,
          spreadPercent: 42.9,
          rows: [
            { name: "ClickUp", monthlyTotal: 35, annualTotal: 420, rank: 1 },
            { name: "Asana", monthlyTotal: 50, annualTotal: 600, rank: 2 },
            { name: "Notion", monthlyTotal: 50, annualTotal: 600, rank: 3 },
          ],
        },
      },
      {
        name: "a flat price is not multiplied by seats",
        input: { items: [{ name: "Flat", price: 99, period: "month", perSeat: false }, { name: "Seat", price: 20 }], seats: 3 },
        expect: { cheapest: "Seat", priciest: "Flat", medianMonthly: 79.5, spreadPercent: 65 },
      },
      { name: "a negative price is refused", input: { items: [{ name: "Bad", price: -1 }] }, expectError: true },
      { name: "an unknown billing period is refused", input: { items: [{ name: "Weekly", price: 5, period: "week" }] }, expectError: true },
    ],
    docs: [
      "# gen.pricing-compare",
      "",
      "Compares subscription prices on one basis. Give each plan's price, whether it is billed per month or per year,",
      "and whether it is per seat; give the team size. The tool returns each plan's monthly and annual total for that",
      "team, ranked from cheapest, plus the median monthly total and the spread between the cheapest and the priciest.",
      "",
      "It is pure computation: it runs in a sandbox with no network and no secrets, and sees only the input you send.",
    ].join("\n"),
    skill: [
      "Use gen.pricing-compare after collecting competitors' list prices (for example from research.competitors) to",
      "put them on one basis before recommending a price. Send { items: [{ name, price, period: month|year, perSeat }], seats }.",
      "Prices you could not find should be left out, not guessed.",
    ].join("\n"),
  },
  {
    name: "unit-normalisation",
    capabilityId: "gen.unit-normalize",
    title: "Unit normalisation",
    description: "Converts lengths, masses, data sizes or durations to one target unit and totals them. Pure computation: no network.",
    keywords: ["unit", "units", "convert", "conversion", "normalise", "normalize", "normalisation", "normalization", "measure", "measurement", "length", "mass", "weight", "bytes", "duration"],
    priceQor: "0.02",
    inputSchema: {
      type: "object",
      properties: {
        values: {
          type: "array",
          minItems: 1,
          maxItems: 200,
          items: {
            type: "object",
            properties: { value: { type: "number" }, unit: { type: "string", minLength: 1, maxLength: 8 } },
            required: ["value", "unit"],
            additionalProperties: false,
          },
        },
        target: { type: "string", minLength: 1, maxLength: 8 },
        digits: { type: "integer", minimum: 0, maximum: 12 },
      },
      required: ["values", "target"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        family: { type: "string", enum: ["length", "mass", "data", "time"] },
        values: { type: "array", items: { type: "object", properties: { value: { type: "number" }, from: { type: "string" } }, required: ["value", "from"] } },
        total: { type: "number" },
      },
      required: ["target", "family", "values", "total"],
    },
    code: unitCode,
    tests: [
      {
        name: "lengths to metres",
        input: { values: [{ value: 1, unit: "km" }, { value: 500, unit: "m" }, { value: 12, unit: "in" }], target: "m", digits: 4 },
        expect: { target: "m", family: "length", total: 1500.3048, values: [{ value: 1000, from: "1 km" }, { value: 500, from: "500 m" }, { value: 0.3048, from: "12 in" }] },
      },
      { name: "binary data sizes", input: { values: [{ value: 1, unit: "GiB" }, { value: 512, unit: "MiB" }], target: "MiB" }, expect: { family: "data", total: 1536 } },
      { name: "mixing families is refused", input: { values: [{ value: 1, unit: "kg" }], target: "m" }, expectError: true },
      { name: "an unknown unit is refused", input: { values: [{ value: 1, unit: "parsec" }], target: "m" }, expectError: true },
    ],
    docs: [
      "# gen.unit-normalize",
      "",
      "Converts a list of measurements to one unit and adds them up. Supported families: length (mm, cm, m, km, in, ft, yd, mi),",
      "mass (mg, g, kg, oz, lb), data (B, KB, MB, GB, TB, KiB, MiB, GiB) and time (ms, s, min, h, day). Mixing families is refused.",
      "",
      "Pure computation in a sandbox with no network and no secrets.",
    ].join("\n"),
    skill: "Use gen.unit-normalize when figures arrive in mixed units. Send { values: [{ value, unit }], target, digits? } and quote the converted values, not your own arithmetic.",
  },
  {
    name: "table-summary",
    capabilityId: "gen.table-summary",
    title: "Table summary",
    description: "Profiles a small table (type, non-empty count, distinct values, min, max and mean per column) and totals a metric per group. Pure computation: no network.",
    keywords: ["table", "tables", "summary", "summarise", "summarize", "stats", "statistics", "column", "columns", "rows", "spreadsheet", "csv", "group", "aggregate", "profile"],
    priceQor: "0.05",
    inputSchema: {
      type: "object",
      properties: {
        columns: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", minLength: 1, maxLength: 80 } },
        rows: { type: "array", maxItems: 5000, items: { type: "array", items: { type: ["string", "number", "boolean", "null"] } } },
        groupBy: { type: "string" },
        metric: { type: "string" },
      },
      required: ["columns", "rows"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: {
        rowCount: { type: "integer" },
        columns: { type: "array", items: { type: "object", properties: { name: { type: "string" }, type: { type: "string", enum: ["number", "text"] } }, required: ["name", "type"] } },
        groups: { type: "array", maxItems: 50, items: { type: "object", properties: { key: { type: "string" }, count: { type: "integer" }, sum: { type: "number" }, mean: { type: "number" } } } },
      },
      required: ["rowCount", "columns"],
    },
    code: tableCode,
    tests: [
      {
        name: "profile and revenue per region",
        input: {
          columns: ["region", "revenue", "rep"],
          rows: [["EU", 100, "a"], ["US", 250, "b"], ["EU", 50, "c"], ["US", null, "d"]],
          groupBy: "region",
          metric: "revenue",
        },
        expect: {
          rowCount: 4,
          columns: [
            { name: "region", nonEmpty: 4, distinct: 2, type: "text" },
            { name: "revenue", nonEmpty: 3, distinct: 3, type: "number", min: 50, max: 250, mean: 133.3333 },
            { name: "rep", nonEmpty: 4, distinct: 4, type: "text" },
          ],
          groups: [
            { key: "US", count: 1, sum: 250, mean: 250 },
            { key: "EU", count: 2, sum: 150, mean: 75 },
          ],
        },
      },
      { name: "numbers only, no grouping", input: { columns: ["x"], rows: [[1], [2], [3]] }, expect: { rowCount: 3, columns: [{ name: "x", type: "number", min: 1, max: 3, mean: 2 }] } },
      { name: "a ragged row is refused", input: { columns: ["a", "b"], rows: [["only one"]] }, expectError: true },
    ],
    docs: [
      "# gen.table-summary",
      "",
      "Profiles a table given as column names and rows: for each column its type, how many cells are filled, how many distinct",
      "values it has and, for numeric columns, min, max and mean. With groupBy and metric it also sums the metric per group",
      "(largest first, at most 50 groups). It returns statistics, never the rows themselves.",
      "",
      "Pure computation in a sandbox with no network and no secrets.",
    ].join("\n"),
    skill: "Use gen.table-summary for a quick profile of tabular data you already hold (at most 5,000 rows). For spreadsheets and charts use data.analyze instead.",
  },
];

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);

/** The template that best fits a need, with its score (matched keywords), or undefined. */
export function pickTemplate(need: string): { template: ToolTemplate; score: number } | undefined {
  const w = new Set(words(need));
  let best: { template: ToolTemplate; score: number } | undefined;
  for (const t of TEMPLATES) {
    const score = t.keywords.filter((k) => w.has(k)).length;
    if (score > 0 && (!best || score > best.score)) best = { template: t, score };
  }
  return best;
}

export const templateById = (capabilityId: string) => TEMPLATES.find((t) => t.capabilityId === capabilityId);
