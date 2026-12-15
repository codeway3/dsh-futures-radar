#!/usr/bin/env python3
"""按清单重建回测数据集（可复现路径）。

回测数据不入仓库（体积大、随上游变动），入库的是「指纹 + 取数命令」：
本脚本就是 data/backtest-datasets.json 里每个数据集 fetch 字段指向的命令。
重建后请执行 `node scripts/backtest-data.mjs` 校验指纹是否与清单一致；
不一致说明上游数据已经变动，回测数字需要重新评估。

用法：
  python3 scripts/fetch-backtest-data.py --dataset weighted-daily
  python3 scripts/fetch-backtest-data.py --dataset main-daily --force
  python3 scripts/fetch-backtest-data.py --dataset weighted-daily --out /tmp/x.json

数据集：
  weighted-daily    东财加权指数日线（klt=101, fqt=1），61 品种，仅标准库
  weighted-weekly   东财加权指数周线（klt=102），仅标准库
  main-daily        新浪主连日线（经 akshare），需 pip install akshare
  main-5min         新浪主连 5 分钟线（经 akshare），需 pip install akshare
"""
import argparse
import hashlib
import json
import os
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATALOG = os.path.join(ROOT, "data", "catalog.json")
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"
FIELDS = "f51,f52,f53,f54,f55,f56"
EXCLUDE = {"IC", "IF", "IH", "IM", "T", "TF", "TL", "TS"}
BEGIN = "20150101"
END = "20261110"
UPDATED_AT = "2026-11-10"

DATASETS = {
    "weighted-daily": {"file": "tmp/cache-weighted-10y.json", "klt": 101},
    "weighted-weekly": {"file": "tmp/cache-weekly-10y.json", "klt": 102},
    "main-daily": {"file": "tmp/cache-main-10y.json"},
    "main-5min": {"file": "tmp/cache-5min.json"},
}


def catalog_vars():
    """清单里的品种代码 → 字母品种代码（去重、保持清单顺序）。"""
    with open(CATALOG, encoding="utf-8") as f:
        catalog = json.load(f)
    out = []
    for c in catalog:
        if c.get("liquid") is False:
            continue
        v = "".join(ch for ch in c["code"] if ch.isalpha()).upper()
        if not v or v in EXCLUDE or v in out:
            continue
        out.append(v)
    return out


def fetch_eastmoney(var, klt, retries=4):
    url = (
        "https://push2his.eastmoney.com/api/qt/stock/kline/get"
        f"?secid=159.{var.lower()}fi&klt={klt}&fqt=1&beg={BEGIN}&end={END}"
        f"&fields1=f1,f2,f3&fields2={FIELDS}"
    )
    last = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": UA, "Referer": "https://quote.eastmoney.com/"}
            )
            with urllib.request.urlopen(req, timeout=25) as r:
                data = json.load(r)
            break
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(3.0 * (attempt + 1) * (attempt + 1))
    else:
        print(f"  ! {var} 取数失败（{last}）")
        return var.upper(), []
    bars = []
    for line in (data.get("data") or {}).get("klines") or []:
        p = line.split(",")
        try:
            bars.append({"date": p[0], "o": float(p[1]), "c": float(p[2]),
                         "h": float(p[3]), "l": float(p[4]), "v": float(p[5])})
        except (ValueError, IndexError):
            continue
    return var.upper(), bars


def fetch_main_daily(vars_):
    import akshare as ak  # 延迟导入：只有该数据集才需要第三方依赖

    def one(var):
        try:
            df = ak.futures_main_sina(symbol=f"{var}0", start_date=BEGIN, end_date=END)
            rows = [
                {"date": str(r["日期"]), "o": float(r["开盘价"]), "h": float(r["最高价"]),
                 "l": float(r["最低价"]), "c": float(r["收盘价"]), "v": float(r["成交量"])}
                for _, r in df.iterrows()
            ]
            return var, rows
        except Exception as e:  # noqa: BLE001
            print(f"  {var} 主连失败: {e}")
            return var, []

    out = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        for v, rows in pool.map(one, vars_):
            if rows:
                out[v] = rows
                print(f"  {v}: {len(rows)} 根主连日线")
    return out


def fetch_main_5min(vars_):
    import akshare as ak  # 延迟导入

    out = {}
    for v in vars_:
        try:
            df = ak.futures_zh_minute_sina(symbol=f"{v}0", period="5")
            rows = [
                {"t": str(r["datetime"]), "o": float(r["open"]), "h": float(r["high"]),
                 "l": float(r["low"]), "c": float(r["close"]), "v": float(r["volume"])}
                for _, r in df.iterrows()
            ]
            out[v] = rows
            print(f"  {v}: {len(rows)} 根 5 分钟")
        except Exception as e:  # noqa: BLE001
            print(f"  {v} 分钟失败: {e}")
    return out


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser(description="重建回测数据集")
    ap.add_argument("--dataset", required=True, choices=sorted(DATASETS))
    ap.add_argument("--out", default=None, help="输出路径（默认 tmp/ 下的既定文件名）")
    ap.add_argument("--force", action="store_true", help="本地已存在时也重新抓取")
    args = ap.parse_args()

    spec = DATASETS[args.dataset]
    out_path = args.out or os.path.join(ROOT, spec["file"])
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    if os.path.exists(out_path) and not args.force:
        print(f"缓存已存在：{out_path}（加 --force 重新抓取）")
        print(f"  sha256 {sha256_of(out_path)}")
        return 0

    vars_ = catalog_vars()
    if args.dataset in ("weighted-daily", "weighted-weekly"):
        out = {}
        with ThreadPoolExecutor(max_workers=6) as pool:
            for v, bars in pool.map(lambda x: fetch_eastmoney(x, spec["klt"]), vars_):
                if bars:
                    out[v] = bars
                    print(f"  {v}: {len(bars)} bars")
        if not out:
            print("✗ 全部品种取数失败 → 不写缓存（避免留下空壳被误当成有效数据）")
            return 2
        payload = {"updatedAt": UPDATED_AT, "bars": out}
        if spec["klt"] == 102:
            payload["klt"] = spec["klt"]
            payload["barsPerYear"] = 52
    elif args.dataset == "main-daily":
        out = fetch_main_daily(vars_)
        if not out:
            print("✗ 主连取数全部失败 → 不写缓存")
            return 2
        payload = out
    else:  # main-5min
        out = fetch_main_5min(vars_)
        payload = out

    # 部分品种失败时不能写残缺缓存：否则会静默得到另一套回测数字。
    expected = len(vars_)
    got = len(payload.get("bars") if isinstance(payload, dict) and "bars" in payload else payload)
    if expected > 0 and got < expected * 0.9:
        print(f"✗ 只成功 {got}/{expected} 个品种（<90%），不写缓存")
        print("  重跑：python3 scripts/fetch-backtest-data.py --dataset " + args.dataset + " --force")
        return 2

    # 序列化保持与历史缓存一致（默认 json.dump，不排序、不缩进），指纹才有可比性
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f)

    digest = sha256_of(out_path)
    print(f"  写入 {out_path}（{os.path.getsize(out_path)} B）")
    print(f"  sha256 {digest}")
    print("  校验：node scripts/backtest-data.mjs")
    return 0


if __name__ == "__main__":
    sys.exit(main())
