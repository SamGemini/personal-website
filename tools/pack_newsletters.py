"""Pack the newsletter collections (Business Ideas, Businesses For Sale) into private/ for encryption.

Reads the items and takes built in Desktop/newsletters (items/<source>.json, takes/<source>/*.json; see SPEC.md
there), writes private/ideas.json and private/forsale.json, and adds or updates their cards in
private/manifest.json. Ids (i001..., b001...) are kept per item key across runs, so checkmarks and notes stay put
when newer emails are added; new items get the next free id.

  python tools/pack_newsletters.py [C:/Users/essam/Desktop/newsletters]
"""
import datetime as dt, glob, json, os, sys

NEWS = sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\essam\Desktop\newsletters"
PRIVATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "private")

COLLS = {
    "ideas": dict(prefix="i", sources=["halfbaked", "constructionphysics"], title="Business Ideas",
                  kicker="Half Baked · Construction Physics", source_order=["Half Baked", "Construction Physics"]),
    "forsale": dict(prefix="b", sources=["smbdealhunter", "ebit", "searchers"], title="Businesses For Sale",
                    kicker="SMB Deal Hunter · EBIT Community · Searchers Community", source_order=None),
}


def load(path, default):
    try:
        return json.load(open(path, encoding="utf-8"))
    except FileNotFoundError:
        return default


def takes_for(source):
    out = {}
    for f in sorted(glob.glob(os.path.join(NEWS, "takes", source, "*.json"))):
        out.update(load(f, {}))
    return out


def pack(coll, cfg):
    items, missing = [], 0
    for src in cfg["sources"]:
        tk = takes_for(src)
        for it in load(os.path.join(NEWS, "items", f"{src}.json"), []):
            it = dict(it, take=tk.get(it["key"]))
            missing += it["take"] is None
            items.append(it)
    # Stable ids: reuse the id each key had last time; new keys get the next free number.
    prev = load(os.path.join(PRIVATE, f"{coll}.json"), {"items": []})["items"]
    ids = {x["key"]: x["id"] for x in prev}
    nxt = max([int(x["id"][1:]) for x in prev] or [0]) + 1
    items.sort(key=lambda x: x["date"], reverse=True)                      # newest first
    if cfg["source_order"]:                                                # then grouped by source (stable sort)
        rank = {s: i for i, s in enumerate(cfg["source_order"])}
        items.sort(key=lambda x: rank.get(x["source"], 99))
    for it in sorted(items, key=lambda x: (x["date"], x["key"])):       # oldest first, so ids rise with date
        if it["key"] not in ids:
            ids[it["key"]] = "%s%03d" % (cfg["prefix"], nxt)
            nxt += 1
    for it in items:
        it["id"] = ids[it["key"]]
    dates = sorted(x["date"] for x in items)
    by_src = {}
    for x in items:
        by_src[x["source"]] = by_src.get(x["source"], 0) + 1
    if coll == "ideas":
        lede = (f"{by_src.get('Half Baked', 0)} startup ideas from Half Baked and {by_src.get('Construction Physics', 0)} "
                "Construction Physics essays, each with Claude’s take. Newest first within each source.")
        blurb = f"{len(items)} ideas and essays, with Claude’s take"
    else:
        month = lambda d: dt.date.fromisoformat(d).strftime("%b %Y") if d else ""
        lede = (f"{len(items)} businesses for sale from " + ", ".join(f"{s} ({n})" for s, n in by_src.items())
                + f", listed {month(dates[0]) if dates else ''} to {month(dates[-1]) if dates else ''}, newest first, each with Claude’s take.")
        blurb = f"{len(items)} listings, with Claude’s take"
    data = dict(heading=cfg["title"], kicker=cfg["kicker"], lede=lede, items=items)
    json.dump(data, open(os.path.join(PRIVATE, f"{coll}.json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(f"{coll}: {len(items)} items ({', '.join(f'{s} {n}' for s, n in by_src.items())}); {missing} without a take yet")
    return dict(id=coll, title=cfg["title"], blurb=blurb, total=len(items), path=f"{coll}/")


def main():
    if not os.path.isdir(PRIVATE):
        sys.exit("private/ is missing: run  node tools/encrypt.mjs --decrypt  first")
    cards = [pack(c, cfg) for c, cfg in COLLS.items()]
    mpath = os.path.join(PRIVATE, "manifest.json")
    m = load(mpath, None)
    if m is None:
        sys.exit("private/manifest.json is missing: run  node tools/encrypt.mjs --decrypt  first")
    cols = [c for c in m["collections"] if c["id"] not in COLLS]
    at = next((i + 1 for i, c in enumerate(cols) if c["id"] == "moneystuff"), len(cols))   # right after Money Stuff
    m["collections"] = cols[:at] + cards + cols[at:]
    json.dump(m, open(mpath, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print("manifest:", [c["id"] for c in m["collections"]])


if __name__ == "__main__":
    main()
