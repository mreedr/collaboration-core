// A picture of the Board, as one viewer sees it, so an agent can look at what it drew and where
// things sit. The board is laid out as a page of its own (notes as cards, sketches in see-through
// sandboxed frames, links as arrows, each section's name over its first item) and a headless
// Chrome takes its screenshot. The browser is optional: without playwright-core and a Chrome or
// Chromium it can start, pictures are refused and everything else works.

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const FILL = '<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent}body>svg[viewBox]:only-child{display:block;width:100%;height:100%}</style>';
const LONGEST = 1600; // the longest side of a picture, in pixels
const PAGE = 'http://board.picture/';

// Where the line from the centre of box p towards the centre of box q leaves p.
function edgePoint(p, q) {
  const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
  const dx = q.x + q.w / 2 - cx, dy = q.y + q.h / 2 - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const t = Math.min(dx ? (p.w / 2 + 4) / Math.abs(dx) : Infinity, dy ? (p.h / 2 + 4) / Math.abs(dy) : Infinity);
  return { x: cx + dx * t, y: cy + dy * t };
}

// The page to photograph, and its size. `board` is a read's board for the viewer; `html(id)`
// gives a sketch's HTML; `around` names an item to show up close, with what is near it.
export function boardPage(board, html, { around } = {}) {
  // What was removed is left out, as on the page.
  const notes = board.notes.filter((n) => !n.replacedBy && !n.removed);
  const newest = new Map(board.sketches.map((s) => [s.line ?? s.title, s.id]));
  const sketches = board.sketches.filter((s) => newest.get(s.line ?? s.title) === s.id && !s.removed);
  const items = [...notes, ...sketches];
  if (!items.length) return null;
  const byId = new Map(items.map((x) => [x.id, x]));
  const focus = around === undefined ? null : byId.get(around);
  if (around !== undefined && !focus) return { missing: around };

  // The area shown: everything, or the named item with a margin around it.
  const pad = focus ? 160 : 40;
  const shown = focus ? [focus] : items;
  const x0 = Math.min(...shown.map((x) => x.place.x)) - pad;
  const y0 = Math.min(...shown.map((x) => x.place.y)) - pad - 60;
  const x1 = Math.max(...shown.map((x) => x.place.x + x.place.w)) + pad;
  const y1 = Math.max(...shown.map((x) => x.place.y + x.place.h)) + pad;
  const w = x1 - x0, h = y1 - y0;
  const k = Math.min(focus ? 2 : 1, LONGEST / w, LONGEST / h);

  // The newest of a line of notes or sketches, so a link follows revisions.
  const all = new Map(board.notes.map((n) => [n.id, n]));
  const lineOf = new Map(board.sketches.map((s) => [s.id, s.line ?? s.title]));
  const latest = (id) => {
    let n = all.get(id);
    while (n?.replacedBy && all.has(n.replacedBy)) n = all.get(n.replacedBy);
    return n ? n.id : newest.get(lineOf.get(id));
  };
  const arrows = [];
  const seen = new Set();
  for (const l of board.links) {
    const a = byId.get(latest(l.from)), b = byId.get(latest(l.to));
    if (!a || !b || a === b || seen.has(`${a.id}>${b.id}`)) continue;
    seen.add(`${a.id}>${b.id}`);
    const p = edgePoint(a.place, b.place), q = edgePoint(b.place, a.place);
    arrows.push(`<line class="halo" x1="${p.x}" y1="${p.y}" x2="${q.x}" y2="${q.y}"/><line x1="${p.x}" y1="${p.y}" x2="${q.x}" y2="${q.y}" marker-end="url(#a)"/>` +
      (l.label ? `<text x="${(p.x + q.x) / 2}" y="${(p.y + q.y) / 2 - 6}">${esc(l.label)}</text>` : ''));
  }

  // Each section's name over its top-left item; captions of layered sketches stack.
  const first = new Map();
  for (const x of items) {
    const f = first.get(x.section);
    if (!f || x.place.y < f.place.y || (x.place.y === f.place.y && x.place.x < f.place.x)) first.set(x.section, x);
  }
  // A section's name shows only while its items sit together, as on the page.
  for (const name of [...first.keys()]) {
    const own = items.filter((x) => x.section === name).map((x) => x.place);
    const b = { x: Math.min(...own.map((p) => p.x)), y: Math.min(...own.map((p) => p.y)), r: Math.max(...own.map((p) => p.x + p.w)), d: Math.max(...own.map((p) => p.y + p.h)) };
    if (items.some((x) => x.section !== name && x.place.x < b.r && x.place.x + x.place.w > b.x && x.place.y < b.d && x.place.y + x.place.h > b.y)) first.delete(name);
  }
  const stack = new Map();
  const depth = new Map(sketches.map((s) => {
    const key = `${s.place.x},${s.place.y}`;
    const d = stack.get(key) ?? 0;
    stack.set(key, d + 1);
    return [s.id, d];
  }));
  const box = (p) => `left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px`;
  const labels = [...first].map(([name, x]) => {
    const up = x.title === undefined ? 30 : 34 + 20 * (stack.get(`${x.place.x},${x.place.y}`) ?? 1);
    return `<div class="label" style="left:${x.place.x}px;top:${x.place.y - up}px">${esc(name)}</div>`;
  });
  const cards = notes.map((n) => n.heading ? `<div class="heading" style="${box(n.place)}">${esc(n.text)}</div>` : `<div class="note${n.important ? ' important' : ''}" style="${box(n.place)}"><div class="meta">${esc(n.id)} · ${esc(n.byName)}${n.sealed ? ' · sealed' : ''}</div><div class="text">${esc(n.text)}</div></div>`);
  const frames = sketches.map((s) => `<div class="sketch" style="${box(s.place)}"><div class="cap" style="margin-bottom:${20 * depth.get(s.id)}px"><b>${esc(s.title)}</b> ${esc(s.id)}${s.version > 1 ? ` · v${s.version}` : ''} · ${esc(s.byName)}${s.sealed ? ' · sealed' : ''}</div><iframe sandbox="" scrolling="no" srcdoc="${esc(FILL + (html(s.id) ?? ''))}"></iframe></div>`);

  const page = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:#f6f5f1;font:14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:#1d1d1b}
#board{position:absolute;left:0;top:0;transform-origin:0 0;transform:scale(${k}) translate(${-x0}px,${-y0}px)}
.note,.sketch,.label,.heading{position:absolute}
.heading{font-size:22px;font-weight:650;line-height:36px;padding:4px 12px;box-sizing:border-box;overflow:hidden}
.note{background:#fff;border:1px solid #d9d6ce;border-radius:8px;box-shadow:0 1px 3px rgba(0,0,0,.08);overflow:hidden;box-sizing:border-box;display:flex;flex-direction:column}
.note.important{border-color:#a1561c}
.note .meta{font-size:12px;color:#6b6a66;padding:6px 12px 0}
.note .text{padding:6px 12px 10px;white-space:pre-wrap;overflow-wrap:anywhere;overflow:hidden}
.sketch iframe{width:100%;height:100%;border:0;display:block;outline:1px dashed #d9d6ce;border-radius:6px}
.sketch .cap{position:absolute;left:0;bottom:100%;padding-bottom:3px;font-size:13px;white-space:nowrap;color:#1d1d1b}
.label{white-space:nowrap;font-size:15px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#6b6a66}
svg{position:absolute;left:0;top:0;overflow:visible;z-index:2}
svg line{stroke:#1f6f66;stroke-width:2}svg line.halo{stroke:#f6f5f1;stroke-width:6;opacity:.85}svg path{fill:#1f6f66}
svg text{fill:#6b6a66;font-size:13px;text-anchor:middle;paint-order:stroke;stroke:#f6f5f1;stroke-width:4px}
</style><div id="board"><svg width="1" height="1"><defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z"/></marker></defs>${arrows.join('')}</svg>${labels.join('')}${cards.join('')}${frames.join('')}</div>`;
  return { page, width: Math.ceil(w * k), height: Math.ceil(h * k) };
}

// One browser for the server's life, started at the first picture.
export function pictures({ log = () => {} } = {}) {
  let browser = null;
  let failed = null;
  const start = async () => {
    if (browser) return browser;
    if (failed) throw failed;
    let playwright;
    try { playwright = await import('playwright-core'); }
    catch { throw (failed = new Error('Board pictures need playwright-core installed beside this server, and Chrome or Chromium.')); }
    // The installed Chrome first, then a Chromium that Playwright downloaded.
    for (const opts of [{ channel: 'chrome' }, {}]) {
      try { browser = await playwright.chromium.launch({ headless: true, ...opts }); log(`Board pictures: started ${opts.channel ?? 'chromium'}.`); return browser; }
      catch { /* try the next */ }
    }
    throw (failed = new Error('Board pictures need Chrome or Chromium; neither could be started.'));
  };
  return {
    async png({ page, width, height }) {
      const b = await start();
      const tab = await b.newPage({ viewport: { width: Math.max(width, 200), height: Math.max(height, 120) } });
      try {
        // The page is served to the tab from here, and every other request is refused, so a drawing
        // cannot make this server's browser fetch anything. (setContent closes the tab in some Chromes.)
        await tab.route('**/*', (r) => (r.request().url() === PAGE ? r.fulfill({ body: page, contentType: 'text/html; charset=utf-8' }) : r.abort()));
        await tab.goto(PAGE, { waitUntil: 'load' });
        // Every drawing's frame finished, and painted, before the picture is taken: a whole-board picture
        // once showed a drawing blank that a close-up showed whole.
        await Promise.all(tab.frames().map((f) => f.waitForLoadState('load').catch(() => {})));
        await tab.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        return await tab.screenshot({ type: 'png' });
      } finally { await tab.close(); }
    },
    async close() { await browser?.close(); browser = null; },
  };
}
