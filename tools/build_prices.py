"""產生 data/prices.json：tier → 各幣別實際售價，給 SkyInfo 的禮包幣別選單用。

原本在 SkyInfo 的 tools/，搬來這裡讓價格跟著 fetch.yml 自動更新。
這個 repo 是公開的，所以不讀 iap_list.json（那份只放後端）：
sku 的 tier 改用美金價四捨五入推，遊戲有、但商城沒賣過的 tier 寫在 EXTRA_TIERS。

資料來源（依優先順序）：
  1. data/store.json         當下商城快照
     data/tier_history.json  known：每個 (級距, 地區) 最後看到的價格，歷年累積、涵蓋最廣
  2. tools/manual_prices.json  手動補的價格（例如 tier 30），只補 Xsolla 沒有的格子
  3. 內建的 CNY / TWD / VND 對照表，只補前兩者都沒有的格子
  4. USD 缺的 tier 用 tier - 0.01 補，並記在 derived 裡

用法：python tools/build_prices.py     （要在 tier_history.py 之後跑）

只用標準函式庫。
"""
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 遊戲裡有、但 Xsolla 商城沒賣過的 tier（0 = 免費）。遊戲出現新的 tier 時加在這裡
EXTRA_TIERS = {0, 30}

# 貨幣符號：當地貨幣會跟美金並排顯示，所以各種「元」都要跟 $ 分得開
SYMBOLS = {
    "TWD": ("NT$", False), "HKD": ("HK$", False), "CNY": ("¥", False), "JPY": ("¥", False),
    "KRW": ("₩", False), "SGD": ("S$", False), "MYR": ("RM", False), "THB": ("฿", False),
    "VND": ("₫", False), "PHP": ("₱", False), "IDR": ("Rp", False), "INR": ("₹", False),
    "USD": ("$", False), "CAD": ("CA$", False), "MXN": ("MX$", False), "GBP": ("£", False),
    "EUR": ("€", False), "CHF": ("CHF ", False), "PLN": ("zł", True), "CZK": ("Kč", True),
    "SEK": ("kr", True), "NOK": ("kr", True), "DKK": ("kr", True), "RUB": ("₽", False),
    "UAH": ("₴", False), "TRY": ("₺", False), "SAR": ("SAR ", False), "AED": ("AED ", False),
    "ILS": ("₪", False), "EGP": ("E£", False), "ZAR": ("R", False), "AUD": ("A$", False),
    "NZD": ("NZ$", False), "BRL": ("R$", False), "CLP": ("CLP$", False), "COP": ("COP$", False),
    "PEN": ("S/", False),
}

# 原本 worker-gift.js 的手動表（App Store 價位，與 Xsolla 同一套，已比對過）
SEED = {
    "CNY": {1: 6, 2: 12, 3: 22, 4: 24, 5: 38, 7: 48, 10: 68, 12: 78, 15: 98, 18: 118, 20: 148, 25: 168, 30: 198, 50: 328},
    "TWD": {1: 30, 2: 60, 3: 90, 4: 120, 5: 150, 7: 220, 10: 320, 12: 390, 15: 490, 18: 590, 20: 690, 25: 790, 30: 990, 50: 1490},
    "VND": {2: 59000, 3: 99000, 4: 119000, 5: 149000, 7: 199000, 10: 299000, 12: 359000, 15: 499000,
            18: 539000, 20: 599000, 25: 799000, 50: 1499000},
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stores", nargs="*", type=Path,
                    default=[ROOT / "data/store.json", ROOT / "data/tier_history.json"],
                    help="store.json / tier_history.json；同一格不同價時以排前面的為準")
    ap.add_argument("--out", type=Path, default=ROOT / "data/prices.json")
    ap.add_argument("--manual", type=Path, default=ROOT / "tools/manual_prices.json",
                    help="手動補的價格（不存在就略過）")
    args = ap.parse_args()

    regions = []          # 保留 meta.regions 的地區順序（亞洲在前）
    tiers = {}            # tier -> {cur: price}
    conflicts, seed_diff, manual_diff, fetched = [], [], [], []
    last_change = {}      # 地區 -> 最後一次整體調價的日期（判斷哪些格子過時用）
    seen_at = {}          # (tier, 地區) -> 最後在商城上看到的日期

    def put(tier, cur, price, where):
        row = tiers.setdefault(tier, {})
        if cur in row and row[cur] != price:
            conflicts.append(f"tier {tier} {cur}: {row[cur]} vs {price}（{where}）")
            return
        row[cur] = price

    for path in args.stores:
        st = json.loads(path.read_text(encoding="utf-8"))
        meta = st.get("meta", {})
        fetched.append(meta.get("fetched") or meta.get("updated") or "")
        reg2cur = {r["code"]: r["currency"] for r in meta.get("regions", [])}
        for r in meta.get("regions", []):
            if r["currency"] not in [x["currency"] for x in regions]:
                regions.append(r)
        # tier_history 格式：key 是美金價位（"14.99"），tier = 四捨五入後的整數
        for usd_key, regs in (st.get("known") or {}).items():
            try:
                tier = round(float(usd_key))
            except ValueError:
                continue
            for reg, cell in regs.items():
                if isinstance(cell, dict) and cell.get("seen"):
                    seen_at[(tier, reg)] = cell["seen"]
                # v 是同級距當下所有不同的價，由小到大；多個價時取最高的
                vals = cell.get("v") if isinstance(cell, dict) else cell
                cur = reg2cur.get(reg)
                if cur and isinstance(vals, list) and vals and isinstance(vals[-1], (int, float)):
                    put(tier, cur, vals[-1], f"{path.name} {usd_key}")

        for snap in st.get("snapshots") or []:
            for ch in snap.get("changes") or []:
                reg = ch.get("region")
                if reg and snap.get("at", "")[:10] > last_change.get(reg, ""):
                    last_change[reg] = snap["at"][:10]   # seen 只有日期，比對前先切齊

        for it in st.get("items", []):
            prices = it.get("prices") or {}
            if not isinstance(prices.get("US"), (int, float)):
                print(f"略過 {it.get('sku')}：沒有美金價，推不出 tier", file=sys.stderr)
                continue
            tier = round(prices["US"])
            for reg, price in prices.items():
                cur = reg2cur.get(reg)
                if cur is not None and isinstance(price, (int, float)):
                    put(tier, cur, price, it.get("sku"))

    used_tiers = sorted(set(tiers) | EXTRA_TIERS)

    manual_used = {}
    if args.manual.exists():
        manual = json.loads(args.manual.read_text(encoding="utf-8"))
        for t_key, row_in in manual.items():
            if t_key.startswith("_"):
                continue
            t = int(t_key)
            row = tiers.setdefault(t, {})
            for cur, v in row_in.items():
                if not isinstance(v, (int, float)):
                    continue                       # null = 還不知道
                if cur in row:
                    if row[cur] != v:
                        manual_diff.append(f"tier {t} {cur}: Xsolla {row[cur]}，手動 {v}")
                else:
                    row[cur] = v
                    manual_used.setdefault(cur, []).append(t)

    seeded = {}
    for cur, table in SEED.items():
        for t, v in table.items():
            row = tiers.setdefault(t, {})
            if cur in row:
                if row[cur] != v:
                    seed_diff.append(f"tier {t} {cur}: Xsolla {row[cur]}，手動表 {v}")
            else:
                row[cur] = v
                seeded.setdefault(cur, []).append(t)

    derived_usd = []
    for t in used_tiers:
        row = tiers.setdefault(t, {})
        if t == 0:
            for r in regions:
                row[r["currency"]] = 0     # 免費商品
        elif "USD" not in row:
            row["USD"] = round(t - 0.01, 2)
            derived_usd.append(t)

    currencies = []
    for r in regions:
        cur = r["currency"]
        vals = [row[cur] for row in tiers.values() if cur in row]
        decimals = 2 if any(abs(v - round(v)) > 1e-9 for v in vals) else 0
        sym, after = SYMBOLS.get(cur, (cur + " ", False))
        currencies.append({"code": cur, "region": r["code"], "decimals": decimals, "symbol": sym, "after": after})

    out = {
        "schema": 1,
        "updated": max(fetched)[:10] if fetched else "",
        "source": "Xsolla web store (skyiap store.json)",
        "currencies": currencies,
        "tiers": {str(t): {c["code"]: tiers[t][c["code"]] for c in currencies if c["code"] in tiers[t]}
                  for t in sorted(tiers)},
        "derived": {"USD": derived_usd},
        "manual": manual_used,
        "seeded": seeded,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    # 報告：哪些實際用到的 tier 還缺哪些幣別
    print(f"寫出 {args.out}（{len(currencies)} 種貨幣，{len(out['tiers'])} 個 tier）")
    for t in used_tiers:
        missing = [c["code"] for c in currencies if c["code"] not in tiers.get(t, {})]
        if missing:
            print(f"  tier {t:>3} 缺 {len(missing)} 種：{' '.join(missing) if len(missing) < 8 else '除了 ' + ' '.join(sorted(tiers[t])) + ' 以外全缺'}")
    # 過時：該價位最後看到的日期早於該地區最近一次整體調價 → 等重新上架、skyiap 抓到後重跑即可
    reg2cur_all = {c["region"]: c["code"] for c in currencies}
    stale = {}
    for (t, reg), seen in seen_at.items():
        if reg in last_change and seen < last_change[reg] and t in used_tiers:
            stale.setdefault(t, []).append(f"{reg2cur_all.get(reg, reg)}（看到 {seen}，調價 {last_change[reg]}）")
    if stale:
        print("可能過時（等重新上架再更新）：")
        for t in sorted(stale):
            print(f"  tier {t}: " + "、".join(sorted(stale[t])))
    if manual_diff:
        print("手動價格與 Xsolla 不同（以 Xsolla 為準，可以考慮更新 manual_prices.json）：", *manual_diff, sep="\n  ")
    if seed_diff:
        print("舊手動表與 Xsolla 不同（以 Xsolla 為準）：", *seed_diff, sep="\n  ")
    if conflicts:
        print("Xsolla 資料彼此衝突（保留先讀到的）：", *conflicts, sep="\n  ")
    return 1 if conflicts else 0


if __name__ == "__main__":
    sys.exit(main())
