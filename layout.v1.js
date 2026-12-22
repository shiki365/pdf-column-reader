/*!
 * layout.v1.js - 2段組PDFリーダー (reading order)
 *
 * Works on plain data only (no pdf.js, no DOM), so the same functions decide what the page view shows and what
 * the text view copies. A page comes in as { width, height, items }, where every item is one run of text in
 * top-down page coordinates (PDF points): { s, x0, x1, base, h, vertical }.
 *
 *   analyzePage(page, opts) -> { columns: 1 | 2, split, detected, regions: [{ x0, x1, y0, y1, full, lines }] }
 *     regions are in reading order: a two-column stretch gives its left column, then its right column; a line
 *     that runs across the gutter (a heading, a wide table) cuts the page into stretches and becomes a
 *     full-width region of its own.
 *   buildText(pages, opts) -> string, with the lines of a paragraph joined (when opts.joinLines).
 */
(function () {
  "use strict";

  const KANA_ONLY = /^[぀-ヿー\s]+$/;
  const LATIN_END = /[A-Za-z0-9,.;:!?'")\]]$/;
  const LATIN_START = /^[A-Za-z0-9("'[]/;
  const MARK_START = /^[　・●○■□◆◇▼▽▲△▶▷※★☆•◎◉➤→\-–]|^[0-9０-９]+[.．)）、]|^[第①-⑳]/;
  // These open a paragraph too (a line of dialogue; a skill, a label, an aside), but turn up just as well where a
  // sentence runs on from the line before.
  const TALK_START = /^[「『]/;
  const ASIDE_START = /^[【〈《（(—―]/;
  const SENTENCE_END = /[。．.！？!?…‥—―][」』】〉》）)]*$|[」』]$/;
  const NUMBER_END = /[0-9０-９][\s\-–—―]*$/;                     // a page number, a line of a table of contents, values

  function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  }
  const median = values => percentile(values, 0.5);

  // Look for an empty vertical band near the middle of the page that splits the text into two halves.
  // Returns the x of the gutter's center, or null for a one-column page.
  function detectSplit(items, width) {
    const n = items.length;
    if (n < 6) return null;
    const steps = 200, from = 0.3, to = 0.7;
    let best = Infinity, runs = [], run = null;
    for (let i = Math.round(steps * from); i <= Math.round(steps * to); i++) {
      const x = width * i / steps;
      let left = 0, right = 0, cross = 0;
      for (const it of items) {
        if (it.x1 <= x) left++;
        else if (it.x0 >= x) right++;
        else cross++;
      }
      const ok = left >= n * 0.15 && right >= n * 0.15 && cross <= Math.max(1, n * 0.1);
      if (!ok) { run = null; continue; }
      if (cross < best) { best = cross; runs = []; run = null; }
      if (cross === best) {
        if (!run) { run = { a: x, b: x }; runs.push(run); } else run.b = x;
      } else run = null;
    }
    if (!runs.length) return null;
    runs.sort((p, q) => (q.b - q.a) - (p.b - p.a));
    return (runs[0].a + runs[0].b) / 2;
  }

  // Group the runs of a region into lines (top to bottom), each line read left to right.
  function buildLines(items, opts) {
    let list = items.filter(it => !it.vertical);
    if (opts.dropRuby && list.length) {
      const sizes = [];
      for (const it of list) for (let k = 0; k < Math.min(it.s.length, 20); k++) sizes.push(it.h);
      const body = median(sizes);
      list = list.filter(it => !(it.h < body * 0.65 && KANA_ONLY.test(it.s)));
    }
    list.sort((a, b) => a.base - b.base || a.x0 - b.x0);
    const lines = [];
    for (const it of list) {
      const line = lines.find(l => Math.abs(l.base - it.base) <= 0.4 * Math.max(l.h, it.h));
      if (line) {
        line.items.push(it);
        line.h = Math.max(line.h, it.h);
      } else {
        lines.push({ base: it.base, h: it.h, items: [it] });
      }
    }
    lines.sort((a, b) => a.base - b.base);
    return lines.map(line => {
      line.items.sort((a, b) => a.x0 - b.x0);
      let text = "", prev = null;
      const runs = [];                                           // where each run sits in the line's text
      for (const it of line.items) {
        if (prev) {
          const gap = it.x0 - prev.x1;
          const h = Math.max(it.h, prev.h);
          // A word space between Latin words; a wide gap (a full-width space, a table cell) anywhere.
          if ((gap > 0.25 * h && LATIN_END.test(text) && LATIN_START.test(it.s)) || gap > 0.8 * h) {
            if (!/\s$/.test(text) && !/^\s/.test(it.s)) text += " ";
          }
        }
        runs.push({ s: it.s, at: text.length, x0: it.x0, x1: it.x1, h: it.h });
        text += it.s;
        prev = it;
      }
      return { text: text.replace(/\s+$/, ""), x0: line.items[0].x0, x1: Math.max(...line.items.map(i => i.x1)),
        base: line.base, h: line.h, runs };
    }).filter(line => line.text.trim() !== "");
  }

  // mode: "auto" | "one" | "two"; split: 0..1 (used when the gutter is not found, or mode "two");
  // marginTop / marginBottom: 0..1, the bands left out (running heads, page numbers).
  function analyzePage(page, opts) {
    const W = page.width, H = page.height;
    const yTop = H * (opts.marginTop || 0), yBottom = H * (1 - (opts.marginBottom || 0));
    const items = page.items.filter(it => {
      const mid = it.base - it.h / 2;
      return it.s.trim() !== "" && mid >= yTop && mid <= yBottom;
    });
    const flat = items.filter(it => !it.vertical);
    const detected = detectSplit(flat, W);
    const mode = opts.mode || "auto";
    let split = null;
    if (mode === "two") split = opts.useDetected && detected !== null ? detected : W * opts.split;
    else if (mode === "auto") split = detected;

    const region = (x0, x1, y0, y1, full) => ({ x0, x1, y0, y1, full, items: [] });
    const regions = [];
    if (split === null) {
      regions.push(region(0, W, yTop, yBottom, true));
    } else {
      const tol = W * 0.01;
      const spans = flat.filter(it => it.x0 < split - tol && it.x1 > split + tol)
        .map(it => ({ top: it.base - it.h, bottom: it.base + it.h * 0.25, h: it.h }))
        .sort((a, b) => a.top - b.top);
      const bands = [];
      for (const s of spans) {
        const last = bands[bands.length - 1];
        if (last && s.top <= last.bottom + 0.6 * s.h) last.bottom = Math.max(last.bottom, s.bottom);
        else bands.push({ top: s.top, bottom: s.bottom });
      }
      const pad = H * 0.004;
      let cursor = yTop;
      const columns = (y0, y1) => {
        if (y1 - y0 < H * 0.01) return;
        regions.push(region(0, split, y0, y1, false), region(split, W, y0, y1, false));
      };
      for (const band of bands) {
        const top = Math.max(cursor, band.top - pad), bottom = Math.min(yBottom, band.bottom + pad);
        columns(cursor, top);
        regions.push(region(0, W, top, bottom, true));
        cursor = bottom;
      }
      columns(cursor, yBottom);
    }

    for (const it of items) {
      const mid = it.base - it.h / 2, cx = (it.x0 + it.x1) / 2;
      const r = regions.find(rg => mid >= rg.y0 && mid < rg.y1 && (rg.full || (cx >= rg.x0 && cx < rg.x1)))
        || regions.reduce((a, b) => (Math.abs((a.y0 + a.y1) / 2 - mid) <= Math.abs((b.y0 + b.y1) / 2 - mid) ? a : b));
      r.items.push(it);
    }
    for (const r of regions) {
      r.lines = buildLines(r.items, opts);
      delete r.items;
    }
    // Drop thin empty strips between bands; keep empty column regions of some height (they may hold a picture).
    const kept = regions.filter(r => r.lines.length || r.y1 - r.y0 >= H * 0.03);
    return {
      columns: split === null ? 1 : 2,
      split,
      detected,
      vertical: page.items.length > 0 && page.items.filter(it => it.vertical).length > page.items.length / 2,
      regions: kept,
    };
  }

  // Each line carries its region's text edges and line distance.
  const stopsShort = a => a.right - a.x1 > 1.5 * a.h;
  const isIndented = b => b.x0 - b.left > 0.6 * b.h;
  const isSpaced = a => a.sameRegion && a.gapBelow > 1.7 * a.lineGap;

  // How does the text set its paragraphs off: with an "indent", a wider "space", or not at all (null)? Counted where the
  // line before stops short, so that a paragraph surely starts; dialogue on its own, since it often stays flush left.
  function paragraphStyle(flow) {
    // In a column of one-line paragraphs the middle distance is the wider one, so look at lines that run on as well.
    const pitch = median(flow.filter(a => a.sameRegion && !stopsShort(a)).map(a => a.gapBelow / a.h));
    const isSetApart = a => a.sameRegion && a.gapBelow > 1.15 * Math.min(a.lineGap, pitch * a.h);
    const count = { talk: { all: 0, indent: 0, space: 0 }, other: { all: 0, indent: 0, space: 0 } };
    flow.forEach((b, i) => {
      if (!b.line || !stopsShort(flow[i - 1]) || MARK_START.test(b.text)) return;   // b.line 0: the first of its region
      const c = count[TALK_START.test(b.text) ? "talk" : "other"];
      c.all++;
      if (isIndented(b)) c.indent++;
      else if (isSetApart(flow[i - 1])) c.space++;
    });
    const style = ({ all, indent, space }) => all < 4 ? null
      : indent > all * 2 / 3 ? "indent" : indent + space > all * 2 / 3 ? "space" : null;
    return { talk: style(count.talk), other: style(count.other), isSetApart };
  }

  // Should line b start a new paragraph after line a? styles: what paragraphStyle found.
  function breaksAfter(a, b, styles) {
    if (stopsShort(a) || isIndented(b)) return true;
    if (MARK_START.test(b.text)) return true;                    // b starts with a bullet, a number
    const talk = TALK_START.test(b.text);
    if (talk || ASIDE_START.test(b.text)) {
      if (NUMBER_END.test(a.text)) return true;
      // After a finished sentence, unless a paragraph would have been set off here (between columns a space cannot show).
      const style = styles[talk ? "talk" : "other"];
      const goesOn = (style === "indent" || (style === "space" && a.sameRegion)) && !styles.isSetApart(a);
      if (SENTENCE_END.test(a.text) && !goesOn) return true;
    }
    return isSpaced(a);                                          // a wide space between the lines
  }

  // pages: [{ number, layout }]; opts: { joinLines, pageMarks }
  // -> [{ sep, text, mark?, parts: [{ page, region, from, to }], lines: [{ page, region, line, at, end }] }] in
  // reading order; lines tell which stretch of the paragraph's text each printed line became. sep is what goes before the
  // paragraph in the whole text; parts are the line ranges (inclusive) it covers, so a paragraph that runs on
  // into the next column or page has more than one. Page marks come as paragraphs of their own with no parts.
  function buildParagraphs(pages, opts) {
    const flow = [];
    for (const page of pages) {
      if (opts.pageMarks) flow.push({ mark: page.number });
      page.layout.regions.forEach((r, regionIndex) => {
        if (!r.lines.length) return;
        // The text edges of the region; a stray run sticking out (a page number) should not move them.
        const left = percentile(r.lines.map(l => l.x0), 0.1), right = percentile(r.lines.map(l => l.x1), 0.75);
        const gaps = [];
        for (let i = 1; i < r.lines.length; i++) gaps.push(r.lines[i].base - r.lines[i - 1].base);
        const lineGap = median(gaps) || r.lines[0].h * 1.5;
        r.lines.forEach((l, i) => flow.push({
          text: l.text, x0: l.x0, x1: l.x1, h: l.h, left, right, lineGap, full: r.full,
          sameRegion: i < r.lines.length - 1,
          gapBelow: i < r.lines.length - 1 ? r.lines[i + 1].base - l.base : 0,
          first: i === 0, page: page.number, region: regionIndex, line: i,
        }));
      });
    }
    const styles = paragraphStyle(flow);
    const paras = [];
    let para = null, prev = null;
    const start = sep => {
      para = { sep, text: "", parts: [], lines: [] };
      paras.push(para);
    };
    for (const item of flow) {
      if (item.mark !== undefined) {
        paras.push({ sep: paras.length ? "\n\n" : "", text: "[p." + item.mark + "]", mark: item.mark, parts: [], lines: [] });
        para = null;
        prev = null;
        continue;
      }
      if (!prev) {
        start("\n");                                             // after a page mark, or the very first
      } else {
        // A new paragraph where the lines would not be joined; the text between lines stays what it always was.
        const heading = item.first && (item.full || prev.full);
        const broken = heading || breaksAfter(prev, item, styles);
        const sep = !opts.joinLines ? (item.first ? "\n\n" : "\n")
          : heading ? "\n\n"                                       // a heading band and the columns around it
            : broken ? (isSpaced(prev) ? "\n\n" : "\n")
              : "";
        if (broken) {
          start(sep);
        } else if (opts.joinLines && /[a-z]-$/.test(prev.text) && /^[a-z]/.test(item.text)) {
          para.text = para.text.slice(0, -1);                     // a hyphenated English word
          para.lines[para.lines.length - 1].end--;
        } else if (opts.joinLines && LATIN_END.test(prev.text) && LATIN_START.test(item.text)) {
          para.text += " ";
        } else {
          para.text += sep;
        }
      }
      const at = para.text.length;
      para.text += item.text;
      para.lines.push({ page: item.page, region: item.region, line: item.line, at, end: para.text.length });
      const last = para.parts[para.parts.length - 1];
      if (last && last.page === item.page && last.region === item.region) last.to = item.line;
      else para.parts.push({ page: item.page, region: item.region, from: item.line, to: item.line });
      prev = item;
    }
    return paras;
  }

  // The paragraphs put together: what the text view shows and "copy all" copies.
  function joinParagraphs(paras) {
    let out = "";
    for (const p of paras) out += (out ? p.sep : "") + p.text;
    return out.replace(/\n{3,}/g, "\n\n").trim();
  }

  const buildText = (pages, opts) => joinParagraphs(buildParagraphs(pages, opts));

  window.PcrLayout = { analyzePage, buildText, buildParagraphs, joinParagraphs, detectSplit, buildLines };
})();
