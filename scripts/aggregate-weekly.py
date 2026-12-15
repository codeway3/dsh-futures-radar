#!/usr/bin/env python3
"""由日线缓存聚合出周线缓存（零网络依赖）。

周线口径（与 data/backtest-datasets.json 里 weekly-agg 的指纹一致）：
  · 分组：自然周（ISO 周，周一为一周之始）
  · date = 该周最后一个有交易的交易日
  · o = 该周首个交易日的开盘价，c = 该周最后一个交易日的收盘价
  · h / l = 该周最高价 / 最低价，v = 该周成交量合计，n = 该周 K 线根数

用法：
  python3 scripts/aggregate-weekly.py                # 重建 tmp/cache-weekly-agg.json
  python3 scripts/aggregate-weekly.py --out /tmp/x.json
  python3 scripts/aggregate-weekly.py --check        # 只比对指纹，不写文件
"""
import argparse
import datetime
import hashlib
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "tmp", "cache-weighted-10y.json")
OUT = os.path.join(ROOT, "tmp", "cache-weekly-agg.json")
MANIFEST = os.path.join(ROOT, "data", "backtest-datasets.json")
UPDATED_AT = "2026-11-10"


def iso_key(date_str):
    y, m, d = (int(x) for x in date_str.split("-")[:3])
    iso = datetime.date(y, m, d).isocalendar()
    return (iso[0], iso[1])


def aggregate(rows):
    groups = []
    cur_key = None
    cur = None
    for r in rows:
        k = iso_key(r["date"])
        if k != cur_key:
            cur_key = k
            cur = {"date": r["date"], "o": r["o"], "h": r["h"], "l": r["l"],
                   "c": r["c"], "v": r["v"], "n": 1}
            groups.append(cur)
        else:
            cur["date"] = r["date"]
            cur["h"] = max(cur["h"], r["h"])
            cur["l"] = min(cur["l"], r["l"])
            cur["c"] = r["c"]
            cur["v"] += r["v"]
            cur["n"] += 1
    return groups


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser(description="日线 → 周线聚合")
    ap.add_argument("--src", default=SRC)
    ap.add_argument("--out", default=OUT)
    ap.add_argument("--check", action="store_true", help="只比对清单指纹，不写文件")
    args = ap.parse_args()

    if not os.path.exists(args.src):
        print(f"缺少日线缓存：{args.src}")
        print("  先取数：python3 scripts/fetch-backtest-data.py --dataset weighted-daily")
        return 2

    with open(args.src, encoding="utf-8") as f:
        src = json.load(f)
    bars = src.get("bars") or src
    out = {v: aggregate(rows) for v, rows in bars.items()}
    payload = {"updatedAt": UPDATED_AT, "bars": out, "source": "aggregated-from-daily",
               "klt": 102, "barsPerYear": 52}

    if args.check:
        expected = None
        if os.path.exists(MANIFEST):
            manifest = json.load(open(MANIFEST, encoding="utf-8"))
            for d in manifest.get("datasets", []):
                if d.get("id") == "weekly-agg":
                    expected = d.get("sha256")
        if not os.path.exists(args.out):
            print(f"  ✗ 本地没有 {args.out}")
            return 1
        actual = sha256_of(args.out)
        print(f"  清单 {expected}")
        print(f"  本地 {actual}")
        if expected and expected == actual:
            print("  ✓ 指纹一致")
            return 0
        print("  ✗ 指纹不一致")
        return 1

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    print(f"  写入 {args.out}（{os.path.getsize(args.out)} B）")
    print(f"  sha256 {sha256_of(args.out)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
