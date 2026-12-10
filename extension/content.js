// Collector (top frame). On a recognised code host it grabs the WHOLE file by
// its raw URL (via the background worker) - no scrolling, even on virtualised
// editors. On an unknown code viewer it drives the editor's own scroll container
// top-to-bottom and stitches the rendered lines back together. On an ordinary
// page it falls back to the old page-text + images behaviour. `sites.js` (loaded
// before this script) provides Sites.* and defines which hosts are "files".

(() => {
  const SINK_HOSTS = [
    "page-copier-sink-zythos-projects.vercel.app",
    "page-copier-sink.vercel.app",
  ];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
  const isSink = () => SINK_HOSTS.includes(location.hostname);

  let busy = false;
  let scheduled = false;
  // Session-only dedupe: key -> last content sent. Skips redundant auto-captures;
  // the server + DB trigger handle durable cross-session dedupe by content hash.
  const lastSent = new Map();

  // ------------------------------------------------------------------ messaging
  function sendCapture(payload) {
    return chrome.runtime.sendMessage({ type: "capture", payload });
  }
  function grabFileViaBg(rawUrl, meta) {
    return chrome.runtime.sendMessage({ type: "grab-file", rawUrl, meta });
  }

  function shouldSend(key, content, force) {
    if (force) { lastSent.set(key, content); return true; }
    if (lastSent.get(key) === content) return false;
    lastSent.set(key, content);
    return true;
  }

  async function sendFile(content, meta, force, name) {
    const res = await sendCapture({ kind: "file", content, ...meta }).catch((e) => ({ ok: false, error: String(e) }));
    if (force) toast(res && res.ok ? `Captured ${name}` : `Capture failed`, res && res.ok ? "ok" : "err");
    return res;
  }

  // -------------------------------------------------------------------- toast UI
  let toastHost = null;
  function toast(msg, kind) {
    try {
      if (!toastHost || !toastHost.isConnected) {
        toastHost = document.createElement("div");
        toastHost.style.cssText = "position:fixed;z-index:2147483647;right:16px;bottom:16px;pointer-events:none;";
        (document.body || document.documentElement).appendChild(toastHost);
        toastHost.attachShadow({ mode: "open" });
      }
      const el = document.createElement("div");
      el.textContent = msg;
      el.style.cssText =
        "font:13px/1.4 system-ui,-apple-system,sans-serif;color:#fff;margin-top:6px;" +
        "padding:9px 13px;border-radius:9px;max-width:300px;box-shadow:0 6px 20px rgba(0,0,0,.35);" +
        "background:" + (kind === "err" ? "#b4231f" : "#1f7a3d") + ";";
      toastHost.shadowRoot.appendChild(el);
      setTimeout(() => { el.style.transition = "opacity .4s"; el.style.opacity = "0"; setTimeout(() => el.remove(), 420); }, 2300);
    } catch { /* ignore */ }
  }

  // ------------------------------------------------------------ generic capture
  function grabText() {
    return document.body ? document.body.innerText.trim() : "";
  }

  function grabImages() {
    const MIN = 60;
    const out = [];
    const seen = new Set();
    document.querySelectorAll("img").forEach((img) => {
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (w < MIN || h < MIN) return;
      const key = img.currentSrc || img.src;
      if (!key || seen.has(key)) return;
      seen.add(key);
      let data = null;
      try {
        const c = document.createElement("canvas");
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        c.getContext("2d").drawImage(img, 0, 0);
        const url = c.toDataURL("image/png"); // same-origin only; cross-origin throws
        if (url && url.indexOf("data:image/") === 0 && url.length > 100) data = url;
      } catch (e) { /* cross-origin: fall back to URL */ }
      out.push(data || key);
    });
    return out.slice(0, 12);
  }

  async function legacyCapture(base, force) {
    const text = grabText();
    const key = "text:" + location.href;
    if (text && shouldSend(key, text, force)) {
      await sendCapture({ kind: "text", content: text, ...base });
    }
    await sleep(600);
    for (const im of grabImages()) {
      if (im) { await sendCapture({ kind: "image", content: im, ...base }); await sleep(300); }
    }
    if (force) toast("Captured page", "ok");
  }

  // --------------------------------------------------------- code-viewer stitch
  // Known editor scroll containers, best first.
  const CONTAINER_SEL = [
    ".monaco-scrollable-element", // Monaco / VS Code web
    ".cm-scroller",               // CodeMirror 6
    ".CodeMirror-scroll",         // CodeMirror 5
    ".ace_scroller",              // Ace
  ];
  const LINE_SEL = ".view-line, .cm-line, .CodeMirror-line, .ace_line";

  function findCodeContainer() {
    for (const s of CONTAINER_SEL) {
      const el = document.querySelector(s);
      if (el && el.scrollHeight > el.clientHeight + 4) return el;
      if (el) return el; // present but fits on screen - still stitch (single pass)
    }
    // Generic: a scrollable ancestor of a large code block.
    const code = document.querySelector("pre code, pre, [role='code']");
    if (code) {
      let n = code;
      while (n && n !== document.body) {
        const st = getComputedStyle(n);
        if (/(auto|scroll)/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 4) return n;
        n = n.parentElement;
      }
    }
    return null;
  }

  function lineElements(container) {
    let els = container.querySelectorAll(LINE_SEL);
    if (els.length) return els;
    // Last-resort generic line guess.
    els = container.querySelectorAll('[class*="line"]');
    return els;
  }

  async function settle() { await raf(); await sleep(90); await raf(); }

  // Scroll the container top->bottom, keying each rendered line by its absolute
  // Y within the scrolled content so recycled/virtualised nodes collapse to one
  // logical line. Returns the reassembled file text (or "" if nothing found).
  async function autoScrollStitch(container) {
    const origTop = container.scrollTop;
    const byY = new Map();
    const step = Math.max(120, Math.floor(container.clientHeight * 0.8));
    const maxScroll = () => Math.max(0, container.scrollHeight - container.clientHeight);

    container.scrollTop = 0;
    await settle();

    let guard = 0;
    while (guard++ < 600) {
      const cRect = container.getBoundingClientRect();
      const els = lineElements(container);
      let i = 0;
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.height === 0) continue;
        const absY = Math.round(r.top - cRect.top + container.scrollTop);
        const t = (el.innerText || el.textContent || "").replace(/\n/g, "");
        const prev = byY.get(absY);
        if (prev === undefined || t.length > prev.length) byY.set(absY, t);
        // Yield periodically so a huge visible range never janks the page.
        if ((++i % 40) === 0) { if (self.scheduler?.yield) await self.scheduler.yield(); }
      }
      if (container.scrollTop >= maxScroll()) break;
      container.scrollTop = Math.min(maxScroll(), container.scrollTop + step);
      await settle();
    }

    container.scrollTop = origTop;
    const keys = [...byY.keys()].sort((a, b) => a - b);
    return keys.map((k) => byY.get(k)).join("\n").replace(/[ \t]+$/gm, "").replace(/\n{4,}/g, "\n\n\n").trimEnd();
  }

  // Best-effort filename for unknown code pages (lang guess + display only).
  function pageFileHint() {
    const seg = decodeURIComponent(location.pathname.split("/").filter(Boolean).pop() || "");
    if (seg.includes(".")) return seg;
    const m = (document.title || "").match(/([\w.\-]+\.\w{1,8})/);
    return m ? m[1] : "";
  }

  // ------------------------------------------------------------------- main run
  async function capture(force = false) {
    if (busy || isSink() || window.top !== window.self) return;
    let cfg;
    try { cfg = await chrome.storage.local.get(["enabled", "token"]); } catch { return; }
    if (!cfg || !cfg.token) { if (force) toast("Unlock the extension first", "err"); return; }
    if (!force && cfg.enabled === false) return;

    busy = true;
    try {
      const base = { site_url: location.href, site_title: document.title };
      const rec = typeof Sites !== "undefined" ? Sites.match(location.href) : null;

      // 1) Recognised code host: fetch the whole raw file in the background.
      if (rec && rec.isFile) {
        const meta = {
          file_key: rec.file_key, file_path: rec.file_path, repo: rec.repo,
          ref: rec.ref, lang: rec.lang, ...base,
        };
        const res = await grabFileViaBg(rec.rawUrl, meta).catch(() => ({ ok: false, fallback: true }));
        if (res && res.ok) {
          lastSent.set(rec.file_key, res.hash || rec.rawUrl); // mark seen this session
          if (force) toast(`Captured ${rec.file_name}`, "ok");
          return;
        }
        // Raw fetch blocked (private repo / 404): stitch the page instead, same key.
        const container = findCodeContainer();
        const text = container ? await autoScrollStitch(container) : grabText();
        if (text && shouldSend(rec.file_key, text, force)) await sendFile(text, meta, force, rec.file_name);
        else if (force) toast(`No change for ${rec.file_name}`, "ok");
        return;
      }

      // 2) Unknown host but it's clearly a code editor: scroll-stitch the file.
      const container = findCodeContainer();
      if (container) {
        const text = await autoScrollStitch(container);
        if (text && text.length > 20) {
          const hint = pageFileHint();
          const key = Sites.genericFileKey(location.href);
          const meta = {
            file_key: key, file_path: hint || null, repo: null, ref: null,
            lang: Sites.langFromPath(hint || location.pathname), ...base,
          };
          if (shouldSend(key, text, force)) await sendFile(text, meta, force, hint || "file");
          else if (force) toast("No change", "ok");
          return;
        }
      }

      // 3) Ordinary page: legacy text + images.
      await legacyCapture(base, force);
    } finally {
      busy = false;
    }
  }

  // Manual trigger from the popup button / keyboard shortcut.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === "capture-now") {
      capture(true).then(() => sendResponse({ ok: true })).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true; // async response
    }
  });

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; capture(false); }, 400);
  }

  // Detect in-page navigation (SPA route changes without a reload).
  (function hookNav() {
    for (const m of ["pushState", "replaceState"]) {
      const orig = history[m];
      history[m] = function () { const r = orig.apply(this, arguments); schedule(); return r; };
    }
    window.addEventListener("popstate", schedule);
    let href = location.href;
    setInterval(() => { if (location.href !== href) { href = location.href; schedule(); } }, 1500);
  })();

  // First pass shortly after load, to let code viewers mount.
  setTimeout(() => capture(false), 800);
})();
