/**
 * The Python program data.analyze runs inside the sandbox (as /code/main.py). It reads
 * /in/job.json and the spreadsheet, and writes /out/result.json plus up to three charts.
 *
 * The import allowlist, the blocked names and the raw-row filter below are policy
 * guardrails for analyst code, not the security boundary: the sandbox is (no network, no
 * secrets, fresh environment, capped outputs). The host re-validates everything this
 * program writes.
 */
export const ANALYZE_PY = String.raw`
import ast, builtins, json, math, os, shutil, sys

IN = os.environ.get("QORAX_IN", "/in")
OUT = os.environ.get("QORAX_OUT", "/out")
MAX_ROWS = 200000
MAX_COLS = 200
SAMPLE_ROWS = 5
MAX_TABLE_ROWS = 50
MAX_TABLES = 10
MAX_TABLE_COLS = 50
MAX_CHARTS = 3
MAX_CHART_BYTES = 512 * 1024
MAX_CELL = 200
MAX_SUMMARY_COLS = 50
MAX_RESULT_BYTES = 32 * 1024
NUMERIC_OPS = {"sum", "mean", "median", "min", "max", "std"}
COUNT_OPS = {"count", "nunique"}

ALLOWED_IMPORTS = {
    "math", "statistics", "datetime", "decimal", "fractions", "collections", "itertools",
    "functools", "operator", "re", "json", "string", "textwrap", "typing", "dataclasses",
    "calendar", "random", "bisect", "heapq", "numpy", "pandas", "matplotlib",
}
BLOCKED_NAMES = {
    "open", "exec", "eval", "compile", "__import__", "globals", "locals", "vars", "getattr",
    "setattr", "delattr", "input", "breakpoint", "help", "exit", "quit", "memoryview",
}
BLOCKED_ATTRS = {
    "to_csv", "to_excel", "to_pickle", "to_parquet", "to_feather", "to_hdf", "to_sql", "to_json",
    "to_html", "to_latex", "to_xml", "to_clipboard", "to_stata", "to_orc", "savefig", "tofile",
    "fromfile", "load", "save", "savez", "savez_compressed", "savetxt", "loadtxt", "genfromtxt",
    "memmap", "open", "system", "popen",
}
SAFE_BUILTINS = [
    "abs", "all", "any", "bool", "dict", "divmod", "enumerate", "filter", "float", "format",
    "frozenset", "int", "isinstance", "issubclass", "iter", "len", "list", "map", "max", "min",
    "next", "pow", "print", "range", "repr", "reversed", "round", "set", "slice", "sorted", "str",
    "sum", "tuple", "zip", "type", "hash", "chr", "ord", "hex", "oct", "bin", "callable",
    "ValueError", "TypeError", "KeyError", "IndexError", "ZeroDivisionError", "Exception",
    "ArithmeticError", "AssertionError", "RuntimeError", "StopIteration", "NotImplementedError",
    "True", "False", "None",
]

notes = []
charts = []


def write_result(obj):
    with open(os.path.join(OUT, "result.json"), "w", encoding="utf-8") as f:
        json.dump(obj, f, allow_nan=False, separators=(",", ":"))


def fail(msg):
    write_result({"ok": False, "error": str(msg)[:500]})
    sys.exit(0)


def check_code(src):
    try:
        tree = ast.parse(src, filename="<analysis>")
    except SyntaxError as e:
        fail("analysis code has a syntax error on line %s: %s" % (e.lineno, e.msg))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name.split(".")[0] not in ALLOWED_IMPORTS:
                    fail("import of %r is not allowed" % a.name)
        elif isinstance(node, ast.ImportFrom):
            if node.level or not node.module or node.module.split(".")[0] not in ALLOWED_IMPORTS:
                fail("import from %r is not allowed" % (node.module or "."))
        elif isinstance(node, ast.Name):
            if node.id in BLOCKED_NAMES or node.id.startswith("__"):
                fail("name %r is not allowed" % node.id)
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("_") or node.attr.startswith("read_") or node.attr in BLOCKED_ATTRS:
                fail("attribute %r is not allowed" % node.attr)
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            fail("global/nonlocal is not allowed")
    return tree


def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
    if level or name.split(".")[0] not in ALLOWED_IMPORTS:
        raise ImportError("import of %r is not allowed" % name)
    return builtins.__import__(name, globals, locals, fromlist, level)


def prepare_matplotlib():
    cache = os.environ.get("QORAX_MPL_CACHE")
    target = os.environ.get("MPLCONFIGDIR", "/tmp/mpl")
    if cache and os.path.isdir(cache) and not os.path.exists(target):
        try:
            shutil.copytree(cache, target)
        except Exception:
            pass
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    return plt


def main():
    with open(os.path.join(IN, "job.json"), encoding="utf-8") as f:
        job = json.load(f)
    import numpy as np
    import pandas as pd
    plt = prepare_matplotlib()

    def cell(v):
        if v is None:
            return None
        if isinstance(v, (bool, np.bool_)):
            return bool(v)
        if isinstance(v, (int, np.integer)):
            i = int(v)
            return i if abs(i) < 2 ** 53 else str(i)
        if isinstance(v, (float, np.floating)):
            x = float(v)
            return x if math.isfinite(x) else None
        try:
            if pd.isna(v):
                return None
        except (TypeError, ValueError):
            pass
        if hasattr(v, "isoformat"):
            return v.isoformat()[:MAX_CELL]
        return str(v)[:MAX_CELL]

    # Load the spreadsheet.
    path = os.path.join(IN, job["file"])
    fmt = job["format"]
    sheet = None
    try:
        if fmt == "csv":
            df = pd.read_csv(path, nrows=MAX_ROWS + 1, sep=job.get("delimiter") or ",", encoding="utf-8-sig")
        else:
            import openpyxl
            names = openpyxl.load_workbook(path, read_only=True).sheetnames
            sheet = job.get("sheet") or names[0]
            if sheet not in names:
                fail("sheet %r not found; sheets: %s" % (sheet, ", ".join(names[:20])))
            df = pd.read_excel(path, sheet_name=sheet, engine="openpyxl", nrows=MAX_ROWS + 1)
    except SystemExit:
        raise
    except Exception as e:
        fail("could not read the spreadsheet: %s: %s" % (type(e).__name__, str(e)[:200]))

    truncated = len(df) > MAX_ROWS
    if truncated:
        df = df.head(MAX_ROWS)
        notes.append("only the first %d rows were analysed" % MAX_ROWS)
    if df.shape[1] > MAX_COLS:
        df = df.iloc[:, :MAX_COLS]
        notes.append("only the first %d columns were analysed" % MAX_COLS)
    df.columns = [str(c)[:MAX_CELL] for c in df.columns]
    input_cols = list(df.columns)

    # Raw-row filter: output rows equal to an input row (on the same columns) count against the sample budget.
    raw_budget = [SAMPLE_ROWS]
    withheld = [0]
    row_sets = {}

    def key_of(values):
        return tuple(json.dumps(cell(v), sort_keys=True) for v in values)

    def filter_rows(columns, rows):
        if not columns or not set(columns) <= set(input_cols) or len(set(columns)) != len(columns):
            return rows
        k = tuple(columns)
        if k not in row_sets:
            row_sets[k] = set(key_of(r) for r in df[list(columns)].itertuples(index=False, name=None))
        keep = []
        for r in rows:
            if tuple(json.dumps(v, sort_keys=True) for v in r) in row_sets[k]:
                if raw_budget[0] > 0:
                    raw_budget[0] -= 1
                    keep.append(r)
                else:
                    withheld[0] += 1
            else:
                keep.append(r)
        return keep

    def table(name, frame):
        if isinstance(frame, pd.Series):
            frame = frame.to_frame()
        if not isinstance(frame, pd.DataFrame):
            fail("table %r must be a pandas DataFrame or Series" % name)
        if not isinstance(frame.index, pd.RangeIndex):
            frame = frame.reset_index()
        frame = frame.iloc[:, :MAX_TABLE_COLS]
        columns = [str(c)[:MAX_CELL] for c in frame.columns]
        total = len(frame)
        rows = [[cell(v) for v in r] for r in frame.head(MAX_TABLE_ROWS).itertuples(index=False, name=None)]
        if total > MAX_TABLE_ROWS:
            notes.append("table %r cut to %d of %d rows" % (str(name)[:80], MAX_TABLE_ROWS, total))
        return {"name": str(name)[:80], "columns": columns, "rows": filter_rows(columns, rows)}

    def save_chart(fig, name="chart"):
        if len(charts) >= MAX_CHARTS:
            raise ValueError("at most %d charts" % MAX_CHARTS)
        fname = "chart-%d.png" % (len(charts) + 1)
        target = os.path.join(OUT, fname)
        fig.savefig(target, format="png", dpi=100)
        plt.close(fig)
        if os.path.getsize(target) > MAX_CHART_BYTES:
            os.remove(target)
            raise ValueError("chart %r is larger than %d bytes" % (name, MAX_CHART_BYTES))
        charts.append({"name": str(name)[:80], "file": fname})

    def numeric(col):
        s = df[col]
        if pd.api.types.is_bool_dtype(s):
            return s.astype(int)
        if pd.api.types.is_numeric_dtype(s):
            return s
        conv = pd.to_numeric(s, errors="coerce")
        if conv.notna().sum() == 0:
            fail("column %r has no numeric values" % col)
        dropped = int(s.notna().sum() - conv.notna().sum())
        if dropped:
            notes.append("%d non-numeric value(s) in %r were ignored" % (dropped, col))
        return conv

    # Profile.
    columns = []
    for c in input_cols:
        s = df[c]
        try:
            distinct = int(s.nunique(dropna=True))
        except TypeError:
            distinct = None
        columns.append({"name": c, "dtype": str(s.dtype)[:40], "nonNull": int(s.notna().sum()), "nulls": int(s.isna().sum()), "distinct": distinct})
    summary = {}
    for c in input_cols:
        s = df[c]
        if len(summary) >= MAX_SUMMARY_COLS:
            break
        if pd.api.types.is_numeric_dtype(s) and not pd.api.types.is_bool_dtype(s):
            d = s.describe()
            summary[c] = {k: cell(d.get(src)) for k, src in (("count", "count"), ("mean", "mean"), ("std", "std"), ("min", "min"), ("p25", "25%"), ("median", "50%"), ("p75", "75%"), ("max", "max"))}
    sample = {"columns": input_cols[:MAX_TABLE_COLS], "rows": [[cell(v) for v in r[:MAX_TABLE_COLS]] for r in df.head(SAMPLE_ROWS).itertuples(index=False, name=None)]}
    raw_budget[0] = 0  # the sample above used the whole raw-row budget

    tables = []
    result = None
    mode = job["mode"]
    if mode == "spec":
        spec = job.get("spec") or {}
        for c in (spec.get("columns") or []) + (spec.get("groupBy") or []) + [m["column"] for m in (spec.get("metrics") or [])]:
            if c not in input_cols:
                fail("column %r not found; columns: %s" % (c, ", ".join(input_cols[:30])))
        if spec.get("columns"):
            df = df[list(dict.fromkeys(spec["columns"] + (spec.get("groupBy") or []) + [m["column"] for m in (spec.get("metrics") or [])]))]
        metrics = spec.get("metrics") or []
        group_by = spec.get("groupBy") or []
        if metrics:
            work = pd.DataFrame(index=df.index)
            for g in group_by:
                work[g] = df[g]
            agg = {}
            for m in metrics:
                op = m["op"]
                label = m.get("as") or "%s_%s" % (op, m["column"])
                src = "__v%d" % len(agg)
                work[src] = numeric(m["column"]) if op in NUMERIC_OPS else df[m["column"]]
                agg[label] = pd.NamedAgg(column=src, aggfunc=op)
            if group_by:
                out = work.groupby(group_by, dropna=False).agg(**agg).reset_index()
            else:
                out = pd.DataFrame([{label: work[a.column].agg(a.aggfunc) for label, a in agg.items()}])
            sort = spec.get("sort") or ({"by": next(iter(agg)), "descending": True} if group_by else None)
            if sort:
                if sort["by"] not in out.columns:
                    fail("cannot sort by %r" % sort["by"])
                out = out.sort_values(sort["by"], ascending=not sort.get("descending", True), kind="stable")
            limit = min(int(spec.get("limit") or 20), MAX_TABLE_ROWS)
            name = ("by " + ", ".join(group_by)) if group_by else "totals"
            tables.append(table(name, out.head(limit).reset_index(drop=True)))
            chart = spec.get("chart")
            if chart:
                x = chart.get("x") or (group_by[0] if group_by else None)
                y = chart.get("y") or next(iter(agg))
                if x is None or x not in out.columns or y not in out.columns:
                    fail("chart needs x and y from the metrics table")
                top = out.head(limit)
                fig, ax = plt.subplots(figsize=(8, 4.5), dpi=100)
                if chart.get("type", "bar") == "line":
                    ax.plot(top[x].astype(str), top[y], marker="o")
                else:
                    ax.bar(top[x].astype(str), top[y])
                ax.set_title(str(chart.get("title") or "%s by %s" % (y, x))[:100])
                ax.set_xlabel(str(x)[:60])
                ax.set_ylabel(str(y)[:60])
                ax.tick_params(axis="x", labelrotation=30)
                fig.tight_layout()
                save_chart(fig, chart.get("title") or y)
    else:
        tree = check_code(job["code"])
        safe = {n: getattr(builtins, n) for n in SAFE_BUILTINS if hasattr(builtins, n)}
        safe["__import__"] = guarded_import
        ns = {"__builtins__": safe, "df": df.copy(), "pd": pd, "np": np, "plt": plt, "save_chart": save_chart, "result": None, "tables": None}
        try:
            exec(compile(tree, "<analysis>", "exec"), ns)
        except SystemExit:
            raise
        except Exception as e:
            fail("analysis code raised %s: %s" % (type(e).__name__, str(e)[:300]))
        given = ns.get("tables")
        if isinstance(given, dict):
            items = list(given.items())
        elif isinstance(given, (list, tuple)):
            items = [("table %d" % (i + 1), t) for i, t in enumerate(given)]
        elif given is None:
            items = []
        else:
            fail("tables must be a dict or list of DataFrames")
        for name, t in items[:MAX_TABLES]:
            tables.append(table(name, t))

        def is_raw(v):
            # A record {column: value, ...} or a full row [v1, ..., vn] equal to an input row.
            if isinstance(v, dict):
                keys = [str(k) for k in v.keys()]
                if len(keys) >= 2 and set(keys) <= set(input_cols):
                    return not filter_rows(keys, [[cell(x) for x in v.values()]])
            elif isinstance(v, (list, tuple)) and len(v) == len(input_cols) and len(v) >= 2:
                if not any(isinstance(x, (dict, list, tuple)) for x in v):
                    return not filter_rows(input_cols, [[cell(x) for x in v]])
            return False

        def plain(v, depth=0):
            if depth > 8:
                fail("result is nested too deeply")
            if is_raw(v):
                return "[withheld: raw input row]"
            if isinstance(v, dict):
                return {str(k)[:MAX_CELL]: plain(x, depth + 1) for k, x in list(v.items())[:200]}
            if isinstance(v, (list, tuple)):
                return [plain(x, depth + 1) for x in list(v)[:200]]
            if isinstance(v, (pd.DataFrame, pd.Series)):
                fail("put DataFrames in tables, not in result")
            return cell(v)

        result = plain(ns.get("result"))
        if len(json.dumps(result, allow_nan=False)) > MAX_RESULT_BYTES:
            fail("result is larger than %d bytes" % MAX_RESULT_BYTES)

    write_result({
        "ok": True,
        "mode": mode,
        "format": fmt,
        "sheet": sheet,
        "rowCount": int(len(df)),
        "columnCount": len(input_cols),
        "truncatedRows": bool(truncated),
        "columns": columns,
        "sample": sample,
        "summary": summary,
        "tables": tables,
        "charts": charts,
        "result": result,
        "withheldRawRows": withheld[0],
        "notes": notes[:20],
    })


main()
`;
