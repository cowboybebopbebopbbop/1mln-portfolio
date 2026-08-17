"""Daily snapshot updater for the public portfolio.

Fetches the ETHUSDT price and the official USD/RUB rate and upserts one
snapshot per Moscow calendar day into data/history.json. Stdlib only, so
it runs on a bare GitHub Actions runner with no pip install.

History stores raw market data only; every portfolio value is derived
client-side from data/config.json, so entry parameters can be corrected
retroactively without touching history.

Usage:
  python scripts/update_snapshot.py            # write/refresh today's snapshot
  python scripts/update_snapshot.py --init     # print current CBR rate for config.json
  python scripts/update_snapshot.py --dry-run  # fetch and print, write nothing
"""

import json
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

MSK = timezone(timedelta(hours=3))  # fixed UTC+3, no DST
ROOT = Path(__file__).resolve().parent.parent
HISTORY = ROOT / "data" / "history.json"
CONFIG = ROOT / "data" / "config.json"
UA = "1mln-portfolio/1.0 (+github)"

# Sanity bounds: a source answering outside these is broken, not news.
ETH_MIN, ETH_MAX = 100.0, 100_000.0
RUB_MIN, RUB_MAX = 30.0, 500.0


def http_json(url, timeout=15):
    # CBR mirror and CoinGecko reject empty/default user agents.
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    last = None
    for attempt in (1, 2):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except Exception as e:
            last = e
            if attempt == 1:
                time.sleep(3)
    raise RuntimeError(f"{url}: {last}")


def _first_ok(kind, sources, lo, hi):
    for name, url, pick in sources:
        try:
            value = float(pick(http_json(url)))
            if not lo < value < hi:
                raise RuntimeError(f"value {value} outside sanity bounds ({lo}, {hi})")
            return value, name
        except Exception as e:
            print(f"{kind} via {name} failed: {e}", file=sys.stderr)
    raise RuntimeError(f"every {kind} source failed")


def get_eth_usdt():
    # api.binance.com returns HTTP 451 from GitHub's US runners; the
    # binance.vision mirror serves the same /api/v3 endpoints unblocked.
    return _first_ok("ETHUSDT", (
        ("binance.vision",
         "https://data-api.binance.vision/api/v3/ticker/price?symbol=ETHUSDT",
         lambda d: d["price"]),
        ("binance.com",
         "https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT",
         lambda d: d["price"]),
        ("coingecko",
         "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
         lambda d: d["ethereum"]["usd"]),
    ), ETH_MIN, ETH_MAX)


def get_usd_rub():
    # CBR official rate is what a RUB-denominated P/L should use; on
    # weekends it serves Friday's rate, which is correct behavior.
    return _first_ok("USDRUB", (
        ("cbr",
         "https://www.cbr-xml-daily.ru/daily_json.js",
         lambda d: d["Valute"]["USD"]["Value"] / d["Valute"]["USD"]["Nominal"]),
        ("er-api",
         "https://open.er-api.com/v6/latest/USD",
         lambda d: d["rates"]["RUB"]),
        ("coingecko-implied",
         "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd,rub",
         lambda d: d["ethereum"]["rub"] / d["ethereum"]["usd"]),
    ), RUB_MIN, RUB_MAX)


def load_history():
    if not HISTORY.exists():
        return {"schema": 1, "snapshots": []}
    return json.loads(HISTORY.read_text(encoding="utf-8"))


def derived_totals(eth_usdt, usd_rub):
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    pos = cfg["position"]
    if pos.get("qty_override") is not None:
        qty = pos["qty_override"]
    elif (pos.get("purchase_usdrub") and pos.get("entry_price_usd")
          and pos.get("rub_spent") is not None):
        qty = pos["rub_spent"] / pos["purchase_usdrub"] / pos["entry_price_usd"]
    else:
        return None
    eth_rub = qty * eth_usdt * usd_rub
    total = eth_rub + cfg["cash_rub"]
    return {"qty": round(qty, 6), "eth_rub": round(eth_rub, 2),
            "total_rub": round(total, 2),
            "pl_rub": round(total - cfg["start_capital_rub"], 2)}


def main():
    if "--init" in sys.argv:
        rate, source = get_usd_rub()
        print(f"purchase_usdrub suggestion ({source}): {rate}")
        return

    eth_usdt, eth_source = get_eth_usdt()
    usd_rub, fx_source = get_usd_rub()
    now = datetime.now(timezone.utc)
    snapshot = {
        "date": now.astimezone(MSK).date().isoformat(),
        "ts_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "eth_usdt": round(eth_usdt, 2),
        "usd_rub": round(usd_rub, 4),
        "eth_source": eth_source,
        "fx_source": fx_source,
    }

    if "--dry-run" in sys.argv:
        print(json.dumps(snapshot, ensure_ascii=False, indent=2))
        totals = derived_totals(eth_usdt, usd_rub)
        print("derived:", json.dumps(totals, ensure_ascii=False)
              if totals else "config.json has no purchase_usdrub/qty_override yet")
        return

    history = load_history()
    snaps = [s for s in history["snapshots"] if s["date"] != snapshot["date"]]
    snaps.append(snapshot)  # upsert: same-day reruns replace, never duplicate
    snaps.sort(key=lambda s: s["date"])
    history["snapshots"] = snaps

    tmp = HISTORY.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(history, ensure_ascii=False, indent=2) + "\n",
                   encoding="utf-8")
    tmp.replace(HISTORY)  # atomic: no torn file if the runner dies mid-write
    print(f"snapshot {snapshot['date']}: ETH ${snapshot['eth_usdt']} "
          f"({eth_source}), USD/RUB {snapshot['usd_rub']} ({fx_source}), "
          f"{len(snaps)} total")


if __name__ == "__main__":
    main()
