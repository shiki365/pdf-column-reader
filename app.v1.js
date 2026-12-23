/*!
 * app.v1.js - 2段組PDFリーダー (UI)
 *
 * Opens a PDF with PDF.js (pdfjs/, a pinned copy of the official legacy build; nothing is loaded from elsewhere),
 * reads the text runs of every page, lets layout.v1.js decide the reading order, and shows the result in three ways:
 *   - the page view: each page as it is (two columns stay two columns), rendered only when it comes near the
 *     screen. Over it go the reading order that was found (the column gutter, a number on each region) and a
 *     see-through area on every paragraph: a click (a tap) copies that paragraph's text. The areas hold the
 *     text itself, transparent, so any stretch can be selected (mouse, or touch and hold) and copied.
 *   - side by side: the page view with each page's text next to it. Page and text share a row, so they stay
 *     together however far one scrolls; pointing at a paragraph marks it on both sides.
 *   - the text view: the text of all pages in reading order, ready to copy.
 * PDFs whose author does not allow copying text, and password-protected PDFs, are not opened.
 * Texts are written in Japanese and go through t() (i18n.v1.js).
 */
(function () {
  "use strict";

  const t = (text, vars) => (window.I18n ? window.I18n.t(text, vars)
    : vars ? text.replace(/\{(\w+)\}/g, (all, name) => (name in vars ? String(vars[name]) : all)) : text);
  const $ = sel => document.querySelector(sel);
  const $$ = sel => [...document.querySelectorAll(sel)];
  const Layout = window.PcrLayout;

  const SETTINGS_KEY = "pdf-column-reader.settings";
  const VIEW_KEY = "pdf-column-reader.view";
  const PDFJS = new URL("pdfjs/", location.href).href;
  const MAX_CANVAS_PIXELS = 16e6;

  const DEFAULTS = { mode: "auto", split: 50, marginTop: 0, marginBottom: 0, joinLines: true, dropRuby: true,
    pageMarks: false, pageWidth: 100, fontSize: 15 };
  let settings = { ...DEFAULTS };

  let lib = null;          // the PDF.js module
  let doc = null;          // the open document
  let docTask = null;      // its loading task, which is what PDF.js destroys
  let pages = [];          // [{ number, width, height, items, override, layout, el, rendered, renderKey }]
  let loadId = 0;          // bumped for every file, so a slow load of an older file stops
  let observer = null;
  const queue = [];
  let rendering = false;
  let renderKey = 0;       // bumped whenever the regions or the width change
  let view = "page";
  let paras = [];          // Layout.buildParagraphs() of the open document
  let flashTimer = 0;
  let pickId = 0;          // bumped for every file picked, before it is known to be a PDF
  const RUN_SCALE = 4;     // the see-through text is laid out larger and scaled down: browsers have a minimum font size
  const runInfo = new WeakMap();   // .pv-run -> { para, at, end }: its stretch of the paragraph's text
  let skipClick = false;   // the click that ends a drag, or that only clears a selection, copies nothing

  function status(message, isError) {
    const el = $("#status");
    el.textContent = message;
    el.classList.toggle("error", !!isError);
  }

  // ---------------------------------------------------------------- settings

  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
      if (saved && typeof saved === "object") {
        for (const key of Object.keys(DEFAULTS)) {
          if (typeof saved[key] === typeof DEFAULTS[key]) settings[key] = saved[key];
        }
      }
      if (!["auto", "one", "two"].includes(settings.mode)) settings.mode = "auto";
      const v = localStorage.getItem(VIEW_KEY);
      if (["page", "both", "text"].includes(v)) view = v;
    } catch (err) { /* storage may be blocked */ }
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (err) { /* storage may be blocked */ }
  }

  function showValue(id) {
    const input = document.getElementById(id), out = document.getElementById(id + "Out");
    if (out) out.textContent = id === "fontSize" ? input.value + "px" : input.value + "%";
  }

  function wireControls() {
    for (const id of Object.keys(DEFAULTS)) {
      const input = document.getElementById(id);
      if (!input) continue;
      if (input.type === "checkbox") input.checked = settings[id];
      else input.value = String(settings[id]);
      if (input.type === "range") showValue(id);
    }
    $("#splitRow").hidden = settings.mode !== "two";

    const read = input => (input.type === "checkbox" ? input.checked : input.type === "range" ? Number(input.value) : input.value);
    // Sliders: show the number while dragging, apply on release (re-cutting the pages is not instant).
    for (const input of $$(".panel input[type=range]")) {
      input.addEventListener("input", () => {
        showValue(input.id);
        if (input.id === "fontSize") applyFontSize(Number(input.value));
      });
      input.addEventListener("change", () => { settings[input.id] = read(input); saveSettings(); changed(input.id); });
    }
    for (const input of $$(".panel input[type=checkbox], #mode")) {
      input.addEventListener("change", () => {
        settings[input.id] = read(input);
        saveSettings();
        // Show or hide rows on "change" only (Chromium drops a slider drag when the rows around it move).
        $("#splitRow").hidden = settings.mode !== "two";
        changed(input.id);
      });
    }
    applyFontSize(settings.fontSize);
    applyPageWidth();
  }

  function applyFontSize(px) { for (const sel of ["#textView", "#pageView"]) $(sel).style.setProperty("--text-size", px + "px"); }

  // Alone, the page takes this much of the width; side by side, it sets how the page and the text share it.
  function applyPageWidth() {
    const root = $("#pageView"), share = settings.pageWidth * 0.6;
    root.style.maxWidth = view === "both" ? "" : settings.pageWidth + "%";
    root.style.margin = "0 auto";
    root.style.setProperty("--side-cols", `minmax(0, ${share}fr) minmax(0, ${100 - share}fr)`);
  }

  function changed(id) {
    if (id === "fontSize") return;
    if (id === "pageWidth") { keepPlace(applyPageWidth); if (pages.length) rerender(); return; }
    if (!pages.length) return;
    if (id === "joinLines" || id === "pageMarks") { buildParas(); placeAllHits(); renderText(); return; }
    relayout();
  }

  // ---------------------------------------------------------------- views

  let place = null;        // { page, part }: where the reader was, kept while the text view is shown

  function readPlace() {
    const top = $("#reader").getBoundingClientRect().top;
    for (const page of pages) {
      const box = page.el.getBoundingClientRect();
      if (box.height && box.bottom > top + 1) return { page, part: Math.max(0, top - box.top) / box.height };
    }
    return place;
  }

  function goTo(where) {
    if (!where || !pages.includes(where.page)) return;
    const reader = $("#reader"), box = where.page.el.getBoundingClientRect();
    reader.scrollTop += box.top - reader.getBoundingClientRect().top + where.part * box.height;
  }

  // Change the sizes of the pages without losing the page being read.
  function keepPlace(change) {
    const where = view === "text" ? null : readPlace();
    change();
    goTo(where);
  }

  function setView(name) {
    if (view !== "text") place = readPlace();
    const side = $("#pageView").classList.contains("side");
    view = name;
    for (const btn of $$("#viewSeg button")) btn.setAttribute("aria-pressed", String(btn.dataset.view === name));
    $("#pageView").hidden = name === "text";
    $("#pageView").classList.toggle("side", name === "both");
    applyPageWidth();
    placeSideText();
    $("#textView").hidden = name !== "text" || !pages.length;
    $("#reader").scrollTop = 0;
    // Chromium does not report pages that become visible again; observe them anew.
    if (name !== "text") {
      goTo(place);
      if (side !== (name === "both")) rerender(); else reobserve();   // the pages are drawn for their width
    }
    try { localStorage.setItem(VIEW_KEY, name); } catch (err) { /* storage may be blocked */ }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      // Where the Clipboard API is refused, select the text in a hidden box and use the older copy command.
      const box = document.createElement("textarea");
      box.value = text;
      box.setAttribute("readonly", "");
      box.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
      document.body.append(box);
      box.select();
      let done = false;
      try { done = document.execCommand("copy"); } catch (err2) { done = false; }
      box.remove();
      return done;
    }
  }

  function wireViews() {
    for (const btn of $$("#viewSeg button")) btn.addEventListener("click", () => setView(btn.dataset.view));
    $("#copyAll").addEventListener("click", async () => {
      const text = $("#textView").textContent;
      if (await copyText(text)) status(t("テキストをコピーしました（{n} 文字）。", { n: text.length }));
      else status(t("コピーできませんでした。テキストの表示で文章を選び（スマホでは長押し）、Ctrl+C か「コピー」を押してください。"), true);
    });
    // Side by side: the paragraph under the pointer, on the page and in the text.
    $("#pageView").addEventListener("pointerover", ev => {
      if (view !== "both" || ev.buttons) return;
      const over = ev.target.closest("[data-para]");
      for (const el of $$("#pageView .linked")) el.classList.remove("linked");
      if (over) for (const el of $$('#pageView [data-para="' + over.dataset.para + '"]')) el.classList.add("linked");
    });
    $("#pageView").addEventListener("pointerleave", () => { for (const el of $$("#pageView .linked")) el.classList.remove("linked"); });
    // One listener for every paragraph area of the page view, and for the text beside it.
    $("#pageView").addEventListener("click", async ev => {
      if (skipClick) { skipClick = false; return; }
      if (pageSelection()) return;   // text was just selected beside the page
      const hit = ev.target.closest("[data-para]");
      if (!hit) return;
      const index = Number(hit.dataset.para);
      const para = paras[index];
      if (!para) return;
      const ok = await copyText(para.text);
      for (const el of $$("#pageView .copied")) el.classList.remove("copied");
      if (!ok) {
        toast(t("コピーできませんでした。テキストの表示で文章を選び（スマホでは長押し）、Ctrl+C か「コピー」を押してください。"), true);
        return;
      }
      for (const el of $$('#pageView [data-para="' + index + '"]')) el.classList.add("copied");
      toast(t("段落をコピーしました（{n} 文字）", { n: para.text.length }));
    });
  }

  // ---------------------------------------------------------------- selecting text on the page view

  // The browser's own selection, but with the mouse position read here: over blank paper a browser jumps to
  // unrelated text, while this keeps to the nearest line of the column under the pointer.
  function wireSelection() {
    const root = $("#pageView"), reader = $("#reader");
    let drag = null, timer = 0;

    root.addEventListener("dragstart", ev => ev.preventDefault());
    root.addEventListener("pointerdown", ev => {
      skipClick = !!pageSelection();
      // A selection stays on the side it starts on; the other side's text is passed over.
      if (ev.button === 0 && !ev.shiftKey) root.dataset.from = ev.target.closest(".pv-text") ? "text" : "page";
    }, true);
    root.addEventListener("mousedown", ev => {
      if (ev.button !== 0 || !ev.target.closest(".pv-sheet")) return;
      const caret = caretAt(ev.clientX, ev.clientY);
      if (!caret) return;
      ev.preventDefault();
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      const sel = getSelection();
      if (ev.shiftKey && pageSelection()) {
        drag = { x: ev.clientX, y: ev.clientY, node: sel.anchorNode, offset: sel.anchorOffset, moved: true };
        extend(ev.clientX, ev.clientY);
      } else {
        sel.removeAllRanges();
        drag = { x: ev.clientX, y: ev.clientY, node: caret.node, offset: caret.offset, moved: false };
      }
    });

    const extend = (x, y) => {
      const caret = caretAt(x, y);
      if (caret && drag.node.isConnected) getSelection().setBaseAndExtent(drag.node, drag.offset, caret.node, caret.offset);
    };
    const stop = () => { drag = null; clearInterval(timer); timer = 0; };

    window.addEventListener("mousemove", ev => {
      if (!drag) return;
      if (!(ev.buttons & 1)) { stop(); return; }
      if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < 4) return;
      drag.moved = true;
      drag.nowX = ev.clientX;
      drag.nowY = ev.clientY;
      extend(ev.clientX, ev.clientY);
      // Held at the top or bottom edge: scroll on.
      const box = reader.getBoundingClientRect();
      const top = Math.max(box.top, 0) + 24, bottom = Math.min(box.bottom, innerHeight) - 24;
      drag.speed = ev.clientY < top ? Math.max(-40, (ev.clientY - top) / 2) : ev.clientY > bottom ? Math.min(40, (ev.clientY - bottom) / 2) : 0;
      if (drag.speed && !timer) {
        timer = setInterval(() => {
          if (!drag || !drag.speed) return;
          reader.scrollTop += drag.speed;
          extend(drag.nowX, drag.nowY);
        }, 30);
      }
    });
    window.addEventListener("mouseup", () => {
      if (!drag) return;
      if (drag.moved) {
        skipClick = true;
        setTimeout(() => { skipClick = false; }, 0);   // the button may be released where no click follows
      }
      stop();
    });

    document.addEventListener("copy", ev => {
      const range = pageSelection();
      if (!range || !ev.clipboardData) return;
      const text = selectedText(range);
      if (!text) return;
      ev.clipboardData.setData("text/plain", text);
      ev.preventDefault();
      toast(t("選んだ文章をコピーしました（{n} 文字）", { n: text.length }));
    });
  }

  // The selected range when it lies in the page view.
  function pageSelection() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    return $("#pageView").contains(range.commonAncestorContainer) ? range : null;
  }

  // The selection as the paragraphs have it: columns in order, lines joined the way the settings say.
  function selectedText(range) {
    let first = null, last = null;
    for (const span of $$($("#pageView").dataset.from === "text" ? ".pt-para" : ".pv-run")) {
      if (!range.intersectsNode(span)) continue;
      const info = runInfo.get(span), node = span.firstChild;
      if (range.comparePoint(node, 0) > 0 || range.comparePoint(node, node.length) < 0) continue;   // only touches it
      const from = Math.min(info.end, info.at + (range.startContainer === node ? range.startOffset : 0));
      const to = Math.min(info.end, info.at + (range.endContainer === node ? range.endOffset : node.length));
      if (from >= to) continue;
      if (!first) first = { para: info.para, at: from };
      last = { para: info.para, at: to };
    }
    if (!first) return "";
    let out = "";
    for (let i = first.para; i <= last.para; i++) {
      const para = paras[i];
      out += (i > first.para ? para.sep : "")
        + para.text.slice(i === first.para ? first.at : 0, i === last.para ? last.at : undefined);
    }
    return out.replace(/\n{3,}/g, "\n\n");
  }

  // The place in the text nearest to a point on the screen: page, then column, then line, then character.
  function caretAt(clientX, clientY) {
    const nearest = (list, distance) => {
      let best = null, min = Infinity;
      for (const one of list) { const d = distance(one); if (d < min) { min = d; best = one; } }
      return best;
    };
    const away = (v, from, to) => Math.max(from - v, 0, v - to);
    const found = nearest(pages.filter(p => p.lineRuns && p.lineRuns.length)
      .map(p => ({ page: p, box: p.el.querySelector(".pv-sheet").getBoundingClientRect() })),
    p => away(clientY, p.box.top, p.box.bottom));
    if (!found) return null;
    const { page, box } = found;
    const x = (clientX - box.left) / box.width * page.width, y = (clientY - box.top) / box.height * page.height;
    const regions = page.layout.regions;
    const region = nearest(new Set(page.lineRuns.map(l => l.region)),
      i => Math.hypot(away(x, regions[i].x0, regions[i].x1), away(y, regions[i].y0, regions[i].y1)));
    const lines = page.lineRuns.filter(l => l.region === region);
    const line = nearest(lines, l => Math.abs(l.base - l.h * 0.4 - y));
    const ends = l => [l.spans[0].firstChild, l.spans[l.spans.length - 1].firstChild];
    if (line === lines[0] && y < line.base - line.h * 1.5) return { node: ends(line)[0], offset: 0 };
    if (line === lines[lines.length - 1] && y > line.base + line.h * 0.8) return { node: ends(line)[1], offset: ends(line)[1].length };

    const span = nearest(line.spans, s => { const r = s.getBoundingClientRect(); return away(clientX, r.left, r.right); });
    const node = span.firstChild, range = document.createRange();
    let lo = 0, hi = node.length;
    while (lo < hi) {                                             // the first character whose middle is right of the point
      const mid = (lo + hi) >> 1;
      range.setStart(node, mid);
      range.setEnd(node, mid + 1);
      const r = range.getBoundingClientRect();
      if ((r.left + r.right) / 2 < clientX) lo = mid + 1; else hi = mid;
    }
    return { node, offset: lo };
  }

  // A short note at the bottom of the reader (the status line may be off screen on a phone).
  function toast(message, isError) {
    const el = $("#toast");
    el.textContent = message;
    el.classList.toggle("error", !!isError);
    el.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      el.hidden = true;
      for (const hit of $$("#pageView .copied")) hit.classList.remove("copied");
    }, isError ? 6000 : 2200);   // a failure says what to do instead: time to read it
  }

  // ---------------------------------------------------------------- opening a file

  function wireDrop() {
    const drop = $("#drop"), input = $("#fileInput");
    drop.addEventListener("click", () => input.click());
    drop.addEventListener("keydown", ev => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); input.click(); }
    });
    input.addEventListener("change", () => {
      if (input.files[0]) openFile(input.files[0]);
      input.value = "";
    });
    // Dropping anywhere on the page works too; a PDF dropped elsewhere would make the browser leave the page.
    window.addEventListener("dragover", ev => { ev.preventDefault(); drop.classList.add("over"); });
    window.addEventListener("dragleave", ev => { if (!ev.relatedTarget) drop.classList.remove("over"); });
    window.addEventListener("drop", ev => {
      ev.preventDefault();
      drop.classList.remove("over");
      const file = ev.dataTransfer && ev.dataTransfer.files[0];
      if (file) openFile(file);
    });
  }

  async function loadLibrary() {
    if (lib) return lib;
    lib = await import(PDFJS + "pdf.mjs");
    lib.GlobalWorkerOptions.workerSrc = PDFJS + "pdf.worker.mjs";
    return lib;
  }

  async function closeDocument() {
    if (observer) { observer.disconnect(); observer = null; }
    queue.length = 0;
    for (const page of pages) for (const url of page.urls || []) URL.revokeObjectURL(url);
    pages = [];
    paras = [];
    $("#pageView").textContent = "";
    $("#textView").textContent = "";
    $("#copyAll").disabled = true;
    doc = null;
    if (docTask) { const old = docTask; docTask = null; try { await old.destroy(); } catch (err) { /* already gone */ } }
  }

  async function openFile(file) {
    const pick = ++pickId;
    status(t("読み込み中..."));
    let data;
    try {
      data = new Uint8Array(await file.arrayBuffer());
    } catch (err) {
      if (pick === pickId) status(t("ファイルを読めませんでした。"), true);
      return;
    }
    if (pick !== pickId) return;
    const head = new TextDecoder("latin1").decode(data.subarray(0, 1024));
    if (!head.includes("%PDF-")) {
      status(t("PDF のファイルではありません。"), true);   // the PDF that is open stays open
      return;
    }
    const id = ++loadId;
    await closeDocument();
    if (id !== loadId) return;
    $("#readerEmpty").hidden = false;
    $("#fileInfo").textContent = file.name;
    try {
      await loadLibrary();
    } catch (err) {
      console.error(err);
      status(location.protocol === "file:" ? t("ファイルを直接開いたページでは、PDF を読む部品を読み込めません（ブラウザの決まりです）。公開サイトで開くか、フォルダで python -m http.server を動かして http://localhost:8000/ から開いてください。")
        : t("PDF を読む部品を読み込めませんでした。ページを開き直すか、新しいブラウザで試してください。"), true);
      return;
    }
    let opened;
    const task = lib.getDocument({
      data,
      cMapUrl: PDFJS + "cmaps/", cMapPacked: true,
      standardFontDataUrl: PDFJS + "standard_fonts/",
      wasmUrl: PDFJS + "wasm/",
      iccUrl: PDFJS + "iccs/",
      enableXfa: false,
    });
    try {
      opened = await task.promise;
    } catch (err) {
      task.destroy();
      if (id !== loadId) return;
      if (err && err.name === "PasswordException") status(t("パスワードのかかった PDF は開けません。"), true);
      else { console.error(err); status(t("この PDF は読めませんでした。ファイルが壊れていないか確かめてください。"), true); }
      $("#fileInfo").textContent = t("まだ PDF を開いていません。");
      return;
    }
    if (id !== loadId) { task.destroy(); return; }

    // Respect the author's setting: no copying allowed means this tool does not take the text out.
    // null: no restrictions. PDF.js 6 gives a Set of the allowed flags (older versions gave an array).
    const permissions = await opened.getPermissions();
    const mayCopy = !permissions || (typeof permissions.has === "function" ? permissions.has(lib.PermissionFlag.COPY)
      : permissions.includes(lib.PermissionFlag.COPY));
    if (!mayCopy) {
      await task.destroy();
      status(t("この PDF は、作者の設定で文字のコピーが許可されていません。このツールでは開けません。"), true);
      $("#fileInfo").textContent = t("まだ PDF を開いていません。");
      return;
    }
    doc = opened;
    docTask = task;

    const count = doc.numPages, list = [];
    for (let n = 1; n <= count; n++) {
      if (id !== loadId) return;
      if (n === 1 || n % 5 === 0) status(t("文字の位置を読んでいます... {n} / {total} ページ", { n, total: count }));
      const page = await doc.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      list.push({ number: n, width: vp.width, height: vp.height, items: toItems(content, vp), override: "global" });
      page.cleanup();
    }
    if (id !== loadId) return;
    pages = list;
    $("#readerEmpty").hidden = true;
    $("#copyAll").disabled = false;
    relayout(true);
    const twoCol = pages.filter(p => p.layout.columns === 2).length;
    const textless = pages.filter(p => !p.items.length).length;
    const vertical = pages.filter(p => p.layout.vertical).length;
    $("#fileInfo").textContent = t("{name}（{n} ページ）", { name: file.name, n: count });
    let message = t("開きました。2段組と見分けたページ: {two} / {n}。段落をクリック（タップ）すると、その文章をコピーできます。一部だけ欲しいときは、文字をなぞって（スマホでは長押しして）選び、Ctrl+C か「コピー」を押します。", { two: twoCol, n: count });
    if (textless === count) message = t("開きました。この PDF には文字の情報がありません（スキャンした画像など）。ページの見た目だけ使えます。");
    else if (vertical > count / 2) message = t("開きました。縦書きのページが多いようです。縦書きには対応していないため、順番が正しくならないことがあります。");
    status(message, false);
  }

  // Some PDF makers map a letter to a look-alike that shares its glyph in the font: a kanji to its radical (U+2F47 for
  // 日), a bracket or a mark to another kind of it. NFKC folds most of them back; these are the ones it leaves alone, or
  // turns into an old or a half-width form.
  const LOOKALIKES = new Map([
    [0x02bb, 0x2018], [0x02bc, 0x2019], [0x2027, 0x30fb], [0x2035, 0xff40], [0x2215, 0xff0f],   // ‘ ’ ・ ｀ ／
    [0x2e8e, 0x5140], [0x2e90, 0x5c22], [0x2e92, 0x5df3], [0x2e93, 0x5e7a], [0x2e94, 0x5f51],   // 兀 尢 巳 幺 彑
    [0x2e99, 0x6535], [0x2e9b, 0x65e1], [0x2ea0, 0x6c11], [0x2ec1, 0x864e], [0x2ec4, 0x897f],   // 攵 旡 民 虎 西
    [0x2ed1, 0x9577], [0x2ed8, 0x9752], [0x2ee4, 0x9b3c], [0x2ee8, 0x9ea6], [0x2ee9, 0x9ec4],   // 長 青 鬼 麦 黄
    [0x2eeb, 0x6589], [0x2eed, 0x6b6f], [0x2eef, 0x7adc], [0x2ef2, 0x4e80], [0x2f3e, 0x6238],   // 斉 歯 竜 亀 戸
    [0x2fca, 0x9ed2], [0xfe13, 0xff1a], [0xfe14, 0xff1b], [0xfe15, 0xff01], [0xfe16, 0xff1f],   // 黒 ： ； ！ ？
  ].map(pair => pair.map(code => String.fromCharCode(code))));
  const cleanText = s => s.replace(/[\u02bb\u02bc\u2027\u2035\u2215\u2329\u232a\u2e80-\u2fdf\uf900-\ufaff\ufe13-\ufe16]/g,
    c => LOOKALIKES.get(c) || c.normalize("NFKC"));

  // PDF.js text runs -> layout items in top-down page points.
  function toItems(content, vp) {
    const items = [];
    // A dash may come as U+0336, a stroke that PDF.js gives no width, so what follows it sits that much too far left.
    // In struck-through text, where a stroke follows every letter, the strokes are real and stay.
    const all = content.items.map(it => it.str || "").join("");
    const dashed = all.includes("\u0336") && !/(?:[^\u0336]\u0336){3}/.test(all);
    let shift = 0, end = null;
    for (const it of content.items) {
      if (typeof it.str !== "string" || it.str.trim() === "") continue;
      const m = lib.Util.transform(vp.transform, it.transform);
      const h = Math.hypot(m[2], m[3]) || it.height || 1;
      const style = content.styles[it.fontName] || {};
      const rotated = Math.abs(m[1]) > Math.abs(m[0]) * 0.5;   // text not running left to right
      const vertical = !!style.vertical || rotated;
      const w = Math.abs(it.width) * vp.scale;
      let x0 = m[4], s = it.str, dashes = 0;
      if (dashed) {
        // Still behind the dash, unless the PDF itself placed this run anew (then it does not start on top of the dash).
        if (!end || Math.abs(m[5] - end.base) > 0.1 * h || x0 < end.x - h || x0 > end.x + shift - 0.5 * h) shift = 0;
        end = { x: x0 + w, base: m[5] };
        x0 += shift;
        dashes = s.split("\u0336").length - 1;
        shift += dashes * h;
        s = s.replace(/\u0336/g, "\u2014");
      }
      items.push({ s: cleanText(s), x0, x1: x0 + (vertical ? h : w + dashes * h), base: m[5], h, vertical });
    }
    return items;
  }

  // ---------------------------------------------------------------- layout and the page view

  function layoutOptions(page) {
    const mode = page.override === "global" ? settings.mode : page.override;
    return {
      mode,
      split: settings.split / 100,
      useDetected: page.override === "two",
      marginTop: settings.marginTop / 100,
      marginBottom: settings.marginBottom / 100,
      dropRuby: settings.dropRuby,
    };
  }

  // fresh: a newly opened file (build the page view); otherwise only the marks over the drawn pages change.
  function relayout(fresh) {
    for (const page of pages) page.layout = Layout.analyzePage(page, layoutOptions(page));
    buildParas();
    if (fresh) {
      buildPageView();
    } else {
      for (const page of pages) {
        page.kindEl.textContent = kindLabel(page);
        fillSheet(page, page.el.querySelector(".pv-sheet"));
      }
      placeAllHits();
    }
    renderText();
  }

  function buildParas() {
    paras = Layout.buildParagraphs(pages.map(p => ({ number: p.number, layout: p.layout })),
      { joinLines: settings.joinLines, pageMarks: settings.pageMarks });
  }

  function kindLabel(page) {
    const cols = page.layout.columns === 2 ? t("2段") : t("1段");
    return page.override === "global" && settings.mode === "auto" ? t("{kind}（自動）", { kind: cols }) : cols;
  }

  function buildPageView() {
    if (observer) observer.disconnect();
    queue.length = 0;
    renderKey++;
    const root = $("#pageView");
    root.textContent = "";
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const page = pages[Number(entry.target.dataset.page) - 1];
        if (page && !page.lineRuns) placeRuns(page);
        if (page && page.renderKey !== renderKey && !queue.includes(page)) { queue.push(page); pump(); }
      }
    }, { root: $("#reader"), rootMargin: "1200px 0px" });

    for (const page of pages) {
      for (const url of page.urls || []) URL.revokeObjectURL(url);
      page.urls = [];
      page.renderKey = 0;
      const section = document.createElement("section");
      section.className = "pv-page";
      section.dataset.page = page.number;

      const head = document.createElement("div");
      head.className = "pv-head";
      const num = document.createElement("b");
      num.textContent = "p." + page.number;
      const kind = document.createElement("span");
      kind.textContent = kindLabel(page);
      page.kindEl = kind;
      const select = document.createElement("select");
      select.setAttribute("aria-label", t("p.{n} の段組", { n: page.number }));
      for (const [value, label] of [["global", t("全体の設定に従う")], ["one", t("このページは1段")], ["two", t("このページは2段")]]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        select.append(option);
      }
      select.value = page.override;
      select.addEventListener("change", () => {
        page.override = select.value;
        page.layout = Layout.analyzePage(page, layoutOptions(page));
        kind.textContent = kindLabel(page);
        fillSheet(page, sheet);
        buildParas();
        placeAllHits();   // the paragraphs after this page are numbered anew
        renderText();
      });
      head.append(num, kind, select);

      const sheet = document.createElement("div");
      sheet.className = "pv-sheet";
      fillSheet(page, sheet);
      const side = document.createElement("div");
      side.className = "pv-text";
      page.sideEl = side;
      section.append(head, sheet, side);
      root.append(section);
      page.el = section;
      observer.observe(section);
    }
    placeAllHits();
  }

  // The page box at the page's shape first, so the scroll height is right before anything is rendered; over it,
  // what was read: the bands left out, the gutter of each two-column stretch, and the order of the regions.
  function fillSheet(page, sheet) {
    const img = sheet.querySelector("img");
    sheet.textContent = "";
    if (img) sheet.append(img);
    sheet.style.aspectRatio = page.width.toFixed(2) + " / " + page.height.toFixed(2);
    const W = page.width, H = page.height;
    const pct = (v, total) => (v / total * 100).toFixed(3) + "%";
    const mark = (cls, x0, y0, x1, y1) => {
      const el = document.createElement("div");
      el.className = cls;
      el.style.left = pct(x0, W);
      el.style.top = pct(y0, H);
      el.style.width = pct(x1 - x0, W);
      el.style.height = pct(y1 - y0, H);
      sheet.append(el);
      return el;
    };
    const opts = layoutOptions(page);
    if (opts.marginTop > 0) mark("pv-cut", 0, 0, W, H * opts.marginTop);
    if (opts.marginBottom > 0) mark("pv-cut", 0, H * (1 - opts.marginBottom), W, H);
    const regions = page.layout.regions;
    if (page.layout.columns === 2) {
      for (const r of regions) {
        if (!r.full && r.x0 > 0) mark("pv-gutter", r.x0, r.y0, r.x0, r.y1);
      }
    }
    let order = 0;
    for (const r of regions) {
      if (!r.lines.length || page.layout.columns !== 2) continue;
      const badge = mark("pv-order", r.x0, r.y0, r.x0, r.y0);
      badge.textContent = String(++order);
    }
  }

  // The paragraph areas, in percent of the page so they follow any width.
  function placeHits(page) {
    const sheet = page.el.querySelector(".pv-sheet");
    for (const old of sheet.querySelectorAll(".pv-hit")) old.remove();
    page.lineRuns = null;
    page.hits = new Map();       // "region:line" -> its area
    const W = page.width, H = page.height;
    paras.forEach((para, index) => {
      for (const part of para.parts) {
        if (part.page !== page.number) continue;
        const r = page.layout.regions[part.region];
        if (!r) continue;
        const lines = r.lines.slice(part.from, part.to + 1);
        const pad = Math.max(...lines.map(l => l.h)) * 0.3;
        const x0 = Math.max(r.x0, Math.min(...lines.map(l => l.x0)) - pad);
        const x1 = Math.min(r.x1, Math.max(...lines.map(l => l.x1)) + pad);
        const y0 = Math.max(r.y0, lines[0].base - lines[0].h * 1.05);
        const y1 = Math.min(r.y1, lines[lines.length - 1].base + lines[lines.length - 1].h * 0.35);
        const hit = document.createElement("div");
        hit.className = "pv-hit";
        hit.dataset.para = index;
        hit.style.left = (x0 / W * 100).toFixed(3) + "%";
        hit.style.width = ((x1 - x0) / W * 100).toFixed(3) + "%";
        hit.style.top = (y0 / H * 100).toFixed(3) + "%";
        hit.style.height = ((y1 - y0) / H * 100).toFixed(3) + "%";
        for (let i = part.from; i <= part.to; i++) page.hits.set(part.region + ":" + i, { hit, x0, y0, w: x1 - x0, h: y1 - y0 });
        sheet.append(hit);
      }
    });
  }

  function placeAllHits() {
    for (const page of pages) placeHits(page);
    placeSideText();
    reobserve();   // puts the text back on the pages near the screen
  }

  // Side by side: what each page holds of every paragraph, next to the page. All pages at once, so that the
  // heights of the rows (and the place in the document) do not change while scrolling.
  function placeSideText() {
    for (const page of pages) page.sideEl.textContent = "";
    if (view !== "both") return;
    const byNumber = new Map(pages.map(p => [p.number, p]));
    paras.forEach((para, index) => {
      let last = null;
      for (const ln of para.lines) {
        if (last && last.page === ln.page) last.end = ln.end;
        else {
          last = { page: ln.page, at: ln.at, end: ln.end };
          const p = document.createElement("p");
          p.className = "pt-para" + (para.sep.includes("\n\n") && ln.at === 0 ? " gap" : "");
          p.dataset.para = index;
          runInfo.set(p, Object.assign(last, { para: index }));
          byNumber.get(ln.page).sideEl.append(p);
        }
      }
    });
    for (const page of pages) {
      for (const p of page.sideEl.children) {
        const info = runInfo.get(p);
        p.textContent = paras[info.para].text.slice(info.at, info.end);
      }
      if (!page.sideEl.firstChild) {
        const none = document.createElement("span");
        none.className = "empty";
        none.textContent = t("このページから抜き出せる文字はありません。");
        page.sideEl.append(none);
      }
    }
  }

  // The page's text, see-through, on top of the drawn letters, for selecting. Only for pages that come near the
  // screen: a long PDF has tens of thousands of runs.
  function placeRuns(page) {
    page.lineRuns = [];
    const placed = [];
    paras.forEach((para, index) => {
      for (const ln of para.lines) {
        if (ln.page !== page.number) continue;
        const area = page.hits.get(ln.region + ":" + ln.line);
        const line = page.layout.regions[ln.region].lines[ln.line];
        const spans = [];
        for (const run of line.runs) {
          const span = document.createElement("span");
          span.className = "pv-run";
          span.textContent = run.s;
          span.style.left = ((run.x0 - area.x0) / area.w * 100).toFixed(3) + "%";
          span.style.top = ((line.base - line.h * 0.98 - area.y0) / area.h * 100).toFixed(3) + "%";
          span.style.fontSize = (line.h * RUN_SCALE / page.width * 100).toFixed(4) + "cqw";
          area.hit.append(span);
          runInfo.set(span, { para: index, at: ln.at + run.at, end: ln.end });
          spans.push(span);
          placed.push({ span, w: (run.x1 - run.x0) / page.width });
        }
        page.lineRuns.push({ region: ln.region, base: line.base, h: line.h, spans });
      }
    });
    // Stretch each run to its printed width: measure all, then write all.
    const sheetWidth = page.el.querySelector(".pv-sheet").getBoundingClientRect().width;
    const widths = placed.map(p => p.span.getBoundingClientRect().width);
    placed.forEach((p, i) => {
      const sx = widths[i] ? p.w * sheetWidth / widths[i] : 1 / RUN_SCALE;
      p.span.style.transform = "scale(" + sx.toFixed(5) + "," + 1 / RUN_SCALE + ")";
    });
  }

  function rerender() {
    renderKey++;
    queue.length = 0;
    for (const page of pages) page.renderKey = 0;
    reobserve();
  }

  // Pages near the screen come back through the observer.
  function reobserve() {
    if (observer) for (const page of pages) { observer.unobserve(page.el); observer.observe(page.el); }
  }

  async function pump() {
    if (rendering) return;
    rendering = true;
    try {
      while (queue.length) {
        const page = queue.shift();
        if (page.renderKey === renderKey || !doc) continue;
        await renderPage(page);
      }
    } finally {
      rendering = false;
    }
  }

  async function renderPage(page) {
    const key = renderKey, myDoc = doc;
    const sheet = page.el.querySelector(".pv-sheet");
    // Scale so that the page fills its box at the screen's pixel density.
    const cssWidth = sheet.clientWidth || $("#reader").clientWidth;
    let scale = Math.min(4, (cssWidth * (window.devicePixelRatio || 1)) / page.width);
    if (page.width * page.height * scale * scale > MAX_CANVAS_PIXELS) scale = Math.sqrt(MAX_CANVAS_PIXELS / (page.width * page.height));
    try {
      const pdfPage = await myDoc.getPage(page.number);
      const vp = pdfPage.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(vp.width);
      canvas.height = Math.ceil(vp.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
      pdfPage.cleanup();
      if (key !== renderKey || myDoc !== doc) return;
      const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
      canvas.width = canvas.height = 0;   // let the memory go now
      if (!blob || key !== renderKey || myDoc !== doc) return;
      for (const url of page.urls) URL.revokeObjectURL(url);
      const url = URL.createObjectURL(blob);
      page.urls = [url];
      const img = document.createElement("img");
      img.alt = t("p.{n}", { n: page.number });
      img.draggable = false;
      img.src = url;
      const old = sheet.querySelector("img");
      if (old) old.remove();
      sheet.prepend(img);   // under the marks and the paragraph areas
      page.renderKey = key;
    } catch (err) {
      if (myDoc !== doc) return;   // the file was closed while rendering
      console.error(err);
      status(t("p.{n} を表示できませんでした。", { n: page.number }), true);
      page.renderKey = key;
    }
  }

  // ---------------------------------------------------------------- the text view

  function renderText() {
    const el = $("#textView");
    const text = Layout.joinParagraphs(paras);
    el.textContent = text;
    if (!text) {
      const empty = document.createElement("span");
      empty.className = "empty";
      empty.textContent = t("この PDF からは文字を抜き出せませんでした。");
      el.append(empty);
    }
    $("#copyAll").disabled = !text;
    $("#textView").hidden = view !== "text" || !pages.length;
  }

  loadSettings();
  wireControls();
  wireViews();
  wireSelection();
  wireDrop();
  setView(view);
  // PDF.js is an ES module, which browsers do not load into a page opened from a file; say so before a PDF is dropped.
  if (location.protocol === "file:") status(t("ファイルを直接開いたページでは、PDF を読む部品を読み込めません（ブラウザの決まりです）。公開サイトで開くか、フォルダで python -m http.server を動かして http://localhost:8000/ から開いてください。"), true);
  else {
    status(t("PDF を開いてください。"));
    loadLibrary().catch(() => {});   // ready before the first PDF is chosen; openFile() reports a failure
  }
})();
