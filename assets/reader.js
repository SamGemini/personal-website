// Reading pages: one checkable, note-taking section per company or article.
// Progress and notes are saved in this browser (localStorage); Export/Import moves them between devices.
(() => {
  const app = document.getElementById("app");
  const COLL = document.body.dataset.coll || null;
  const CHECK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="var(--accent-ink)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const KNOWN = { bluetorch: /^(deals|c\d{3})$/, moneystuff: /^a\d{3}$/, ideas: /^i\d{3,}$/, forsale: /^b\d{3,}$/ };
  const validId = (coll, id) => !!(KNOWN[coll] && KNOWN[coll].test(id));
  const sel = v => (window.CSS && CSS.escape) ? CSS.escape(String(v)) : String(v).replace(/["\\\]]/g, "\\$&");
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const safeUrl = u => /^https?:\/\//i.test(u || "") ? u : null;
  const fmt = n => n.toLocaleString("en-US");
  const cleanPct = p => Number.isFinite(p) ? Math.max(0, Math.min(100, Math.round(p))) : 0;

  // ------------------------------------------------------------------ progress store
  const Store = {
    state: {},
    listeners: new Set(),
    key: coll => "reading-desk:progress:" + coll,
    load(coll) {
      try { this.state[coll] = JSON.parse(localStorage.getItem(this.key(coll)) || "{}") || {}; }
      catch (e) { this.state[coll] = this.state[coll] || {}; }
      return this.state[coll];
    },
    get(coll, id) { return (this.state[coll] || {})[id] || { read: false, note: "" }; },
    set(coll, id, patch) {
      this.state[coll] = this.state[coll] || {};
      // A cleared item stays as {read:false, note:"", at} so the un-check reaches other devices.
      this.state[coll][id] = { ...this.get(coll, id), ...patch, at: new Date().toISOString() };
      this.save(coll);
      this.listeners.forEach(fn => fn(coll, id));
    },
    save(coll) {
      try {
        localStorage.setItem(this.key(coll), JSON.stringify(this.state[coll] || {}));
        this.ok = true;
      } catch (e) { this.ok = false; }
      Sync.schedule();
    },
    ok: true,
  };
  const readCount = coll => Object.entries(Store.state[coll] || {}).filter(([id, v]) => validId(coll, id) && v && v.read).length;

  // ------------------------------------------------------------------ sync across devices
  // Where the desk is served with its sync API (samgemini.fly.dev), the server keeps one encrypted copy
  // of this progress, under an id and key the browser derives from the desk's content key (vault.js).
  // The server never sees checkmarks or notes. Each item's newest change wins. Elsewhere (GitHub Pages)
  // the API is missing and progress stays in this browser only.
  const ROOT = document.documentElement.dataset.root || "./";
  const utf8 = new TextEncoder();
  const AD = utf8.encode("desk-sync");
  const toB64 = u8 => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const Sync = {
    on: false, v: 0, remote: {}, timer: null, queue: Promise.resolve(),
    async init(sync) {
      if (!sync || !sync.key || !sync.id || this.url) return;
      this.key = sync.key;
      this.url = ROOT + "api/desk-sync/" + sync.id;
      try { await this.pull(); } catch (e) { return; }   // no sync API on this host
      this.on = true;
      Store.listeners.forEach(fn => fn(COLL, null));   // redraw with the "syncs across devices" note
      this.run(() => this.push());
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") this.run(() => this.pull()); });
    },
    run(fn) { this.queue = this.queue.then(fn).catch(() => {}); return this.queue; },
    schedule() {
      if (!this.on) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.run(() => this.push()), 800);
    },
    snapshot() { const p = {}; Object.keys(KNOWN).forEach(c => p[c] = { ...Store.load(c) }); return p; },
    // True when this browser has an item the server copy lacks or has an older version of.
    ahead() {
      return Object.keys(KNOWN).some(c => Object.entries(Store.load(c)).some(([id, v]) => {
        const r = (this.remote[c] || {})[id];
        return validId(c, id) && v && (!r || String(v.at || "") > String(r.at || "") || (v.pct || 0) > (r.pct || 0));
      }));
    },
    // Newest change per item wins, except reading depth: the furthest point any device reached wins.
    // Returns true if anything here changed.
    merge(remote) {
      let any = false;
      for (const coll of Object.keys(KNOWN)) {
        const items = remote[coll];
        if (!items || typeof items !== "object") continue;
        const mine = Store.load(coll);
        let dirty = false;
        for (const [id, v] of Object.entries(items)) {
          if (!validId(coll, id) || !v || typeof v !== "object") continue;
          const cur = mine[id];
          const pct = Math.max((cur && cur.pct) || 0, cleanPct(v.pct));
          if (cur && String(cur.at || "") >= String(v.at || "")) {
            if (pct > (cur.pct || 0)) { cur.pct = pct; dirty = true; }
            continue;
          }
          mine[id] = { read: v.read === true, note: typeof v.note === "string" ? v.note : "", at: typeof v.at === "string" ? v.at : undefined, ...(pct ? { pct } : {}) };
          dirty = true;
        }
        if (dirty) { Store.save(coll); Store.listeners.forEach(fn => fn(coll, null)); any = true; }
      }
      return any;
    },
    async decode(rec) {
      if (!rec || !rec.blob) return {};
      const buf = fromB64(rec.blob);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12), additionalData: AD }, this.key, buf.slice(12));
      const data = JSON.parse(new TextDecoder().decode(plain));
      return data && data.progress && typeof data.progress === "object" ? data.progress : {};
    },
    async encode(progress) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AD }, this.key, utf8.encode(JSON.stringify({ v: 1, progress }))));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv); out.set(ct, 12);
      return toB64(out);
    },
    async accept(rec) {
      const remote = await this.decode(rec);
      this.v = rec.v || 0;
      this.remote = remote;
      this.merge(remote);
    },
    async pull() {
      const res = await fetch(this.url, { cache: "no-store" });
      if (!res.ok || !/json/.test(res.headers.get("content-type") || "")) throw new Error("no sync API here");
      await this.accept(await res.json());
    },
    async push(tries = 3) {
      if (!this.ahead()) return;
      const progress = this.snapshot();
      const res = await fetch(this.url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ v: this.v, blob: await this.encode(progress) }) });
      if (res.status === 409 && tries > 1) { await this.accept(await res.json()); return this.push(tries - 1); }   // another device saved first
      if (!res.ok) throw new Error("sync save failed: HTTP " + res.status);
      this.v = (await res.json()).v;
      this.remote = progress;
    },
  };

  // Another tab changed progress: pick it up.
  window.addEventListener("storage", e => {
    if (!e.key || !e.key.startsWith("reading-desk:progress:")) return;
    const coll = e.key.slice("reading-desk:progress:".length);
    if (!KNOWN[coll]) return;
    Store.load(coll);
    Store.listeners.forEach(fn => fn(coll, null));
  });

  function exportProgress(colls) {
    const data = { app: "reading-desk", version: 1, exportedAt: new Date().toISOString(), progress: {} };
    colls.forEach(c => data.progress[c] = Store.load(c));
    const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "reading-desk-progress-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function importProgress(file, done) {
    const r = new FileReader();
    r.onload = () => {
      let data;
      try { data = JSON.parse(r.result); } catch (e) { done("That file isn't a progress backup."); return; }
      if (!data || data.app !== "reading-desk" || typeof data.progress !== "object" || !data.progress) { done("That file isn't a progress backup."); return; }
      let n = 0, skipped = 0;
      try {
        for (const coll of Object.keys(KNOWN)) {
          const items = data.progress[coll];
          if (!items || typeof items !== "object") continue;
          const mine = Store.load(coll);
          for (const [id, v] of Object.entries(items)) {
            if (!validId(coll, id) || !v || typeof v !== "object") { skipped++; continue; }
            const cur = mine[id] || { read: false, note: "" };
            const a = String(cur.note || "").trim();
            const b = typeof v.note === "string" ? v.note.trim() : "";
            const note = !a ? b : !b || a === b ? a : a + "\n\n---\n" + b;
            const pct = Math.max(cur.pct || 0, cleanPct(v.pct));
            mine[id] = { read: !!(cur.read || v.read === true), note, at: cur.at || (typeof v.at === "string" ? v.at : undefined), ...(pct ? { pct } : {}) };
            n++;
          }
          Store.save(coll);
          Store.listeners.forEach(fn => fn(coll, null));
        }
      } catch (e) {
        done("Couldn't import that file: " + (e.message || e));
        return;
      }
      done(`Imported ${n} saved section${n === 1 ? "" : "s"}${skipped ? ` (skipped ${skipped} unrecognised)` : ""}.`);
    };
    r.onerror = () => done("Couldn't read that file.");
    r.readAsText(file);
  }

  function backupHtml() {
    return `<span class="backup">
      <button class="linkbtn" data-export>Export progress</button>
      <label class="linkbtn" for="import-file">Import progress</label>
      <input id="import-file" type="file" accept="application/json,.json" hidden>
      <span class="store-note" data-backup-msg></span>
    </span>`;
  }

  function bindBackup(root, colls) {
    root.querySelector("[data-export]").addEventListener("click", () => exportProgress(colls));
    const input = root.querySelector("#import-file");
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      if (!f) return;
      importProgress(f, msg => { root.querySelector("[data-backup-msg]").textContent = msg; input.value = ""; });
    });
  }

  // ------------------------------------------------------------------ home
  // Each tile gets a logo and a colour of its own (site.css keys the colour off data-id), so the
  // destinations can be told apart at a glance. Ids without a logo fall back to a plain one.
  const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const LOGO = {
    bluetorch: svg('<path d="M12 2.5c1 2.6 4 4.3 4 7.6a4 4 0 0 1-8 0c0-1.5.7-2.6 1.6-3.4.2 1.2.9 1.9 1.6 2.1-.3-2.3.1-4.6.8-6.3z"/><path d="M9.7 16.5h4.6l-.9 5h-2.8z"/>'),
    moneystuff: svg('<rect x="3" y="6.5" width="18" height="11" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M6.6 9.6v.01M17.4 14.4v.01"/>'),
    ideas: svg('<path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.3 1.1 2.2h5c0-.9.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/><path d="M9.5 18.5h5M10.5 21h3"/>'),
    forsale: svg('<path d="M3 10l1.8-5.5h14.4L21 10a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z"/><path d="M4.5 12.6V20h15v-7.4M10 20v-4.5h4V20"/>'),
    leer: svg('<path d="M2.8 6h9.4M7.5 3.8V6M10.4 6c-.7 3.5-3 6.5-7 8.6M5.2 9.3c1.2 2.2 3.1 4 5.6 5"/><path d="M12.6 20.4l4.3-10.2 4.3 10.2M14.1 16.9h5.6"/>'),
    rc: svg('<path d="M20 11a8 8 0 0 0-14.6-4.5M4.5 3.5v3.6h3.6M4 13a8 8 0 0 0 14.6 4.5M19.5 20.5v-3.6h-3.6"/>'),
    spending: svg('<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3"/><path d="M4 7.5V17a2 2 0 0 0 2 2h14V8H6.5A2.5 2.5 0 0 1 4 7.5z"/><path d="M16.5 13.5v.01"/>'),
    _reader: svg('<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>'),
    // Section headings: a desk lamp for Reading, a grid for Apps.
    _reading: svg('<g transform="translate(12 12) scale(1.45) translate(-10.45 -13.45)" stroke-width="1.3"><path d="M4.5 20h7.5M8 20 5.8 13.4l4.6-5"/><path d="M11.6 6.9 16.4 8.8 11.2 14 9.3 9.2z" fill="currentColor"/></g>'),
    _apps: svg('<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>'),
    _link: svg('<path d="M10 6H6v12h12v-4"/><path d="M14 4h6v6M20 4l-9 9"/>'),
  };
  // The spending tracker's page exists only where the site is served with its own server
  // (samgemini.fly.dev), the same place the sync API lives, so its tile appears only there.
  const SPENDING = { id: "spending", title: "Spending", blurb: "Household budget, by month and by trip" };

  async function startHome(key, load, sync) {
    const manifest = await load("manifest");
    // Entries with a `url` are links to outside apps (e.g. Leer): no reader page, no read count.
    const readers = manifest.collections.filter(c => !safeUrl(c.url));
    readers.forEach(c => Store.load(c.id));
    const tile = c => {
      const ext = safeUrl(c.url), total = Number(c.total) || 0, n = ext ? 0 : readCount(c.id);
      return `<li><a class="tile" data-id="${esc(c.id)}" href="${esc(ext || (/^[a-z0-9-]+\/$/.test(c.path) ? c.path : "./"))}"${ext ? ' rel="noopener noreferrer"' : ""}>
          <span class="logo">${LOGO[c.id] || (ext ? LOGO._link : LOGO._reader)}</span>
          <span class="tx"><span class="t">${esc(c.title)}</span><span class="s">${esc(c.blurb)}</span></span>
          <span class="go" aria-hidden="true">${ext ? "↗" : "→"}</span>
          ${ext ? "" : `<span class="pg"><span class="bar"><i style="width:${total ? Math.min(100, 100 * n / total).toFixed(1) : 0}%"></i></span><span class="num">${fmt(n)}/${fmt(total)} read</span></span>`}</a></li>`;
    };
    const shelf = (label, logo, list) => list.length ? `<h2 class="label shelf-label">${logo}${label}</h2><ul class="shelf">${list.map(tile).join("")}</ul>` : "";
    const draw = () => {
      const apps = manifest.collections.filter(c => safeUrl(c.url));
      if (Sync.on && !apps.some(c => c.id === SPENDING.id)) apps.push({ ...SPENDING, url: new URL(ROOT + "spending", location.href).href });
      app.className = "wrap home";
      app.innerHTML = `<div class="topline"><h1 style="margin:0">Reading Desk</h1><button class="linkbtn" data-lock>Lock</button></div>
        ${shelf("Reading", LOGO._reading, readers)}${shelf("Apps", LOGO._apps, apps)}
        <div style="margin-top:2rem">${backupHtml()}</div>`;
      app.querySelector("[data-lock]").addEventListener("click", () => Vault.lock());
      bindBackup(app, readers.map(c => c.id));
    };
    Store.listeners.add(() => draw());
    draw();
    Sync.init(sync);
  }

  // ------------------------------------------------------------------ reader data
  function build(coll, data) {
    const items = [];
    if (coll === "bluetorch") {
      items.push({
        id: "deals", group: "Part one", title: "Blue Torch deal history",
        sub: `${data.deals.length} financings, 2018–2026`, meta: [],
        hay: ("blue torch deal history " + data.deals.map(d => [d.company, d.sector, d.structure, d.note].join(" ")).join(" ")).toLowerCase(),
        render: () => renderDeals(data),
      });
      for (const c of data.companies) {
        const tierName = data.tiers[c.tierLetter] || c.tierLetter;
        items.push({
          id: c.id, group: "Part two · " + tierName.replace(/\s*\(\d+\)$/, ""), tier: c.tierLetter,
          title: c.name, sub: c.ticker,
          meta: [c.fit != null ? `Fit ${c.fit}/10` : "Unscored", `PDF p. ${c.page}`],
          hay: [c.name, c.ticker, c.descriptor, ...c.fields.map(f => f.text)].join(" ").toLowerCase(),
          render: () => renderCompany(c),
        });
      }
    } else if (coll === "ideas") {
      // Half Baked ideas and Construction Physics essays, each with Claude's take (verdict -> A/B/C chip).
      for (const x of data.items) {
        const v = VERDICT[x.take && x.take.verdict] || null;
        items.push({
          id: x.id, title: x.title, sub: x.tagline || "", group: x.source,
          tier: v && v.tier, tierLabel: v && v.label, cat: x.category,
          meta: [shortDate(isoToLong(x.date)), x.kind, x.category],
          hay: [x.title, x.tagline, x.source, x.category, ...x.sections.flatMap(s => [s.heading, ...s.paras]),
                x.take ? [x.take.take, ...(x.take.risks || []), ...(x.take.opportunities || [])].join(" ") : ""].join(" ").toLowerCase(),
          render: () => renderIdea(x),
        });
      }
    } else if (coll === "forsale") {
      for (const x of data.items) {
        const v = VERDICT[x.take && x.take.verdict] || null;
        const money = [x.priceText || "Price n/a", x.cashflowText, x.multiple ? `${x.multiple}×` : ""].filter(Boolean);
        items.push({
          id: x.id, title: x.title, sub: [x.industry, x.location].filter(Boolean).join(" · "),
          tier: v && v.tier, tierLabel: v && v.label, cat: x.industry,
          meta: [...money, shortDate(isoToLong(x.date)), x.source],
          hay: [x.title, x.industry, x.location, x.source, x.financing, ...(x.highlights || []), ...(x.description || []),
                x.take ? [x.take.take, ...(x.take.questions || []), ...(x.take.risks || [])].join(" ") : ""].join(" ").toLowerCase(),
          render: () => renderListing(x),
        });
      }
    } else {
      for (const a of data.articles) {
        const mins = Math.max(1, Math.round(a.words / 230));
        items.push({
          id: a.id, title: a.title, sub: a.dek,
          meta: [shortDate(a.date), `${fmt(a.words)} words`, `${mins} min`],
          hay: [a.title, a.dek, ...a.blocks.map(b => b.h || b.p || (b.r || []).map(x => typeof x === "string" ? x : "").join(""))].join(" ").toLowerCase(),
          render: () => renderArticle(a),
        });
      }
    }
    return { data, items, index: Object.fromEntries(items.map(i => [i.id, i])) };
  }

  // Claude's verdict on an idea or listing, shown with the tier chip colors (green / blue / grey).
  const VERDICT = {
    "Promising": { tier: "A", label: "Promising" }, "Worth watching": { tier: "B", label: "Worth watching" },
    "Worth a call": { tier: "A", label: "Worth a call" }, "Maybe": { tier: "B", label: "Maybe" },
    "Pass": { tier: "C", label: "Pass" },
  };
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function isoToLong(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || "");
    return m ? `${MONTHS[+m[2] - 1]} ${+m[3]}, ${m[1]}` : (s || "");
  }

  function shortDate(s) {
    const m = /^([A-Za-z]+) (\d+), (\d{4})/.exec(s || "");
    return m ? `${m[1].slice(0, 3)} ${m[2]}, ${m[3]}` : (s || "");
  }

  // ------------------------------------------------------------------ renderers
  function sourcesHtml(list) {
    if (!list || !list.length) return "";
    return '<ul class="sources">' + list.map(s => {
      const u = safeUrl(s.url);
      return "<li>" + (u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(s.label || u)}</a>` : `<span>${esc(s.label)}</span>`) + "</li>";
    }).join("") + "</ul>";
  }

  function renderCompany(c) {
    const fields = c.fields.filter(f => f.label !== "Review Note").map(f =>
      `<div class="field"><dt class="label">${esc(f.label)}</dt><dd>${esc(f.text)}</dd></div>`).join("");
    const review = c.fields.filter(f => f.label === "Review Note").map(f =>
      `<div class="review"><span class="label">Review note · unapplied reviewer corrections</span><p>${esc(f.text)}</p></div>`).join("");
    return `<p class="descriptor">${esc(c.descriptor)}</p>
      <dl class="fields">${fields}</dl>
      ${review}
      <div><div class="label" style="margin-bottom:.4rem">Sources</div>${sourcesHtml(c.sources)}</div>`;
  }

  function renderDeals(data) {
    return data.dealSections.map((sec, i) => {
      const deals = data.deals.filter(d => d.section === i);
      return `<section class="deal-sec"><h3>${esc(sec.title)} <span class="num" style="color:var(--muted);font-weight:400">(${deals.length})</span></h3>
        ${sec.blurb ? `<p>${esc(sec.blurb)}</p>` : ""}
        ${deals.map(d => `<div class="deal">
          <div class="deal-top"><span class="num label">${esc(d.date)}</span><b>${esc(d.company)}</b></div>
          <div class="deal-grid">
            <div><span class="label">Sector</span><span>${esc(d.sector)}</span></div>
            <div><span class="label">Structure</span><span>${esc(d.structure)}</span></div>
            <div><span class="label">Size</span><span>${esc(d.size)}</span></div>
            <div><span class="label">Blue Torch role</span><span>${esc(d.role)}</span></div>
          </div>
          ${d.note ? `<p>${esc(d.note)}</p>` : ""}
          ${sourcesHtml(d.sources)}
        </div>`).join("")}</section>`;
    }).join("");
  }

  function renderArticle(a) {
    const body = a.blocks.map(b => {
      if (b.h) return `<h3>${esc(b.h)}</h3>`;
      if (b.p) return `<p>${esc(b.p)}</p>`;
      return "<p>" + b.r.map(x => typeof x === "string" ? esc(x)
        : `<button class="fnref" data-fn="${esc(x.fn)}" aria-label="Footnote ${esc(x.fn)}">${esc(x.fn)}</button>`).join("") + "</p>";
    }).join("");
    const fns = a.footnotes.length ? `<div class="footnotes"><div class="label">Footnotes</div><ol>${a.footnotes.map(f =>
      `<li data-fnli="${esc(f.n)}" value="${esc(f.n)}">${esc(f.text).replace(/\n\n/g, "<br><br>")} <button class="fnback" data-fnback="${esc(f.n)}" aria-label="Back to text">↩</button></li>`).join("")}</ol></div>` : "";
    const u = safeUrl(a.url);
    return `<div class="article">
      <p class="src">${esc(a.date)}${u ? ` · <a href="${esc(u)}" target="_blank" rel="noopener noreferrer">Open on Bloomberg</a>` : ""}</p>
      ${body}${fns}
      ${a.disclaimer ? `<p class="disclaimer">${esc(a.disclaimer)}</p>` : ""}
    </div>`;
  }

  function takeHtml(t) {
    if (!t) return "";
    const v = VERDICT[t.verdict];
    const list = (label, arr) => arr && arr.length
      ? `<div class="take-list"><span class="label">${label}</span><ul>${arr.map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "";
    return `<section class="take">
      <div class="take-top"><span class="label">Claude’s take</span>${v ? `<span class="tier ${v.tier}">${esc(v.label)}</span>` : ""}</div>
      <p>${esc(t.take)}</p>
      ${list("Opportunities", t.opportunities)}${list("Ask the seller", t.questions)}${list("Risks", t.risks)}
    </section>`;
  }
  const linksHtml = list => sourcesHtml(list.filter(l => l && safeUrl(l.url)));

  function renderIdea(x) {
    const body = x.sections.map(s => (s.heading ? `<h3>${esc(s.heading)}</h3>` : "") + s.paras.map(p => `<p>${esc(p)}</p>`).join("")).join("");
    const links = [{ label: x.source === "Construction Physics" ? "Read the essay" : "Read online", url: x.url }, ...(x.links || [])];
    return `${takeHtml(x.take)}
      <div class="article">
        <p class="src">${esc(isoToLong(x.date))} · ${esc(x.source)} · ${esc(x.kind)}</p>
        ${x.tagline ? `<p class="dek">${esc(x.tagline)}</p>` : ""}
        ${body}
      </div>
      ${linksHtml(links)}`;
  }

  function renderListing(x) {
    const f = (label, val) => val ? `<div class="field"><dt class="label">${label}</dt><dd>${esc(val)}</dd></div>` : "";
    return `<dl class="fields">
        ${f("Asking price", x.priceText)}${f("Revenue", x.revenueText)}${f("Cash flow", x.cashflowText)}
        ${f("Multiple", x.multiple ? `${x.multiple}× ${x.cashflowType || "cash flow"}` : "")}
        ${f("Location", x.location)}${f("Industry", x.industry)}${f("Financing", x.financing)}
        ${f("Listed", `${isoToLong(x.date)} · ${x.source}${x.offMarket ? " · off-market" : ""}`)}
      </dl>
      ${takeHtml(x.take)}
      ${x.highlights && x.highlights.length ? `<ul class="highlights">${x.highlights.map(h => `<li>${esc(h)}</li>`).join("")}</ul>` : ""}
      ${(x.description || []).map(p => `<p class="descriptor">${esc(p)}</p>`).join("")}
      ${linksHtml([{ label: "Listing", url: x.link }, { label: "Newsletter issue", url: x.emailUrl }])}`;
  }

  // ------------------------------------------------------------------ reader view
  const view = { filter: "all", tier: "all", cat: "all", q: "", open: null };
  let R = null; // { data, items, index }

  // ------------------------------------------------------------------ reading depth (Money Stuff)
  // While an article is open, a ring shows how far the bottom of the screen has got through the article
  // text. The furthest point reached is saved per article (and synced), and the list shows it for
  // unread articles once it passes 20%.
  const DEPTH = COLL === "moneystuff";
  const RING_ZONE = 96;   // the ring shows while the article text reaches into this bottom strip, so it never covers the notes or buttons
  const ringSvg = (p, w) => `<svg viewBox="0 0 36 36" aria-hidden="true"><circle class="ring-track" cx="18" cy="18" r="15" stroke-width="${w}"/>` +
    `<circle class="ring-fill" cx="18" cy="18" r="15" stroke-width="${w}" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${100 - p}" transform="rotate(-90 18 18)"/></svg>`;
  const depthChip = s => DEPTH && !s.read && (s.pct || 0) >= 20
    ? `<span class="pct-chip" title="Read ${s.pct}% of the way down">${ringSvg(s.pct, 5)}${s.pct}%</span>` : "";
  let ring = null, depthRaf = 0;
  function trackDepth() {
    if (!DEPTH || !R) return;
    const el = view.open && app.querySelector(`[data-item="${sel(view.open)}"]`);
    const art = el && el.querySelector(".article");
    const r = art && art.getBoundingClientRect();
    const onScreen = r && r.height > 0 && r.top < innerHeight && r.bottom > 0;
    if (!ring) {
      ring = document.createElement("div");
      ring.className = "reading-ring";
      ring.setAttribute("aria-hidden", "true");
      ring.innerHTML = ringSvg(0, 3.5) + `<span class="ring-num">0%</span>`;
      document.body.appendChild(ring);
    }
    if (!onScreen) { ring.classList.remove("show"); return; }
    const saved = Store.get(COLL, view.open).pct || 0;
    const best = Math.max(saved, cleanPct(100 * (innerHeight - r.top) / r.height));
    ring.querySelector(".ring-fill").setAttribute("stroke-dashoffset", String(100 - best));
    ring.querySelector(".ring-num").textContent = best + "%";
    ring.classList.toggle("show", r.bottom > innerHeight - RING_ZONE);
    if (best >= saved + 2 || (best === 100 && saved < 100)) Store.set(COLL, view.open, { pct: best });
  }
  if (DEPTH) {
    const onScroll = () => { if (!depthRaf) depthRaf = requestAnimationFrame(() => { depthRaf = 0; trackDepth(); }); };
    addEventListener("scroll", onScroll, { passive: true });
    addEventListener("resize", onScroll);
  }

  async function startReader(key, load, sync) {
    app.innerHTML = `<div class="loading">Decrypting…</div>`;
    const data = await load(COLL);
    Store.load(COLL);
    R = build(COLL, data);
    document.title = (data.heading || "Reading") + " · Reading Desk";
    app.className = "wrap reader";
    app.innerHTML = readerShell(data);
    bindReader();
    drawList();
    Sync.init(sync);
  }

  function chartsHtml(charts) {
    if (!charts || !charts.length) return "";
    return `<div class="charts">${charts.map(c => {
      const max = Math.max(1, ...c.rows.map(r => Number(r[1]) || 0));
      return `<figure class="chart"><figcaption class="label">${esc(c.title)}</figcaption>
        ${c.rows.map(r => `<div class="chart-row"><span class="chart-label">${esc(r[0])}</span>
          <span class="chart-bar"><i style="width:${(100 * (Number(r[1]) || 0) / max).toFixed(1)}%"></i></span>
          <span class="num">${esc(r[1])}</span></div>`).join("")}
      </figure>`;
    }).join("")}</div>`;
  }

  function readerShell(d) {
    let intro = "", tierSeg = "";
    if (COLL === "bluetorch") {
      intro = `<div class="label">${esc(d.kicker)}</div><h1>${esc(d.title)}</h1>
        <p class="lede">${esc(d.summary)}</p>
        <details class="about"><summary>About this deal book</summary><div class="about-body">
          <div class="stats">${d.stats.map(s => `<div><b>${esc(s.value)}</b><span class="label">${esc(s.label)}</span></div>`).join("")}</div>
          <p>${esc(d.compiled)}</p>
          ${chartsHtml(d.charts)}
          ${d.pipelineIntro.map(p => `<p>${esc(p)}</p>`).join("")}
          ${chartsHtml(d.pipelineCharts)}
          ${d.endMatter.map(p => `<p>${esc(p)}</p>`).join("")}
        </div></details>`;
      const counts = { A: 0, B: 0, C: 0 };
      d.companies.forEach(c => counts[c.tierLetter] = (counts[c.tierLetter] || 0) + 1);
      tierSeg = `<div class="seg" role="group" aria-label="Tier">
        <button data-tier="all" aria-pressed="true">All tiers</button>
        ${["A", "B", "C"].map(t => `<button data-tier="${t}" aria-pressed="false" title="${esc(d.tiers[t] || t)}">${t} <span class="num">${counts[t]}</span></button>`).join("")}
      </div>`;
    } else if (COLL === "ideas" || COLL === "forsale") {
      intro = `<div class="label">${esc(d.kicker || "")}</div><h1>${esc(d.heading || "")}</h1>
        <p class="lede">${esc(d.lede || "")}</p>`;
      // Verdict filter (the tier buttons, relabelled) and a category / industry menu.
      const order = COLL === "ideas" ? ["Promising", "Worth watching", "Pass"] : ["Worth a call", "Maybe", "Pass"];
      const counts = {};
      R.items.forEach(it => { if (it.tier) counts[it.tier] = (counts[it.tier] || 0) + 1; });
      tierSeg = `<div class="seg" role="group" aria-label="Verdict">
        <button data-tier="all" aria-pressed="true">All</button>
        ${order.map(v => VERDICT[v]).map(v => `<button data-tier="${v.tier}" aria-pressed="false">${esc(v.label)} <span class="num">${counts[v.tier] || 0}</span></button>`).join("")}
      </div>`;
      const cats = {};
      R.items.forEach(it => { if (it.cat) cats[it.cat] = (cats[it.cat] || 0) + 1; });
      tierSeg += `<select class="search cat" data-cat aria-label="${COLL === "ideas" ? "Category" : "Industry"}">
        <option value="all">${COLL === "ideas" ? "All categories" : "All industries"}</option>
        ${Object.keys(cats).sort().map(c => `<option value="${esc(c)}">${esc(c)} (${cats[c]})</option>`).join("")}
      </select>`;
    } else {
      intro = `<div class="label">${esc(d.kicker || "")}</div><h1>${esc(d.heading || "")}</h1>
        <p class="lede">${d.articles.length} newsletters, newest first: ${esc(shortDate(d.articles[0].date))} back to ${esc(shortDate(d.articles[d.articles.length - 1].date))}.</p>`;
    }
    return `<div class="topline"><a class="back" href="../">← Reading Desk</a><button class="linkbtn" data-lock>Lock</button></div>
      ${intro}
      <div class="progress">
        <div class="progress-line"><span><b class="num" data-read>0</b> of <span class="num">${R.items.length}</span> read</span>${backupHtml()}</div>
        <div class="bar"><i data-bar></i></div>
        <div class="store-note" data-store></div>
      </div>
      <div class="toolbar">
        <input class="search" id="search" type="search" placeholder="Search ${({ bluetorch: "companies", ideas: "ideas", forsale: "businesses" })[COLL] || "articles"}…" aria-label="Search">
        <div class="seg" role="group" aria-label="Show">
          <button data-filter="all" aria-pressed="true">All</button>
          <button data-filter="unread" aria-pressed="false">Unread</button>
          <button data-filter="read" aria-pressed="false">Read</button>
        </div>
        ${tierSeg}
        <button class="btn" data-next>Next unread</button>
      </div>
      <div class="count" data-count></div>
      <div class="list" data-list></div>`;
  }

  function itemHead(it) {
    const s = Store.get(COLL, it.id);
    const tierChip = /^[ABC]$/.test(it.tier || "") ? `<span class="tier ${it.tier}">${esc(it.tierLabel || "Tier " + it.tier)}</span>` : "";
    const metas = it.meta.map(m => `<span class="m">${esc(m)}</span>`).join("");
    const note = s.note && s.note.trim() ? `<span class="has-note">✎ Note</span>` : "";
    const subIsDek = COLL === "moneystuff";
    return `<div class="item-head">
      <button class="check" role="checkbox" aria-checked="${s.read ? "true" : "false"}" data-check="${esc(it.id)}" aria-label="Mark “${esc(it.title)}” as read">${CHECK}</button>
      <button class="toggle" data-toggle="${esc(it.id)}" aria-expanded="${view.open === it.id}" aria-controls="body-${esc(it.id)}">
        <span class="item-title">${esc(it.title)}</span>
        ${it.sub ? `<span class="item-sub">${subIsDek ? `<span class="dek">${esc(it.sub)}</span>` : esc(it.sub)}</span>` : ""}
        <span class="meta">${tierChip}${metas}${depthChip(s)}${note}</span>
      </button>
    </div>`;
  }

  function visibleItems(filter = view.filter) {
    const q = view.q.trim().toLowerCase();
    return R.items.filter(it => {
      const s = Store.get(COLL, it.id);
      if (filter === "read" && !s.read) return false;
      if (filter === "unread" && s.read) return false;
      if (view.tier !== "all" && it.tier !== view.tier) return false;
      if (view.cat !== "all" && it.cat !== view.cat) return false;
      if (q && !q.split(/\s+/).every(w => it.hay.includes(w) || (s.note || "").toLowerCase().includes(w))) return false;
      return true;
    });
  }

  function bindReader() {
    const search = app.querySelector("#search");
    let t;
    search.addEventListener("input", () => {
      clearTimeout(t);
      t = setTimeout(() => { view.q = search.value; drawList(); }, 150);
    });
    app.querySelector("[data-lock]").addEventListener("click", () => Vault.lock());
    bindBackup(app, [COLL]);
    const cat = app.querySelector("[data-cat]");
    if (cat) cat.addEventListener("change", () => { view.cat = cat.value; drawList(); });
    app.addEventListener("click", e => {
      const b = e.target.closest("button");
      if (!b || !app.contains(b)) return;
      if (b.dataset.filter) { view.filter = b.dataset.filter; drawList(); syncSeg(); }
      else if (b.dataset.tier) { view.tier = b.dataset.tier; drawList(); syncSeg(); }
      else if (b.hasAttribute("data-next")) openNextUnread(null);
      else if (b.dataset.check) {
        const s = Store.get(COLL, b.dataset.check);
        Store.set(COLL, b.dataset.check, { read: !s.read });
      }
      else if (b.dataset.toggle) toggle(b.dataset.toggle);
      else if (b.dataset.done) {
        Store.set(COLL, b.dataset.done, { read: true });
        openNextUnread(b.dataset.done);
      }
      else if (b.dataset.collapse) toggle(b.dataset.collapse);
      else if (b.dataset.fn) {
        const li = b.closest(".item").querySelector(`[data-fnli="${sel(b.dataset.fn)}"]`);
        if (li) { li.scrollIntoView({ block: "center" }); flash(li); }
      }
      else if (b.dataset.fnback) {
        const ref = b.closest(".item").querySelector(`.fnref[data-fn="${sel(b.dataset.fnback)}"]`);
        if (ref) { ref.scrollIntoView({ block: "center" }); ref.focus({ preventScroll: true }); }
      }
    });
    app.addEventListener("input", e => {
      const ta = e.target;
      if (!ta.dataset || !ta.dataset.note) return;
      setSaveState(ta.dataset.note, "Editing…");
      clearTimeout(ta._t);
      ta._t = setTimeout(() => saveNote(ta), 500);
    });
    app.addEventListener("focusout", e => {
      const ta = e.target;
      if (!ta.dataset || !ta.dataset.note) return;
      clearTimeout(ta._t);
      if ((Store.get(COLL, ta.dataset.note).note || "") !== ta.value) saveNote(ta);
    });
    Store.listeners.add(onStoreChange);
  }

  function saveNote(ta) {
    Store.set(COLL, ta.dataset.note, { note: ta.value });
    setSaveState(ta.dataset.note, !Store.ok ? "Couldn't save: this browser is blocking storage" : Sync.on ? "Saved" : "Saved in this browser");
  }
  function setSaveState(id, text) {
    const el = app.querySelector(`[data-save="${sel(id)}"]`);
    if (el) el.textContent = text;
  }

  function flash(el) { el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1200); }

  function syncSeg() {
    app.querySelectorAll("[data-filter]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.filter === view.filter)));
    app.querySelectorAll("[data-tier]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.tier === view.tier)));
  }

  function drawList() {
    const list = app.querySelector("[data-list]");
    const vis = visibleItems();
    const total = R.items.length;
    const noun = ({ ideas: "ideas and essays", forsale: "businesses" })[COLL] || "sections";
    app.querySelector("[data-count]").textContent = vis.length === total ? `${total} ${noun}` : `Showing ${vis.length} of ${total}`;
    if (!vis.length) { list.innerHTML = `<div class="empty">Nothing matches. Clear the search or switch the filter.</div>`; updateProgress(); return; }
    let html = "", group = null;
    const groupSize = {};
    vis.forEach(x => { if (x.group) groupSize[x.group] = (groupSize[x.group] || 0) + 1; });
    for (const it of vis) {
      if (it.group && it.group !== group) {
        group = it.group;
        html += `<div class="group-title"><span class="label">${esc(group)}</span><span class="label num">${groupSize[group]}</span></div>`;
      }
      html += `<article class="item${Store.get(COLL, it.id).read ? " read" : ""}" data-item="${esc(it.id)}">${itemHead(it)}</article>`;
    }
    list.innerHTML = html;
    if (view.open) {
      const el = list.querySelector(`[data-item="${sel(view.open)}"]`);
      if (el) expand(el, false); else view.open = null;
    }
    updateProgress();
  }

  function expand(el, scroll) {
    const it = R.index[el.dataset.item];
    el.classList.add("open");
    el.querySelector("[data-toggle]").setAttribute("aria-expanded", "true");
    let body = el.querySelector(".item-body");
    if (!body) {
      const s = Store.get(COLL, it.id);
      body = document.createElement("div");
      body.className = "item-body";
      body.id = "body-" + it.id;
      body.innerHTML = it.render() + `
        <div class="notes">
          <div class="notes-head"><label class="label" for="note-${esc(it.id)}">Notes</label><span class="save-state" data-save="${esc(it.id)}"></span></div>
          <textarea id="note-${esc(it.id)}" data-note="${esc(it.id)}" rows="3" placeholder="Anything worth remembering…">${esc(s.note || "")}</textarea>
        </div>
        <div class="body-foot">
          <button class="btn ghost" data-collapse="${esc(it.id)}">Close</button>
          <button class="btn" data-done="${esc(it.id)}">${s.read ? "Next unread" : "Mark read · next unread"}</button>
        </div>`;
      el.appendChild(body);
    }
    if (scroll) {
      const bar = app.querySelector(".toolbar");
      const sticky = bar && getComputedStyle(bar).position === "sticky";
      el.style.scrollMarginTop = ((sticky ? bar.offsetHeight : 0) + 8) + "px";
      el.scrollIntoView({ block: "start" });
    }
    trackDepth();
  }

  function collapse(el) {
    el.classList.remove("open");
    el.querySelector("[data-toggle]").setAttribute("aria-expanded", "false");
    const body = el.querySelector(".item-body");
    if (body) body.remove();
    trackDepth();
  }

  function toggle(id) {
    const list = app.querySelector("[data-list]");
    const el = list.querySelector(`[data-item="${sel(id)}"]`);
    if (!el) return;
    if (view.open === id) { collapse(el); view.open = null; return; }
    if (view.open) { const prev = list.querySelector(`[data-item="${sel(view.open)}"]`); if (prev) collapse(prev); }
    view.open = id;
    expand(el, true);
  }

  function openNextUnread(afterId) {
    // Walk the whole list in order; search and tier still apply, the read filter doesn't.
    const order = visibleItems("all");
    const i = afterId ? order.findIndex(x => x.id === afterId) : -1;
    const unread = x => !Store.get(COLL, x.id).read;
    const next = order.slice(i + 1).find(unread) || order.slice(0, Math.max(i, 0)).find(unread);
    const list = app.querySelector("[data-list]");
    if (!next) {
      if (view.open) { const el = list.querySelector(`[data-item="${sel(view.open)}"]`); if (el) collapse(el); view.open = null; }
      app.querySelector("[data-count]").textContent = "Everything here is read.";
      return;
    }
    if (!list.querySelector(`[data-item="${sel(next.id)}"]`)) {
      if (view.filter === "read") { view.filter = "all"; syncSeg(); }
      drawList();
    }
    if (view.open !== next.id) toggle(next.id);
  }

  function updateProgress() {
    const total = R.items.length;
    const r = R.items.filter(it => Store.get(COLL, it.id).read).length;
    app.querySelector("[data-read]").textContent = r;
    app.querySelector("[data-bar]").style.width = (total ? (100 * r / total) : 0) + "%";
    app.querySelector("[data-store]").textContent = !Store.ok
      ? "This browser is blocking storage, so checkmarks and notes won't be kept after you leave."
      : Sync.on ? "Checkmarks and notes sync across your devices."
      : "Checkmarks and notes are saved in this browser. Use Export and Import to move them to another device.";
  }

  function onStoreChange(coll, id) {
    if (coll !== COLL || !R) return;
    const list = app.querySelector("[data-list]");
    if (!list) return;
    if (!id) { drawList(); return; }
    const el = list.querySelector(`[data-item="${sel(id)}"]`);
    if (el) {
      const s = Store.get(COLL, id);
      el.classList.toggle("read", !!s.read);
      el.querySelector("[data-check]").setAttribute("aria-checked", s.read ? "true" : "false");
      const meta = el.querySelector(".meta");
      const hasNote = !!(s.note && s.note.trim());
      const noteEl = meta.querySelector(".has-note");
      if (hasNote && !noteEl) meta.insertAdjacentHTML("beforeend", `<span class="has-note">✎ Note</span>`);
      if (!hasNote && noteEl) noteEl.remove();
      const chip = meta.querySelector(".pct-chip"), chipHtml = depthChip(s);
      if (chip) chip.remove();
      if (chipHtml) { const n = meta.querySelector(".has-note"); if (n) n.insertAdjacentHTML("beforebegin", chipHtml); else meta.insertAdjacentHTML("beforeend", chipHtml); }
      const done = el.querySelector("[data-done]");
      if (done) done.textContent = s.read ? "Next unread" : "Mark read · next unread";
    }
    updateProgress();
  }

  Vault.gate(app, COLL ? startReader : startHome);
})();
