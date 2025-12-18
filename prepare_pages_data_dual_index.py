#!/usr/bin/env python3
# -*- coding: utf-8 -*-

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import re
import shutil
import sys
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import Dict, List, Optional, Tuple


def slugify(s: str) -> str:
    s = (s or "").strip().lower()
    s = re.sub(r"[()\[\]{}]", "", s)
    s = re.sub(r"[^0-9a-zA-Z]+", "_", s)
    s = re.sub(r"_+", "_", s).strip("_")
    if not s:
        return ""
    if s[0].isdigit():
        s = "c_" + s
    return s


def make_unique(names: List[str]) -> List[str]:
    seen: Dict[str, int] = {}
    out: List[str] = []
    for n in names:
        base = n or "col"
        if base not in seen:
            seen[base] = 1
            out.append(base)
        else:
            seen[base] += 1
            out.append(f"{base}_{seen[base]}")
    return out


def pad_row(row: List[str], n: int) -> List[str]:
    if len(row) >= n:
        return row[:n]
    return row + [""] * (n - len(row))


def base_ensembl_id(x: str) -> str:
    x = (x or "").strip()
    if not x:
        return ""
    return x.split(".")[0]


def normalize_h2_col0_to_gene_id(h2_0: str) -> str:
    s = (h2_0 or "").strip()
    if not s:
        return "gene_id"
    if "elncrna" in s.lower() or "pairs" in s.lower() or "總共" in s:
        return "gene_id"
    return s


def forward_fill_by_group(h1: List[str], h2: List[str]) -> List[str]:
    """Fill blank h2 cells using the last non-empty value within the same group (h1)."""
    last: Dict[str, str] = {}
    out: List[str] = []
    for g, a in zip(h1, h2):
        g = (g or "").strip()
        a = (a or "").strip()
        if a:
            last[g] = a
            out.append(a)
        else:
            out.append(last.get(g, ""))
    return out


def build_flat_headers(h1: List[str], h2: List[str], h3: List[str]) -> List[str]:
    flat: List[str] = []
    for i, (g, a, b) in enumerate(zip(h1, h2, h3)):
        g = (g or "").strip()
        a = (a or "").strip()
        b = (b or "").strip()

        if i == 0:
            a = normalize_h2_col0_to_gene_id(a)

        if g == "eLncRNA":
            flat.append(slugify(f"elinc_{a or 'col'}"))
        elif g == "eGene":
            flat.append(slugify(f"egene_{a or 'col'}"))
        elif g in {"TSS_dist", "tissue"}:
            flat.append(slugify(g))
        elif g == "BN":
            flat.append(slugify(f"bn_{a or 'value'}"))
        elif g.startswith("lncQTL"):
            flat.append(slugify("_".join(["lncqtl", a or "value", b or ""]).strip("_")))
        elif g.startswith("eQTL"):
            flat.append(slugify("_".join(["eqtl", a or "value", b or ""]).strip("_")))
        elif g == "BN_PCT":
            flat.append("bn_case" if b.lower() == "case" else slugify("_".join(["bn_pct", a or "value", b or ""]).strip("_")))
        elif g in {"lncRNA_to_PCG", "PCG_to_lncRNA"}:
            flat.append(slugify("_".join(["bn_pct", g, b or a or "value"]).strip("_")))
        else:
            parts = [p for p in [g, a, b] if p]
            flat.append(slugify("_".join(parts)) or f"col_{i+1}")

    flat = [c or f"col_{i+1}" for i, c in enumerate(flat)]
    return make_unique(flat)


def write_json(path: Path, obj, indent: Optional[int] = None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=indent), encoding="utf-8")


def build_index(entries: List[Dict]) -> Dict:
    """
    entries: [{gene_id(base), gene_id_full, gene_name(symbol), file, n_rows}, ...]
    output contains integer-based maps to keep JSON smaller.
    """
    by_ensembl: Dict[str, int] = {}
    by_symbol: Dict[str, List[int]] = defaultdict(list)

    for i, e in enumerate(entries):
        gid = (e.get("gene_id") or "").strip()
        gid_full = (e.get("gene_id_full") or "").strip()
        sym = (e.get("gene_name") or "").strip()

        if gid:
            by_ensembl[gid] = i
        if gid_full:
            by_ensembl[gid_full] = i

        if sym:
            by_symbol[sym.lower()].append(i)

    return {"genes": entries, "by_ensembl": by_ensembl, "by_symbol": by_symbol}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-i", "--input", required=True, help="Input TSV with 3 header rows")
    ap.add_argument("-o", "--outdir", required=True, help="Output dir (e.g. site/data)")
    ap.add_argument("--indent", type=int, default=None, help="Indent JSON (default none = smallest)")
    ap.add_argument("--bucket-count", type=int, default=256, help="Buckets for eGene split (default 256)")
    ap.add_argument("--assume-sorted-elinc", action="store_true", help="Assume rows are grouped by eLncRNA gene_id (streaming flush).")
    ap.add_argument("--keep-temp", action="store_true", help="Keep temp bucket files for debugging.")
    args = ap.parse_args()

    in_path = Path(args.input)
    out_dir = Path(args.outdir)
    by_elinc_dir = out_dir / "by_elinc"
    by_egene_dir = out_dir / "by_egene"

    # Read headers
    with in_path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        r = csv.reader(f, delimiter="\t")
        try:
            h1 = next(r)
            h2 = next(r)
            h3 = next(r)
        except StopIteration:
            raise SystemExit("Input too short: need 3 header rows.")

    n = max(len(h1), len(h2), len(h3))
    h1 = pad_row(h1, n)
    h2 = pad_row(h2, n)
    h3 = pad_row(h3, n)

    h2_ff = forward_fill_by_group(h1, h2)
    keys = build_flat_headers(h1, h2_ff, h3)

    # Required columns (for your search fields)
    try:
        elinc_id_i = keys.index("elinc_gene_id")
        elinc_sym_i = keys.index("elinc_gene_name")
        egene_id_i = keys.index("egene_gene_id")
        egene_sym_i = keys.index("egene_gene_name")
    except ValueError as e:
        raise SystemExit(
            "Could not find required columns in flattened headers. "
            "Need elinc_gene_id, elinc_gene_name, egene_gene_id, egene_gene_name."
        ) from e

    # Write columns.json
    columns = {
        "keys": keys,
        "meta": [
            {
                "key": keys[i],
                "group": (h1[i] or "").strip() or None,
                "subgroup": (h2_ff[i] or "").strip() or None,
                "metric": (h3[i] or "").strip() or None,
            }
            for i in range(n)
        ],
    }
    write_json(out_dir / "columns.json", columns, indent=args.indent)

    # Temp bucket files for eGene grouping (since egene is not contiguous)
    tmpdir = Path(tempfile.mkdtemp(prefix="egene_buckets_"))
    B = max(8, int(args.bucket_count))
    bucket_paths = [tmpdir / f"b_{i:03d}.tsv" for i in range(B)]
    bucket_files = [p.open("w", encoding="utf-8", newline="") for p in bucket_paths]
    bucket_writers = [csv.writer(f, delimiter="\t", lineterminator="\n") for f in bucket_files]

    # For indices
    elinc_entries: List[Dict] = []
    egene_entries: List[Dict] = []

    # Track “full id” seen for base id
    elinc_full_seen: Dict[str, str] = {}
    egene_full_seen: Dict[str, str] = {}
    elinc_sym_seen: Dict[str, str] = {}
    egene_sym_seen: Dict[str, str] = {}

    # --- Pass 1: stream all rows, write eGene bucket records; optionally stream-split eLncRNA if sorted ---
    cur_elinc_base: Optional[str] = None
    cur_elinc_full: str = ""
    cur_elinc_sym: str = ""
    cur_elinc_rows: List[List[str]] = []

    def flush_elinc():
        nonlocal cur_elinc_base, cur_elinc_full, cur_elinc_sym, cur_elinc_rows
        if not cur_elinc_base:
            return
        payload = {
            "gene_id": cur_elinc_base,
            "gene_id_full": cur_elinc_full or cur_elinc_base,
            "gene_name": cur_elinc_sym,
            "rows": cur_elinc_rows,  # arrays aligned to columns.json.keys
        }
        fn = f"{cur_elinc_base}.json"
        write_json(by_elinc_dir / fn, payload, indent=args.indent)
        elinc_entries.append({
            "gene_id": cur_elinc_base,
            "gene_id_full": payload["gene_id_full"],
            "gene_name": cur_elinc_sym,
            "file": f"by_elinc/{fn}",
            "n_rows": len(cur_elinc_rows),
        })
        cur_elinc_base = None
        cur_elinc_full = ""
        cur_elinc_sym = ""
        cur_elinc_rows = []

    with in_path.open("r", encoding="utf-8", errors="replace", newline="") as f:
        r = csv.reader(f, delimiter="\t")
        # skip 3 header rows
        next(r); next(r); next(r)

        for row in r:
            row = pad_row(row, n)

            el_full = (row[elinc_id_i] or "").strip()
            eg_full = (row[egene_id_i] or "").strip()
            el_base = base_ensembl_id(el_full)
            eg_base = base_ensembl_id(eg_full)
            el_sym = (row[elinc_sym_i] or "").strip()
            eg_sym = (row[egene_sym_i] or "").strip()

            if el_base and el_base not in elinc_full_seen and el_full:
                elinc_full_seen[el_base] = el_full
            if eg_base and eg_base not in egene_full_seen and eg_full:
                egene_full_seen[eg_base] = eg_full
            if el_base and el_base not in elinc_sym_seen and el_sym:
                elinc_sym_seen[el_base] = el_sym
            if eg_base and eg_base not in egene_sym_seen and eg_sym:
                egene_sym_seen[eg_base] = eg_sym

            # bucket write for eGene
            if eg_base:
                h = int(hashlib.md5(eg_base.encode("utf-8")).hexdigest(), 16)
                bi = h % B
                # record = [eg_base] + row...
                bucket_writers[bi].writerow([eg_base] + row)

            # eLncRNA split
            if args.assume_sorted_elinc:
                if not el_base:
                    continue
                if cur_elinc_base is None:
                    cur_elinc_base = el_base
                    cur_elinc_full = el_full
                    cur_elinc_sym = el_sym
                    cur_elinc_rows = []
                elif el_base != cur_elinc_base:
                    flush_elinc()
                    cur_elinc_base = el_base
                    cur_elinc_full = el_full
                    cur_elinc_sym = el_sym
                    cur_elinc_rows = []
                if not cur_elinc_sym and el_sym:
                    cur_elinc_sym = el_sym
                if not cur_elinc_full and el_full:
                    cur_elinc_full = el_full
                cur_elinc_rows.append(row)

    # flush last elinc
    if args.assume_sorted_elinc:
        flush_elinc()
    else:
        raise SystemExit(
            "For now, please sort/group by eLncRNA gene_id first and use --assume-sorted-elinc."
        )

    for f in bucket_files:
        f.close()

    # --- Pass 2: process eGene buckets -> by_egene/<egene>.json + index ---
    for pth in bucket_paths:
        if not pth.exists() or pth.stat().st_size == 0:
            continue

        groups: Dict[str, List[List[str]]] = defaultdict(list)
        with pth.open("r", encoding="utf-8", errors="replace", newline="") as f:
            rr = csv.reader(f, delimiter="\t")
            for rec in rr:
                if not rec:
                    continue
                eg_base = (rec[0] or "").strip()
                row = pad_row(rec[1:], n)
                if eg_base:
                    groups[eg_base].append(row)

        for eg_base, rows in groups.items():
            payload = {
                "gene_id": eg_base,
                "gene_id_full": egene_full_seen.get(eg_base, eg_base),
                "gene_name": egene_sym_seen.get(eg_base, ""),
                "rows": rows,
            }
            fn = f"{eg_base}.json"
            write_json(by_egene_dir / fn, payload, indent=args.indent)
            egene_entries.append({
                "gene_id": eg_base,
                "gene_id_full": payload["gene_id_full"],
                "gene_name": payload["gene_name"],
                "file": f"by_egene/{fn}",
                "n_rows": len(rows),
            })

    # Write indices
    write_json(out_dir / "index_elinc.json", build_index(elinc_entries), indent=args.indent)
    write_json(out_dir / "index_egene.json", build_index(egene_entries), indent=args.indent)

    # Cleanup
    if args.keep_temp:
        print(f"[INFO] kept temp buckets at: {tmpdir}", file=sys.stderr)
    else:
        shutil.rmtree(tmpdir, ignore_errors=True)

    print(f"[OK] columns.json + index_elinc.json + index_egene.json written under: {out_dir}", file=sys.stderr)
    print(f"[OK] by_elinc: {len(elinc_entries)} genes; by_egene: {len(egene_entries)} genes", file=sys.stderr)


if __name__ == "__main__":
    main()

