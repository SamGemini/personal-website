"""Add new Money Stuff articles from a printable HTML collection to the packed private/moneystuff.json.

The HTML is the one built in Desktop/dreaming (build_printable_articles.py): one <article> per issue with
h1.article-title, p.subtitle, a <time> in .metadata, the Bloomberg link in p.source, h2.section-title
headings and <p> paragraphs in .article-body, footnotes as <li> in section.notes, and footer.disclaimer.

Existing articles are never touched or renumbered (checkmarks and notes are keyed by id), so new ones get
the next free ids (a091, a092, ...). Articles whose URL is already there are skipped.

  python tools/add_moneystuff_html.py <printable.html> private/moneystuff.json      # merge (backup first)
  python tools/add_moneystuff_html.py <printable.html> --check                      # parse and report only
"""
import json, os, re, shutil, sys, datetime as dt
from html.parser import HTMLParser

# Same marker rules as parse_moneystuff.py: footnote numbers are plain digits glued to the preceding
# word or punctuation ("that?1"), found strictly and in order, then gaps filled with the looser shapes.
STRICT = r"(?:(?<=[a-z\?\!\)\]’”])|(?<=[^\d\s][\.,;:]))({n})(?=[\s\.\,;:\)’”\?\!—]|$)"
RELAXED = r"(?:(?<=\d\.)({n})(?=\s+[A-Z“‘(]|$))|(?:(?<=[A-Z])({n})(?=[:;,\.]))|(?:(?<=\d,)({n})(?=\s+[a-z]))" \
          r"|(?:(?<=%)({n})(?=[\s;:,\.]))"   # "discounted at 6%8; it turns" (only used inside a gap)
PROMO_BLOCKS = {
    "Bloomberg India is on WhatsApp",
    "Follow us on WhatsApp for the best of our journalism from India and beyond.",
    "Follow", "Leaders with Francine Lacqua", "Watch the Podcast",
    "What makes a leader successful? Learn from the people at the top. Candid lessons on leadership, management and the future of work.",
}


class Articles(HTMLParser):
    """Collects one dict per <article>: title, dek, date, url, blocks, footnotes, disclaimer."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.a, self.stack, self.buf, self.where = [], None, [], None, None

    def handle_starttag(self, tag, attrs):
        at = dict(attrs)
        cls = at.get("class", "")
        if tag == "article":
            self.a = dict(title="", dek="", date="", url="", blocks=[], footnotes=[], disclaimer="")
            self.where = None
            return
        if self.a is None:
            return
        if tag == "div" and "article-body" in cls:
            self.where = "body"
        elif tag == "section" and "notes" in cls:
            self.where = "notes"
        if tag == "a" and self.buf is None and "href" in at and not self.a["url"]:
            self.a["url"] = at["href"]
        kind = None
        if tag == "h1" and "article-title" in cls: kind = "title"
        elif tag == "p" and "subtitle" in cls: kind = "dek"
        elif tag == "time": kind = "date"
        elif tag == "footer" and "disclaimer" in cls: kind = "disclaimer"
        elif self.where == "body" and tag == "h2": kind = "h"
        elif self.where == "body" and tag == "p": kind = "p"
        elif self.where == "notes" and tag == "li": kind = "fn"
        elif self.where == "notes" and tag == "p" and self.stack and self.stack[-1][0] == "fn":
            self.buf.append("\n\n" if "".join(self.buf).strip() else "")   # paragraphs inside one footnote
            return
        if kind:
            self.stack.append((kind, tag))
            self.buf = []

    def handle_endtag(self, tag):
        if tag == "article" and self.a is not None:
            self.out.append(self.a)
            self.a = None
            return
        if not self.stack or self.stack[-1][1] != tag:
            return
        kind, _ = self.stack.pop()
        text = re.sub(r"[ \t\r\n]+", " ", "".join(self.buf)).strip() if kind != "fn" else \
            "\n\n".join(re.sub(r"[ \t\r\n]+", " ", s).strip() for s in "".join(self.buf).split("\n\n") if s.strip())
        self.buf = None
        if kind in ("title", "dek", "date", "disclaimer"):
            self.a[kind] = text
        elif kind == "h":
            self.a["blocks"].append({"type": "h", "text": text})
        elif kind == "p" and text and text not in PROMO_BLOCKS:
            self.a["blocks"].append({"type": "h" if text == "Things happen" else "p", "text": text})
        elif kind == "fn":
            self.a["footnotes"].append({"n": len(self.a["footnotes"]) + 1, "text": text})

    def handle_data(self, data):
        if self.buf is not None:
            self.buf.append(data)


def add_markers(a):
    """Split paragraphs into runs with {"fn": n} where footnote n is referenced. Returns markers found."""
    paras = [b for b in a["blocks"] if b["type"] == "p"]
    text = "\n".join(b["text"] for b in paras)
    nmax, pos_of, pos = len(a["footnotes"]), {}, 0
    for n in range(1, nmax + 1):
        m = re.compile(STRICT.format(n=n), re.M).search(text, pos)
        if m:
            pos_of[n] = (m.start(), m.end())
            pos = m.end()
    for n in range(1, nmax + 1):
        if n in pos_of:
            continue
        lo = max([e for k, (s0, e) in pos_of.items() if k < n], default=0)
        hi = min([s0 for k, (s0, e) in pos_of.items() if k > n], default=len(text))
        m = re.compile(RELAXED.format(n=n), re.M).search(text, lo, hi)
        if m:
            pos_of[n] = (m.start(), m.end())
    marks, off = sorted((s0, e, n) for n, (s0, e) in pos_of.items()), 0
    for b in paras:
        L = len(b["text"])
        mine = [(s0 - off, e - off, n) for s0, e, n in marks if off <= s0 < off + L]
        if mine:
            runs, cur = [], 0
            for s0, e, n in mine:
                if s0 > cur:
                    runs.append(b["text"][cur:s0])
                runs.append({"fn": n})
                cur = e
            if cur < L:
                runs.append(b["text"][cur:])
            b["runs"] = runs
        off += L + 1
    return len(pos_of)


def packed(a, aid, n):
    """The compact record the reader loads (same shape pack.py writes)."""
    blocks = [{"h": b["text"]} if b["type"] == "h" else {"r": b["runs"]} if b.get("runs") else {"p": b["text"]} for b in a["blocks"]]
    words = sum(len(b["text"].split()) for b in a["blocks"]) + sum(len(f["text"].split()) for f in a["footnotes"])
    return dict(id=aid, n=n, title=a["title"], dek=a["dek"], date=a["date"], url=a["url"],
                sections=[b["text"] for b in a["blocks"] if b["type"] == "h"], blocks=blocks,
                footnotes=a["footnotes"], disclaimer=a["disclaimer"], words=words)


def when(date):
    m = re.match(r"([A-Za-z]+) (\d+), (\d{4})", date or "")
    return dt.datetime.strptime(" ".join(m.groups()), "%B %d %Y").date() if m else None


def main():
    src = sys.argv[1]
    p = Articles()
    p.feed(open(src, encoding="utf-8").read())
    new = p.out
    problems = []
    for a in new:
        a["markersFound"] = add_markers(a)
        if a["markersFound"] != len(a["footnotes"]):
            problems.append(f'{a["title"]}: {a["markersFound"]} of {len(a["footnotes"])} footnote markers placed')
        for k in ("title", "date", "url"):
            if not a[k]:
                problems.append(f'{a["title"] or "(untitled)"}: missing {k}')
    print(f"parsed {len(new)} articles, {sum(len(a['footnotes']) for a in new)} footnotes, "
          f"{sum(a['markersFound'] for a in new)} markers placed")
    for x in problems:
        print("  note:", x)

    if "--check" in sys.argv:
        for a in new[:3]:
            print(json.dumps(packed(a, "a???", 0), ensure_ascii=False)[:600], "...")
        return

    dest = sys.argv[2]
    data = json.load(open(dest, encoding="utf-8"))
    arts = data["articles"]
    norm = lambda u: re.sub(r"[?#].*$", "", u or "").rstrip("/").lower()
    have = {norm(a["url"]) for a in arts if a.get("url")}
    fresh = [a for a in new if norm(a["url"]) not in have]
    if not fresh:
        print("nothing new: every article's URL is already in", dest)
        return
    next_id = max(int(a["id"][1:]) for a in arts) + 1
    next_n = max(int(a.get("n") or 0) for a in arts) + 1
    # Keep the collection's existing order (newest first or oldest first).
    d0, d1 = when(arts[0]["date"]), when(arts[-1]["date"])
    newest_first = bool(d0 and d1 and d0 >= d1)
    fresh.sort(key=lambda a: when(a["date"]) or dt.date.min)          # oldest first, so ids rise with date
    recs = [packed(a, "a%03d" % (next_id + i), next_n + i) for i, a in enumerate(fresh)]
    # Backup in a subfolder: encrypt.mjs publishes every private/*.json, but not subfolders.
    bdir = os.path.join(os.path.dirname(os.path.abspath(dest)), "backups")
    os.makedirs(bdir, exist_ok=True)
    shutil.copyfile(dest, os.path.join(bdir, os.path.basename(dest).replace(".json", f".before-{dt.date.today().isoformat()}.json")))
    data["articles"] = (recs[::-1] + arts) if newest_first else (arts + recs)
    json.dump(data, open(dest, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(f"added {len(recs)} articles ({recs[0]['id']}..{recs[-1]['id']}), {len(fresh) and len(new) - len(fresh)} already there; "
          f"{'newest' if newest_first else 'oldest'} first, now {len(data['articles'])} articles")


if __name__ == "__main__":
    main()
