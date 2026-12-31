// MV3 Service Worker for Local LLM Browser Bridge.
// Manages an explicit tab allowlist, chrome.tabs, chrome.scripting, and on-demand chrome.debugger sessions.

const ALLOWED_KEY = "allowedTabIds";
const MAX_BUFFER = 200;

// In-memory debugger state (rebuilt on demand when service worker wakes).
const attachedTabs = new Set();
const consoleBuffers = new Map(); // tabId -> Array
const networkBuffers = new Map(); // tabId -> Array

function isRestrictedUrl(url = "") {
  if (!url) return true;
  return /^(chrome|edge|brave|chrome-extension|moz-extension|devtools|view-source|about):/i.test(url) ||
    url.startsWith("https://chrome.google.com/webstore") ||
    url.startsWith("https://chromewebstore.google.com");
}

function isHttpUrl(url = "") {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function getAllowedSet() {
  const data = await chrome.storage.session.get(ALLOWED_KEY).catch(() => ({}));
  const ids = Array.isArray(data[ALLOWED_KEY]) ? data[ALLOWED_KEY] : [];
  return new Set(ids.filter((n) => typeof n === "number"));
}

async function saveAllowedSet(set) {
  await chrome.storage.session.set({ [ALLOWED_KEY]: [...set] });
}

function pushBuf(map, tabId, entry) {
  let buf = map.get(tabId);
  if (!buf) {
    buf = [];
    map.set(tabId, buf);
  }
  buf.push(entry);
  if (buf.length > MAX_BUFFER) buf.splice(0, buf.length - MAX_BUFFER);
}

function formatRemoteObject(obj) {
  if (!obj) return "";
  if ("value" in obj) {
    return typeof obj.value === "string" ? obj.value : JSON.stringify(obj.value);
  }
  if (obj.preview?.properties?.length) {
    const props = obj.preview.properties.map((p) => `${p.name}: ${p.value ?? p.type}`).join(", ");
    const more = obj.preview.overflow ? ", …" : "";
    return `${obj.description || obj.type} { ${props}${more} }`;
  }
  if (obj.description) return obj.description;
  return obj.type || "";
}

async function evalViaDebugger(tabId, code, via) {
  const run = (expression, returnByValue) => chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue,
    userGesture: true,
    includeCommandLineAPI: true,
    replMode: true,
    generatePreview: true,
  });

  let expr = code;
  let res;
  try {
    res = await run(expr, true);
  } catch (err) {
    const msg = String(err?.message || err);
    if (/circular|reference chain|serializ/i.test(msg)) {
      res = await run(expr, false);
    } else {
      throw err;
    }
  }
  if (res?.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS exception";
    if (/Illegal return statement/i.test(desc)) {
      expr = `(async () => { ${code} })()`;
      try {
        res = await run(expr, true);
      } catch (err) {
        if (/circular|reference chain|serializ/i.test(String(err?.message || err))) {
          res = await run(expr, false);
        } else {
          throw err;
        }
      }
      if (res?.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "JS exception");
      }
    } else {
      throw new Error(desc);
    }
  }
  const resultObj = res?.result;
  const value = resultObj && "value" in resultObj ? resultObj.value : formatRemoteObject(resultObj) || null;
  return { tab_id: tabId, via, result: value };
}

chrome.debugger.onEvent.addListener((source, method, params = {}) => {
  const tabId = source.tabId;
  if (!tabId) return;
  if (method === "Runtime.consoleAPICalled") {
    pushBuf(consoleBuffers, tabId, {
      ts: Date.now(),
      level: params.type || "log",
      text: (params.args || []).map(formatRemoteObject).join(" ").slice(0, 1000),
    });
  } else if (method === "Runtime.exceptionThrown") {
    const ex = params.exceptionDetails || {};
    pushBuf(consoleBuffers, tabId, {
      ts: Date.now(),
      level: "exception",
      text: `${ex.text || "Exception"} ${ex.exception?.description || ""}`.trim().slice(0, 1000),
    });
  } else if (method === "Log.entryAdded") {
    const entry = params.entry || {};
    pushBuf(consoleBuffers, tabId, {
      ts: Date.now(),
      level: entry.level || "info",
      text: `${entry.source || ""}: ${entry.text || ""}`.trim().slice(0, 1000),
    });
  } else if (method === "Network.requestWillBeSent") {
    pushBuf(networkBuffers, tabId, {
      ts: Date.now(),
      requestId: params.requestId,
      method: params.request?.method,
      url: String(params.request?.url || "").slice(0, 300),
      type: params.type,
    });
  } else if (method === "Network.responseReceived") {
    const buf = networkBuffers.get(tabId) || [];
    const hit = buf.find((r) => r.requestId === params.requestId);
    if (hit) {
      hit.status = params.response?.status;
      hit.mimeType = params.response?.mimeType;
    } else {
      pushBuf(networkBuffers, tabId, {
        ts: Date.now(),
        requestId: params.requestId,
        url: String(params.response?.url || "").slice(0, 300),
        status: params.response?.status,
        mimeType: params.response?.mimeType,
      });
    }
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId) attachedTabs.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  attachedTabs.delete(tabId);
  consoleBuffers.delete(tabId);
  networkBuffers.delete(tabId);
  const allowed = await getAllowedSet();
  if (allowed.delete(tabId)) await saveAllowedSet(allowed);
});

async function resolveAllowedTab(tabId) {
  const allowed = await getAllowedSet();
  if (typeof tabId === "number") {
    if (!allowed.has(tabId)) {
      throw new Error(`Tab ${tabId} is not in the allowed tabs list. Enable it in Settings or the extension popup.`);
    }
    const tab = await chrome.tabs.get(tabId);
    if (isRestrictedUrl(tab.url)) throw new Error(`Tab ${tabId} is a restricted browser page.`);
    return tab;
  }
  const tabs = await chrome.tabs.query({});
  const activeAllowed = tabs.find((t) => t.active && allowed.has(t.id) && !isRestrictedUrl(t.url));
  const firstAllowed = tabs.find((t) => allowed.has(t.id) && !isRestrictedUrl(t.url));
  const chosen = activeAllowed || firstAllowed;
  if (!chosen) {
    throw new Error("No allowed tabs selected. Open Settings or the extension popup and check the tab(s) to allow.");
  }
  return chosen;
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

async function listTabsRaw() {
  const [tabs, allowed] = await Promise.all([
    withTimeout(chrome.tabs.query({}), 5000, []),
    withTimeout(getAllowedSet(), 3000, new Set()),
  ]);
  const targets = await withTimeout(chrome.debugger.getTargets(), 1500, []);
  for (const t of targets) {
    if (t.tabId && t.attached) attachedTabs.add(t.tabId);
  }
  return {
    allowed: [...allowed],
    tabs: tabs.map((t) => ({
      id: t.id,
      windowId: t.windowId,
      title: t.title || "",
      url: t.url || "",
      active: Boolean(t.active),
      allowed: allowed.has(t.id),
      restricted: isRestrictedUrl(t.url),
      debuggerAttached: attachedTabs.has(t.id),
    })),
  };
}

async function isAttached(tabId) {
  if (attachedTabs.has(tabId)) return true;
  const targets = await withTimeout(chrome.debugger.getTargets(), 1500, []);
  const hit = targets.some((t) => t.tabId === tabId && t.attached);
  if (hit) attachedTabs.add(tabId);
  return hit;
}

async function attachDebugger(tabId) {
  if (await isAttached(tabId)) {
    return { tab_id: tabId, attached: true, already: true };
  }
  await chrome.debugger.attach({ tabId }, "1.3");
  attachedTabs.add(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Runtime.enable").catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, "Log.enable").catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, "Network.enable").catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  return { tab_id: tabId, attached: true };
}

async function detachDebugger(tabId) {
  await chrome.debugger.detach({ tabId }).catch(() => {});
  attachedTabs.delete(tabId);
  return { tab_id: tabId, attached: false };
}

async function detachAll() {
  const targets = await chrome.debugger.getTargets().catch(() => []);
  for (const t of targets) {
    if (t.tabId && t.attached) {
      await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
    }
  }
  attachedTabs.clear();
  return { ok: true };
}

async function runSnapshot(tabId, { maxItems = 60, offset = 0, scope = "all", find = "" } = {}) {
  const limit = Math.min(Math.max(Number(maxItems) || 60, 10), 150);
  const off = Math.max(0, Number(offset) || 0);
  const scopeStr = scope ? String(scope) : "all";
  const findStr = find ? String(find).trim() : "";
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [limit, off, scopeStr, findStr],
    func: (max, startOff, scopeArg, findArg) => {
      const clean = (s, n) => String(s || "").trim().replace(/\s+/g, " ").slice(0, n);
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      };
      const inViewport = (el) => {
        const r = el.getBoundingClientRect();
        return r.bottom >= -50 && r.top <= window.innerHeight + 50 && r.right >= -50 && r.left <= window.innerWidth + 50;
      };

      const allEls = [];
      const walk = (root) => {
        const kids = root.children || [];
        for (let i = 0; i < kids.length; i++) {
          const el = kids[i];
          allEls.push(el);
          if (el.shadowRoot) walk(el.shadowRoot);
          walk(el);
        }
      };
      let rootEl = document.body;
      if (scopeArg === "main") {
        rootEl = document.querySelector('[role="main"]') || document.querySelector("main") || document.body;
      } else if (scopeArg && scopeArg !== "all") {
        const found = document.querySelector(scopeArg);
        if (!found) return { error: `No element matched scope: ${scopeArg}` };
        rootEl = found;
      }
      walk(rootEl);

      const INTERACTIVE_SEL = [
        "a[href]", "button", "input", "select", "textarea", "summary",
        "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]",
        "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=option]",
        "[role=treeitem]", "[role=row]", "[role=listitem]", "[role=checkbox]",
        "[role=radio]", "[role=switch]", "[role=searchbox]", "[role=combobox]",
        "[contenteditable=true]", "[data-target=doc]", "[data-id][tabindex]",
        "[data-id][role=gridcell]", "[data-id][aria-label]", "tr",
      ].join(",");

      if ((startOff === 0 && !findArg) || !window.__llmRefs) {
        window.__llmRefs = new Map();
        window.__llmRefSeq = 1;
      }
      const rev = new Map();
      for (const [id, el] of window.__llmRefs.entries()) rev.set(el, id);

      const kindOf = (el) => {
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute("role") || "").toLowerCase();
        if (role) return role;
        if (tag === "a") return "link";
        if (tag === "input") return el.getAttribute("type") || "textbox";
        if (tag === "textarea") return "textbox";
        if (tag === "tr") return "row";
        return tag;
      };
      const labelOf = (el) => {
        const aria = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("alt");
        if (aria && clean(aria, 100)) return clean(aria, 100);
        const txt = clean(el.innerText || el.textContent, 140);
        if (txt) return txt;
        if ("value" in el && el.value) return clean(el.value, 80);
        return "";
      };
      const sectionOf = (el) => {
        if (el.closest?.('[role="main"], main')) return "main";
        if (el.closest?.('nav, [role="navigation"]')) return "nav";
        if (el.closest?.('aside, [role="complementary"]')) return "side";
        if (el.closest?.('header, [role="banner"]')) return "hdr";
        return "";
      };
      const hasMultipleItems = (node) => {
        const ids = new Set();
        for (const d of node.querySelectorAll("[data-id]")) {
          const id = d.getAttribute("data-id");
          if (id) ids.add(id);
          if (ids.size >= 2) return true;
        }
        return node.querySelectorAll('[data-target="doc"]').length >= 2;
      };

      const findLower = findArg.toLowerCase();
      const seenTextPerRow = new Set();
      const seenDataIds = new Set();
      const candidates = [];
      for (const el of allEls) {
        if (!el.matches?.(INTERACTIVE_SEL)) continue;
        if (el.disabled || el.getAttribute("aria-hidden") === "true") continue;
        if (!isVisible(el)) continue;
        const kind = kindOf(el);
        if ((kind === "row" || kind === "gridcell" || kind === "listitem" || el.hasAttribute("data-id")) && hasMultipleItems(el)) {
          continue;
        }
        const ownDataId = el.getAttribute("data-id");
        if (ownDataId && !el.matches?.('button, [role="button"], a[href]')) {
          if (seenDataIds.has(ownDataId)) continue;
          seenDataIds.add(ownDataId);
        }
        const text = labelOf(el);
        const href = el.tagName.toLowerCase() === "a" ? (el.getAttribute("href") || "").slice(0, 100) : "";
        if (!text && !href && !["textbox", "search", "checkbox", "radio", "select", "combobox"].includes(kind)) continue;
        if (findLower) {
          const hay = `${text} ${href} ${ownDataId || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("placeholder") || ""}`.toLowerCase();
          if (!hay.includes(findLower)) continue;
        }
        if (kind === "row" || kind === "listitem" || kind === "treeitem") {
          const key = `${kind}:${text}`;
          if (seenTextPerRow.has(key)) continue;
          seenTextPerRow.add(key);
        }
        const sec = sectionOf(el);
        const vis = inViewport(el);
        const rank = (vis ? 0 : 10) + (sec === "main" ? 0 : sec === "nav" || sec === "side" ? 1 : sec === "hdr" ? 2 : 3);
        candidates.push({ el, kind, text, href, sec, vis, rank });
      }

      candidates.sort((a, b) => a.rank - b.rank);
      const total = candidates.length;
      const slice = candidates.slice(startOff, startOff + max);

      const lines = [];
      for (const c of slice) {
        let ref = rev.get(c.el);
        if (!ref) {
          ref = window.__llmRefSeq++;
          window.__llmRefs.set(ref, c.el);
          rev.set(c.el, ref);
        }
        const secTag = c.sec ? `{${c.sec}} ` : "";
        const offTag = c.vis ? "" : " (offscreen)";
        const valTag = (c.el.tagName === "INPUT" || c.el.tagName === "TEXTAREA" || c.el.tagName === "SELECT") && c.el.value
          ? ` val="${clean(c.el.value, 40)}"` : "";
        const hrefTag = c.href ? ` -> ${c.href}` : "";
        const isSelectableRow = c.kind === "row" || c.el.hasAttribute("data-id") || c.el.getAttribute("data-target") === "doc" || c.el.hasAttribute("aria-selected");
        const did = (location.hostname === "drive.google.com" && !c.el.matches?.('button, [role="button"], a[href]')) ? (c.el.getAttribute("data-id") || "") : "";
        const idTag = did ? ` data-id="${did}"` : "";
        const hintTag = isSelectableRow && (location.hostname === "drive.google.com" || c.el.getAttribute("data-target") === "doc" || c.el.getAttribute("draggable") === "true")
          ? " [dblclick to open]" : "";
        lines.push(`[${ref}] ${secTag}${c.kind} "${c.text}"${valTag}${hrefTag}${idTag}${hintTag}${offTag}`);
      }

      const headings = [...document.querySelectorAll("h1,h2,h3")]
        .filter(isVisible)
        .slice(0, 10)
        .map((h) => `${h.tagName.toLowerCase()}: ${clean(h.innerText, 80)}`)
        .filter((h) => !h.endsWith(": "));

      const scrollEl = document.scrollingElement || document.documentElement;
      const header = [
        `Page: ${clean(document.title, 120)}`,
        `URL: ${location.href}`,
        `Scroll: ${Math.round(window.scrollY)} / ${scrollEl.scrollHeight}px (viewport ${window.innerWidth}x${window.innerHeight})`,
      ];
      if (headings.length) header.push(`Headings: ${headings.join(" | ")}`);
      const filterTag = findArg ? `, find="${findArg}"` : "";
      const rangeStr = total === 0 ? "0" : `${startOff + 1}-${Math.min(startOff + slice.length, total)} of ${total}`;
      header.push(`Elements: ${rangeStr} (scope=${scopeArg}${filterTag}${startOff + slice.length < total ? `, offset=${startOff + slice.length} for more` : ""})`);
      if (!lines.length && findArg) lines.push(`(no visible elements matched "${findArg}" — try dom_snapshot without find, scroll, or eval_js)`);
      return {
        title: document.title,
        url: location.href,
        total,
        returned: slice.length,
        snapshot: [...header, "", ...lines].join("\n"),
      };
    },
  });
  if (!res?.result || typeof res.result !== "object") {
    throw new Error(`dom_snapshot got no result from tab ${tabId} (frame may be navigating, discarded, or restricted).`);
  }
  if (res.result.error) throw new Error(res.result.error);
  return res.result;
}

async function waitForTabSettle(tabId, prevUrl, maxMs = 3500, isNav = false) {
  const start = Date.now();
  let sawChange = false;
  let last = await chrome.tabs.get(tabId).catch(() => null);
  while (Date.now() - start < maxMs) {
    await new Promise((r) => setTimeout(r, 150));
    last = await chrome.tabs.get(tabId).catch(() => null);
    if (!last) break;
    if (prevUrl && last.url !== prevUrl) sawChange = true;
    if (isNav) {
      if ((sawChange || Date.now() - start >= 450) && last.status === "complete") {
        await new Promise((r) => setTimeout(r, 150));
        return chrome.tabs.get(tabId).catch(() => last);
      }
    } else if (sawChange && last.status === "complete") {
      await new Promise((r) => setTimeout(r, 150));
      return chrome.tabs.get(tabId).catch(() => last);
    }
  }
  return last;
}

async function buildActionResponse(tabId, metaLines, extra = {}, snapMax = 30) {
  let snapText = "";
  try {
    const snap = await runSnapshot(tabId, { maxItems: snapMax, offset: 0, scope: "all", find: "" });
    snapText = snap?.snapshot || "";
    if (snap?.url && !extra.url) extra.url = snap.url;
    if (snap?.title && !extra.title) extra.title = snap.title;
  } catch (err) {
    snapText = `(Could not snapshot updated page: ${err?.message || err})`;
  }
  return {
    tab_id: tabId,
    ok: true,
    ...extra,
    snapshot: [...metaLines, "", snapText].join("\n"),
  };
}

async function runAction(action, args = {}) {
  switch (action) {
    case "tab_list_raw":
      return listTabsRaw();

    case "set_allowed_tabs": {
      const ids = Array.isArray(args.tab_ids) ? args.tab_ids.filter((n) => typeof n === "number") : [];
      await saveAllowedSet(new Set(ids));
      return { allowed: ids };
    }

    case "debugger_detach_all":
      return detachAll();

    case "reload_extension":
      setTimeout(() => chrome.runtime.reload(), 120);
      return { reloading: true };

    case "tab_list": {
      const raw = await listTabsRaw();
      const allowedTabs = raw.tabs.filter((t) => t.allowed);
      if (!allowedTabs.length) {
        return { tabs: [], note: "No allowed tabs selected. Enable tab(s) in Settings or the extension popup." };
      }
      return {
        tabs: allowedTabs.map((t) => ({
          id: t.id, title: t.title, url: t.url.slice(0, 200), active: t.active,
          ...(t.debuggerAttached ? { debuggerAttached: true } : {}),
        })),
      };
    }

    case "page_info": {
      const tab = await resolveAllowedTab(args.tab_id);
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => ({
          url: location.href,
          title: document.title,
          readyState: document.readyState,
          viewport: { w: window.innerWidth, h: window.innerHeight },
          scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
          elements: document.querySelectorAll("*").length,
          localStorageKeys: (() => { try { return Object.keys(localStorage).slice(0, 50); } catch { return []; } })(),
          sessionStorageKeys: (() => { try { return Object.keys(sessionStorage).slice(0, 50); } catch { return []; } })(),
        }),
      });
      if (!res?.result || typeof res.result !== "object") {
        throw new Error(`page_info got no result from tab ${tab.id} (status=${tab.status || "?"}, discarded=${Boolean(tab.discarded)}, url=${tab.url || ""}).`);
      }
      return { tab_id: tab.id, ...res.result };
    }

    case "page_text": {
      const tab = await resolveAllowedTab(args.tab_id);
      const selector = args.selector ? String(args.selector) : "";
      const offset = Math.max(0, Number(args.offset) || 0);
      const maxChars = Math.min(Math.max(Number(args.max_chars) || 8000, 200), 12000);
      const extractFn = (sel, off, max) => {
        try {
          const cleanText = (s) => String(s || "")
            .replace(/\r/g, "")
            .replace(/[ \t]+/g, " ")
            .replace(/\n{3,}/g, "\n\n")
            .trim();
          const collectShadowText = (root) => {
            const chunks = [];
            const walk = (node) => {
              if (!node) return;
              if (node.nodeType === 3) {
                const t = node.nodeValue?.trim();
                if (t) chunks.push(t);
                return;
              }
              if (node.nodeType !== 1 && node.nodeType !== 11) return;
              if (node.nodeType === 1) {
                const tag = node.tagName;
                if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") return;
                const st = getComputedStyle(node);
                if (st.display === "none" || st.visibility === "hidden") return;
                if (node.shadowRoot) walk(node.shadowRoot);
              }
              const kids = node.childNodes || [];
              for (let i = 0; i < kids.length; i++) walk(kids[i]);
            };
            walk(root);
            return cleanText(chunks.join("\n"));
          };
          const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "BLOCKQUOTE", "TR", "BR", "HR"]);
          const readWithoutMathDupes = (root) => {
            const parts = [];
            const walk = (node) => {
              if (!node) return;
              if (node.nodeType === 3) {
                const v = node.nodeValue;
                if (v && v.trim()) parts.push(v);
                return;
              }
              if (node.nodeType !== 1 && node.nodeType !== 11) return;
              if (node.nodeType === 1) {
                const tag = node.tagName;
                if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") return;
                const cls = typeof node.className === "string" ? node.className : "";
                if (cls.includes("katex-html") || cls.includes("MathJax_Preview")) return;
                if (node.matches?.(".katex")) {
                  const ann = node.querySelector('annotation[encoding="application/x-tex"], annotation');
                  const tex = ann?.textContent?.trim();
                  if (tex) {
                    const disp = node.classList?.contains("katex-display") || node.closest?.(".katex-display");
                    parts.push(disp ? `\n$$${tex}$$\n` : ` $${tex}$ `);
                    return;
                  }
                }
                if (tag === "MJX-CONTAINER") {
                  const label = node.getAttribute?.("aria-label") || node.querySelector?.("mjx-assistive-mml")?.textContent || "";
                  if (label.trim()) {
                    parts.push(` ${label.trim()} `);
                    return;
                  }
                }
                const st = getComputedStyle(node);
                if (st.display === "none" || st.visibility === "hidden") return;
                if (BLOCK_TAGS.has(tag)) parts.push("\n");
                if (node.shadowRoot) walk(node.shadowRoot);
              }
              const kids = node.childNodes || [];
              for (let i = 0; i < kids.length; i++) walk(kids[i]);
              if (node.nodeType === 1 && BLOCK_TAGS.has(node.tagName)) parts.push("\n");
            };
            walk(root);
            return cleanText(parts.join(""));
          };
          const readNode = (node) => {
            if (!node) return "";
            if (node.querySelector?.(".katex, mjx-container, .MathJax")) {
              const deduped = readWithoutMathDupes(node);
              if (deduped.length >= 20) return deduped;
            }
            return cleanText(node.innerText || node.textContent || "");
          };

          let root = null;
          let source = "";
          let raw = "";
          if (sel) {
            root = document.querySelector(sel);
            if (!root) return { error: `No element matched selector: ${sel}` };
            raw = readNode(root);
            source = sel;
          } else {
            const main = document.querySelector('[role="main"]') || document.querySelector("main");
            if (main) {
              raw = readNode(main);
              source = main.getAttribute("role") || "main";
            }
            if (raw.length < 20 && document.body) {
              const bodyRaw = readNode(document.body);
              if (bodyRaw.length > raw.length) {
                raw = bodyRaw;
                source = "body";
              }
            }
            if (raw.length < 20 && (document.body || document.documentElement)) {
              const shadowRaw = collectShadowText(document.body || document.documentElement);
              if (shadowRaw.length > raw.length) {
                raw = shadowRaw;
                source = "body (shadow)";
              }
            }
            if (!source) source = "body";
          }

          const slice = raw.slice(off, off + max);
          const truncated = off + slice.length < raw.length;
          const nextOffset = truncated ? off + slice.length : null;
          return {
            title: document.title || "",
            url: location.href || "",
            ready_state: document.readyState || "",
            source,
            total_chars: raw.length,
            offset: off,
            max_chars: max,
            truncated,
            next_offset: nextOffset,
            text: slice,
            ...(truncated ? { hint: `More text remains (${raw.length - nextOffset} chars left). Call page_text again with offset=${nextOffset}, max_chars=${max}${sel ? `, selector=${JSON.stringify(sel)}` : ""} before giving the final summary.` } : {}),
          };
        } catch (err) {
          return { error: `${err?.name || "Error"}: ${err?.message || err}` };
        }
      };

      const runExtract = async (allFrames = false) => chrome.scripting.executeScript({
        target: allFrames ? { tabId: tab.id, allFrames: true } : { tabId: tab.id },
        args: [selector, offset, maxChars],
        func: extractFn,
      });

      let results = await runExtract(false);
      let top = results?.[0]?.result;
      if (!top || typeof top !== "object") {
        // Retry once in case the tab was mid-navigation or swapping frames.
        await new Promise((r) => setTimeout(r, 300));
        results = await runExtract(false);
        top = results?.[0]?.result;
      }
      if (!top || typeof top !== "object") {
        if (await isAttached(tab.id)) {
          const ev = await evalViaDebugger(tab.id, `(() => {
            const m = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : `(document.querySelector('[role="main"]') || document.querySelector('main') || document.body)`};
            const text = String((m && (m.innerText || m.textContent)) || '').trim();
            const slice = text.slice(${offset}, ${offset + maxChars});
            const truncated = ${offset} + slice.length < text.length;
            const nextOffset = truncated ? ${offset} + slice.length : null;
            return { title: document.title || '', url: location.href || '', source: 'cdp_fallback', total_chars: text.length, offset: ${offset}, max_chars: ${maxChars}, truncated, next_offset: nextOffset, text: slice, ...(truncated ? { hint: 'More text remains (' + (text.length - nextOffset) + ' chars left). Call page_text again with offset=' + nextOffset + ', max_chars=${maxChars} before giving the final summary.' } : {}) };
          })()`, "debugger");
          if (ev?.result && typeof ev.result === "object") return { tab_id: tab.id, ...ev.result };
        }
        throw new Error(`page_text got no result from tab ${tab.id} (status=${tab.status || "?"}, discarded=${Boolean(tab.discarded)}, url=${tab.url || ""}). Reload the tab or try eval_js / debugger_attach.`);
      }
      if (top.error) throw new Error(top.error);

      // If the top frame is effectively empty and no explicit selector was given, check readable subframes.
      if (!selector && top.total_chars < 20) {
        const frameResults = await runExtract(true).catch(() => []);
        const subChunks = [];
        for (const fr of frameResults) {
          if (fr.frameId === 0 || !fr.result || fr.result.error || !fr.result.text) continue;
          subChunks.push(`[frame: ${fr.result.url}]\n${fr.result.text}`);
        }
        if (subChunks.length) {
          const combined = subChunks.join("\n\n");
          const slice = combined.slice(offset, offset + maxChars);
          const truncated = offset + slice.length < combined.length;
          const nextOffset = truncated ? offset + slice.length : null;
          top = {
            ...top,
            source: "subframes",
            total_chars: combined.length,
            offset,
            max_chars: maxChars,
            truncated,
            next_offset: nextOffset,
            text: slice,
            ...(truncated ? { hint: `More text remains (${combined.length - nextOffset} chars left). Call page_text again with offset=${nextOffset}, max_chars=${maxChars} before giving the final summary.` } : {}),
          };
        } else if (top.total_chars === 0) {
          top.note = `Page returned 0 chars of visible text (readyState=${top.ready_state || "?"}). It may still be loading, canvas/PDF-rendered, or inside a cross-origin frame; try dom_snapshot or eval_js.`;
        }
      }
      return { tab_id: tab.id, ...top };
    }

    case "dom_snapshot": {
      const tab = await resolveAllowedTab(args.tab_id);
      const snap = await runSnapshot(tab.id, {
        maxItems: args.max_items,
        offset: args.offset,
        scope: args.scope,
        find: args.find,
      });
      return { tab_id: tab.id, ...snap };
    }

    case "page_action": {
      const tab = await resolveAllowedTab(args.tab_id);
      const act = String(args.action || "").toLowerCase();
      const beforeTabUrl = tab.url || "";
      if (act === "goto" || act === "back" || act === "forward" || act === "reload") {
        if (act === "goto") {
          const url = String(args.url || "");
          if (!isHttpUrl(url)) throw new Error("Only http:// and https:// URLs are allowed.");
          await chrome.tabs.update(tab.id, { url });
        } else if (act === "back") {
          try { await chrome.tabs.goBack(tab.id); }
          catch (err) { throw new Error(`Cannot go back: ${err?.message || "no previous page in history"}`); }
        } else if (act === "forward") {
          try { await chrome.tabs.goForward(tab.id); }
          catch (err) { throw new Error(`Cannot go forward: ${err?.message || "no forward page in history"}`); }
        } else {
          await chrome.tabs.reload(tab.id);
        }
        const after = await waitForTabSettle(tab.id, beforeTabUrl, 3500, true);
        const urlChanged = Boolean(after && beforeTabUrl && after.url !== beforeTabUrl);
        const lines = [
          `Action: ${act}`,
          `URL changed: ${urlChanged}${beforeTabUrl && urlChanged ? ` (from ${beforeTabUrl})` : ""}`,
        ];
        if (!urlChanged && (act === "back" || act === "forward")) {
          lines.push(`Hint: URL did not change — there may be no ${act === "back" ? "previous" : "next"} page in history.`);
        }
        return buildActionResponse(tab.id, lines, {
          action: act,
          url: after?.url || beforeTabUrl,
          title: after?.title || "",
          url_changed: urlChanged,
        });
      }
      // For dblclick, attach CDP up front so we send ONE single trusted OS-level double-click
      // (never double-firing synthetic + CDP on toggles/modals) and measure coordinates AFTER the infobar settles.
      let cdpReady = false;
      let autoAttached = false;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      if (act === "dblclick") {
        if (await isAttached(tab.id)) {
          cdpReady = true;
        } else {
          try {
            await attachDebugger(tab.id);
            cdpReady = true;
            autoAttached = true;
            await sleep(120);
          } catch {
            cdpReady = false; // e.g., DevTools already open on that tab — fall back to synthetic
          }
        }
      }
      if (act === "fill") {
        const val = String(args.value ?? "");
        const token = `lf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const norm = (s) => String(s ?? "").replace(/\r\n/g, "\n");
        const matchesVal = (actual, expected, isCE) => {
          const a = norm(actual);
          const e = norm(expected);
          if (a === e) return true;
          if (isCE && a.replace(/\n$/, "") === e.replace(/\n$/, "")) return true;
          return false;
        };

        // Step 1 (ISOLATED world, where window.__llmRefs lives): resolve & descend into editable target,
        // tag it with a temporary attribute so MAIN-world script & CDP can locate the exact node (even in Shadow DOM).
        const [prepRes] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [Number.isFinite(args.ref) ? args.ref : null, args.selector ? String(args.selector) : "", token],
          func: (refArg, selArg, fillToken) => {
            let el = null;
            if (typeof refArg === "number") {
              el = window.__llmRefs?.get(refArg);
              if (!el || !el.isConnected) return { ok: false, error: `Ref [${refArg}] is missing or stale — call dom_snapshot again.` };
            } else if (selArg) {
              el = document.querySelector(selArg);
              if (!el) return { ok: false, error: `No element matched selector: ${selArg}` };
            } else {
              return { ok: false, error: 'Action "fill" requires ref (from dom_snapshot) or selector.' };
            }

            const EDIT_SEL = [
              "textarea",
              'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="file"]):not([type="image"])',
              '[contenteditable="true"]',
              '[contenteditable=""]',
              '[contenteditable="plaintext-only"]',
            ].join(",");
            const findEditable = (node) => {
              if (!node) return null;
              if (node.tagName === "LABEL" && node.control) return node.control;
              if (node.tagName === "TEXTAREA" || node.isContentEditable) return node;
              if (node.tagName === "INPUT" && node.matches?.(EDIT_SEL)) return node;
              if (node.shadowRoot) {
                const sHit = node.shadowRoot.querySelector(EDIT_SEL);
                if (sHit) return sHit;
              }
              return node.querySelector?.(EDIT_SEL) || null;
            };
            const target = findEditable(el);
            if (!target) {
              return { ok: false, error: `Target ${el.tagName.toLowerCase()} is not editable and contains no input/textarea/contenteditable.` };
            }
            if (target.disabled || target.readOnly) {
              return { ok: false, error: `Target ${target.tagName.toLowerCase()} is ${target.disabled ? "disabled" : "read-only"}.` };
            }
            target.scrollIntoView?.({ behavior: "instant", block: "center" });
            target.setAttribute("data-llm-fill-id", fillToken);
            const r = target.getBoundingClientRect();
            const isCE = Boolean(target.isContentEditable);
            return {
              ok: true,
              tag: target.tagName.toLowerCase(),
              isCE,
              wasWrapped: target !== el,
              beforeVal: isCE ? (target.innerText ?? target.textContent ?? "") : (target.value ?? ""),
              x: r.left + Math.min(Math.max(12, r.width / 2), Math.max(12, r.width - 12)),
              y: r.top + r.height / 2,
            };
          },
        });
        if (!prepRes?.result?.ok) throw new Error(prepRes?.result?.error || "page_action fill failed");
        const prep = prepRes.result;

        // Shared MAIN-world helpers (pierces open Shadow DOM).
        const runInMain = async (func, fnArgs) => {
          const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", args: fnArgs, func });
          return r?.result;
        };
        const cleanupFillAttr = () => chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [token],
          func: (fillToken) => {
            const walk = (root) => {
              const hit = root.querySelector?.(`[data-llm-fill-id="${fillToken}"]`);
              if (hit) { hit.removeAttribute("data-llm-fill-id"); return true; }
              for (const el of root.querySelectorAll?.("*") || []) {
                if (el.shadowRoot && walk(el.shadowRoot)) return true;
              }
              return false;
            };
            walk(document);
          },
        }).catch(() => {});

        const findAndReadBack = async () => runInMain((fillToken) => {
          const walk = (root) => {
            const hit = root.querySelector?.(`[data-llm-fill-id="${fillToken}"]`);
            if (hit) return hit;
            for (const el of root.querySelectorAll?.("*") || []) {
              if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; }
            }
            return null;
          };
          const target = walk(document);
          if (!target) return null;
          return target.isContentEditable ? (target.innerText ?? target.textContent ?? "") : (target.value ?? "");
        }, [token]);

        try {
          let via = "";
          let actual = prep.beforeVal;
          let matched = false;
          const alreadyAttached = await isAttached(tab.id);

          // Step 2A: For plain <input>/<textarea> when debugger isn't already attached, try MAIN-world
          // React/Vue/Angular-aware fill first (avoids attaching the debugger banner unnecessarily).
          if (!prep.isCE && !alreadyAttached) {
            const mainRes = await runInMain((fillToken, nextVal) => {
              const walk = (root) => {
                const hit = root.querySelector?.(`[data-llm-fill-id="${fillToken}"]`);
                if (hit) return hit;
                for (const el of root.querySelectorAll?.("*") || []) {
                  if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; }
                }
                return null;
              };
              const target = walk(document);
              if (!target) return { ok: false, error: "Editable element disappeared before fill." };
              target.focus?.();
              target.click?.();
              const prevVal = target.value ?? "";
              target.dispatchEvent(new InputEvent("beforeinput", {
                bubbles: true, cancelable: true, inputType: "insertReplacementText", data: nextVal,
              }));
              const proto = target.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              if (setter && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) setter.call(target, nextVal);
              else target.value = nextVal;
              // Reset React's internal value tracker so controlled inputs recognize the change.
              if (target._valueTracker && typeof target._valueTracker.setValue === "function") {
                target._valueTracker.setValue(prevVal);
              }
              target.dispatchEvent(new InputEvent("input", {
                bubbles: true, inputType: "insertText", data: nextVal,
              }));
              target.dispatchEvent(new Event("change", { bubbles: true }));
              return { ok: true, actual: target.value ?? "" };
            }, [token, val]);
            await sleep(80);
            if (mainRes?.ok) {
              actual = (await findAndReadBack()) ?? mainRes.actual;
              matched = matchesVal(actual, val, false);
              via = "main_world_setter";
            }
          }

          // Step 2B: For contenteditable editors, already-attached tabs, or when MAIN-world fill didn't stick,
          // use trusted CDP Input.insertText (works with React/Lexical/Slate/ProseMirror/isTrusted checks).
          if (!matched) {
            let canCdp = alreadyAttached;
            if (!canCdp) {
              try {
                await attachDebugger(tab.id);
                canCdp = true;
                autoAttached = true;
                await sleep(120);
              } catch {
                canCdp = false;
              }
            }
            if (canCdp) {
              await chrome.debugger.sendCommand({ tabId: tab.id }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
              // Re-measure coordinates after any debugger infobar shift and focus/select existing content.
              const selRes = await runInMain((fillToken) => {
                const walk = (root) => {
                  const hit = root.querySelector?.(`[data-llm-fill-id="${fillToken}"]`);
                  if (hit) return hit;
                  for (const el of root.querySelectorAll?.("*") || []) {
                    if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; }
                  }
                  return null;
                };
                const target = walk(document);
                if (!target) return null;
                target.scrollIntoView?.({ behavior: "instant", block: "center" });
                const r = target.getBoundingClientRect();
                const isCE = Boolean(target.isContentEditable);
                const cur = isCE ? (target.innerText ?? target.textContent ?? "") : (target.value ?? "");
                return {
                  isCE,
                  hasText: cur.length > 0,
                  x: r.left + Math.min(Math.max(12, r.width / 2), Math.max(12, r.width - 12)),
                  y: r.top + r.height / 2,
                };
              }, [token]);
              if (selRes) {
                const cx = Math.round(selRes.x);
                const cy = Math.round(selRes.y);
                await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
                await sleep(20);
                await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
                await sleep(30);
                // Select all via DOM API (cross-platform, works for input/textarea & contenteditable) then clear.
                await runInMain((fillToken) => {
                  const walk = (root) => {
                    const hit = root.querySelector?.(`[data-llm-fill-id="${fillToken}"]`);
                    if (hit) return hit;
                    for (const el of root.querySelectorAll?.("*") || []) {
                      if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; }
                    }
                    return null;
                  };
                  const target = walk(document);
                  if (!target) return;
                  target.focus?.();
                  if (target.isContentEditable) {
                    const range = document.createRange();
                    range.selectNodeContents(target);
                    const sel = window.getSelection();
                    sel?.removeAllRanges();
                    sel?.addRange(range);
                  } else if (typeof target.setSelectionRange === "function") {
                    try { target.setSelectionRange(0, String(target.value || "").length); } catch { target.select?.(); }
                  } else {
                    target.select?.();
                  }
                }, [token]);
                if (selRes.hasText || val === "") {
                  await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchKeyEvent", {
                    type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
                  });
                  await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchKeyEvent", {
                    type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
                  });
                  await sleep(20);
                }
                if (val.length > 0) {
                  if (selRes.isCE && val.includes("\n")) {
                    const parts = norm(val).split("\n");
                    for (let i = 0; i < parts.length; i++) {
                      if (parts[i]) await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.insertText", { text: parts[i] });
                      if (i + 1 < parts.length) {
                        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchKeyEvent", {
                          type: "keyDown", key: "Enter", code: "Enter", modifiers: 8, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
                        });
                        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchKeyEvent", {
                          type: "keyUp", key: "Enter", code: "Enter", modifiers: 8, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
                        });
                      }
                    }
                  } else {
                    await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.insertText", { text: val });
                  }
                }
                await sleep(80);
                actual = (await findAndReadBack()) ?? "";
                matched = matchesVal(actual, val, selRes.isCE);
                via = autoAttached ? "cdp_insertText (auto-attached)" : "cdp_insertText";
              }
            } else if (prep.isCE) {
              // Last-resort fallback if CDP cannot attach (e.g. DevTools open on the tab).
              const ceRes = await runInMain((fillToken, nextVal) => {
                const walk = (root) => {
                  const hit = root.querySelector?.(`[data-llm-fill-id="${fillToken}"]`);
                  if (hit) return hit;
                  for (const el of root.querySelectorAll?.("*") || []) {
                    if (el.shadowRoot) { const r = walk(el.shadowRoot); if (r) return r; }
                  }
                  return null;
                };
                const target = walk(document);
                if (!target) return { ok: false };
                target.focus?.();
                const range = document.createRange();
                range.selectNodeContents(target);
                const sel = window.getSelection();
                sel?.removeAllRanges();
                sel?.addRange(range);
                const okExec = document.execCommand?.("insertText", false, nextVal);
                if (!okExec) {
                  target.textContent = nextVal;
                  target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: nextVal }));
                }
                return { ok: true, actual: target.innerText ?? target.textContent ?? "" };
              }, [token, val]);
              await sleep(60);
              if (ceRes?.ok) {
                actual = (await findAndReadBack()) ?? ceRes.actual;
                matched = matchesVal(actual, val, true);
                via = "execCommand_insertText";
              }
            }
          }

          const detail = `filled ${prep.tag}${prep.wasWrapped ? " (inside ref)" : ""} with "${val.slice(0, 40)}"`;
          const metaLines = [
            `Action: ${detail}`,
            `Via: ${via || "none"}`,
            `Matched: ${matched} (readback: "${norm(actual).slice(0, 80)}")`,
          ];
          if (!matched) {
            metaLines.push(`Warning: element value did not match requested text. Try eval_js to inspect/set it or verify the target ref.`);
          }
          return buildActionResponse(tab.id, metaLines, {
            action: "fill",
            detail,
            via,
            matched,
            value: actual,
          });
        } finally {
          await cleanupFillAttr();
        }
      }
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [{ ...args, skipSyntheticDblClick: cdpReady }],
        func: ({ action, ref, selector, value, key, direction, amount, skipSyntheticDblClick }) => {
          const actName = String(action || "").toLowerCase();
          const findTarget = () => {
            if (typeof ref === "number") {
              const el = window.__llmRefs?.get(ref);
              if (!el || !el.isConnected) {
                return { err: `Ref [${ref}] is missing or stale — call dom_snapshot again.` };
              }
              return { el };
            }
            if (selector) {
              const el = document.querySelector(selector);
              if (!el) return { err: `No element matched selector: ${selector}` };
              return { el };
            }
            return { el: null };
          };
          const hitPoint = (el) => {
            // For wide grid/file rows, pick the first visible non-button cell/label so we don't hit hidden nodes,
            // blank padding, or trailing "More actions" buttons.
            const pickVisible = (root) => {
              for (const sel of ['[data-column-field="name"]', '[role="gridcell"]:first-child', '[role="gridcell"]', '[data-tooltip]']) {
                for (const cand of root.querySelectorAll(sel)) {
                  if (cand.matches?.('button, [role="button"]') && cand.getAttribute('aria-label')?.match(/more|action|menu/i)) continue;
                  const cr = cand.getBoundingClientRect();
                  if (cr.width > 4 && cr.height > 4) return cand;
                }
              }
              return root;
            };
            const target = pickVisible(el);
            const r = target.getBoundingClientRect();
            const wide = r.width > 300;
            return {
              x: r.left + (wide ? Math.min(80, r.width * 0.2) : r.width / 2),
              y: r.top + r.height / 2,
              target,
            };
          };
          const fireMouse = (el, type, pt) => {
            const p = pt || hitPoint(el);
            const opts = {
              bubbles: true, cancelable: true, view: window,
              clientX: p.x, clientY: p.y,
              button: 0, buttons: type === "mouseup" || type === "click" ? 0 : 1,
            };
            p.target.dispatchEvent(new PointerEvent(type.replace("mouse", "pointer"), opts));
            p.target.dispatchEvent(new MouseEvent(type, opts));
          };

          if (actName === "scroll") {
            const { el, err } = findTarget();
            if (err) return { ok: false, error: err };
            if (el) {
              el.scrollIntoView({ behavior: "instant", block: "center" });
              return { ok: true, detail: `scrolled ref [${ref || selector}] into view` };
            }
            const dir = String(direction || "down").toLowerCase();
            const dist = Math.max(100, Math.min(Number(amount) || Math.round(window.innerHeight * 0.8), 4000));
            const se = document.scrollingElement || document.documentElement;
            if (dir === "top") window.scrollTo(0, 0);
            else if (dir === "bottom") window.scrollTo(0, se.scrollHeight);
            else if (dir === "up") window.scrollBy(0, -dist);
            else window.scrollBy(0, dist);
            return { ok: true, detail: `scrolled ${dir}`, scrollY: Math.round(window.scrollY), scrollHeight: se.scrollHeight };
          }

          if (actName === "press") {
            const { el, err } = findTarget();
            if (err) return { ok: false, error: err };
            const target = el || document.activeElement || document.body;
            const k = String(key || "Enter");
            if (el) el.focus?.();
            const kOpts = { key: k, code: k, bubbles: true, cancelable: true };
            const okDown = target.dispatchEvent(new KeyboardEvent("keydown", kOpts));
            target.dispatchEvent(new KeyboardEvent("keypress", kOpts));
            target.dispatchEvent(new KeyboardEvent("keyup", kOpts));
            if (k === "Enter" && okDown && target.form && typeof target.form.requestSubmit === "function") {
              target.form.requestSubmit();
            }
            return { ok: true, detail: `pressed ${k} on ${target.tagName?.toLowerCase() || "page"}` };
          }

          const { el, err } = findTarget();
          if (err) return { ok: false, error: err };
          if (!el) return { ok: false, error: `Action "${actName}" requires ref (from dom_snapshot) or selector.` };
          el.scrollIntoView?.({ behavior: "instant", block: "center" });

          const beforeUrl = location.href;
          const isRowLike = (node) =>
            node.matches?.('[role="row"], [role="treeitem"], [role="option"], [data-id], [data-target="doc"]');

          const isMultiItemContainer = (node) => {
            const ids = new Set();
            for (const d of node.querySelectorAll("[data-id]")) {
              const id = d.getAttribute("data-id");
              if (id) ids.add(id);
              if (ids.size >= 2) return true;
            }
            return node.querySelectorAll('[data-target="doc"]').length >= 2;
          };
          if ((actName === "click" || actName === "dblclick") && isMultiItemContainer(el)) {
            return {
              ok: false,
              error: `Ref [${ref}] is a multi-item container ("${(el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 60)}"). Call dom_snapshot again and pick an individual item ref.`,
            };
          }
          if (actName === "click") {
            const pt = hitPoint(el);
            el.focus?.();
            fireMouse(el, "mousedown", pt);
            fireMouse(el, "mouseup", pt);
            pt.target.click?.();
            return {
              ok: true,
              beforeUrl,
              isRow: isRowLike(el),
              x: Math.round(pt.x),
              y: Math.round(pt.y),
              detail: `clicked ${el.tagName.toLowerCase()} "${(el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 60)}"`,
            };
          }
          if (actName === "dblclick") {
            const pt = hitPoint(el);
            el.focus?.();
            const hitEl = document.elementFromPoint(pt.x, pt.y);
            const hitDesc = hitEl
              ? `${hitEl.tagName.toLowerCase()} "${(hitEl.innerText || hitEl.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 50)}"`
              : "none";
            if (!skipSyntheticDblClick) {
              fireMouse(el, "mousedown", pt);
              fireMouse(el, "mouseup", pt);
              fireMouse(el, "click", pt);
              fireMouse(el, "mousedown", pt);
              fireMouse(el, "mouseup", pt);
              fireMouse(el, "click", pt);
              pt.target.dispatchEvent(new MouseEvent("dblclick", {
                bubbles: true, cancelable: true, view: window, detail: 2,
                clientX: pt.x, clientY: pt.y,
              }));
            }
            return {
              ok: true,
              beforeUrl,
              isRow: isRowLike(el),
              x: Math.round(pt.x),
              y: Math.round(pt.y),
              hit: hitDesc,
              detail: `double-clicked ${el.tagName.toLowerCase()} "${(el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 60)}"`,
            };
          }
          return { ok: false, error: `Unknown page_action: ${actName}` };
        },
      });
      if (!res?.result?.ok) throw new Error(res?.result?.error || "page_action failed");
      const out = { tab_id: tab.id, ...res.result };
      const dispatchCdpDblClick = async (x, y) => {
        await chrome.debugger.sendCommand({ tabId: tab.id }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await sleep(20);
        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
        await sleep(25);
        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        await sleep(40);
        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 2 });
        await sleep(25);
        await chrome.debugger.sendCommand({ tabId: tab.id }, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 2 });
      };
      if (cdpReady && typeof out.x === "number") {
        await dispatchCdpDblClick(out.x, out.y);
        out.via = autoAttached ? "cdp_dblclick (auto-attached)" : "cdp_dblclick";
      } else if (act === "dblclick") {
        out.via = "synthetic";
      }
      if (act === "click" || act === "dblclick" || act === "press") {
        const prev = out.beforeUrl || beforeTabUrl;
        const after = await waitForTabSettle(tab.id, prev, act === "dblclick" ? 700 : 450, false);
        const urlChanged = Boolean(after && prev && after.url !== prev);
        const metaLines = [`Action: ${out.detail || act}`];
        if (out.via) metaLines.push(`Via: ${out.via}`);
        if (out.hit) metaLines.push(`Hit: ${out.hit}`);
        metaLines.push(`URL changed: ${urlChanged}`);
        if (act === "click" && out.isRow && !urlChanged) {
          metaLines.push(`NOT NAVIGATED: single-click only selected this row. Call page_action({ action: "dblclick", ref: ${args.ref ?? "..."} }) to open it (or press "Enter").`);
        } else if (act === "dblclick" && !urlChanged) {
          metaLines.push(`NOT NAVIGATED: URL did not change (check Hit above). It may have opened in place/modal, or try eval_js / goto if the element has a data-id/href.`);
        }
        return buildActionResponse(tab.id, metaLines, {
          action: act,
          detail: out.detail,
          via: out.via,
          hit: out.hit,
          url: after?.url || prev,
          title: after?.title || "",
          url_changed: urlChanged,
        });
      }
      if (act === "scroll") {
        await sleep(200);
        const metaLines = [`Action: ${out.detail || "scrolled"}${out.scrollY !== undefined ? ` (scrollY=${out.scrollY}/${out.scrollHeight})` : ""}`];
        return buildActionResponse(tab.id, metaLines, { action: act, detail: out.detail });
      }
      return out;
    }

    case "debugger_attach": {
      const tab = await resolveAllowedTab(args.tab_id);
      return args.attach === false ? detachDebugger(tab.id) : attachDebugger(tab.id);
    }

    case "console_read": {
      const tab = await resolveAllowedTab(args.tab_id);
      if (!(await isAttached(tab.id))) {
        return { tab_id: tab.id, attached: false, note: "Debugger is not attached to this tab. Call debugger_attach first to capture console logs.", entries: [] };
      }
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), MAX_BUFFER);
      const buf = consoleBuffers.get(tab.id) || [];
      const entries = buf.slice(-limit);
      if (args.clear) consoleBuffers.set(tab.id, []);
      return { tab_id: tab.id, attached: true, entries };
    }

    case "network_read": {
      const tab = await resolveAllowedTab(args.tab_id);
      if (!(await isAttached(tab.id))) {
        return { tab_id: tab.id, attached: false, note: "Debugger is not attached to this tab. Call debugger_attach first to capture network requests.", requests: [] };
      }
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), MAX_BUFFER);
      const buf = networkBuffers.get(tab.id) || [];
      const requests = buf.slice(-limit);
      if (args.clear) networkBuffers.set(tab.id, []);
      return { tab_id: tab.id, attached: true, requests };
    }

    case "eval_js": {
      const tab = await resolveAllowedTab(args.tab_id);
      const code = String(args.code || "");
      // Use CDP Runtime.evaluate when attached (or explicitly requested) — full DevTools Console + CSP bypass.
      if (args.use_debugger || await isAttached(tab.id)) {
        const auto = !(await isAttached(tab.id));
        if (auto) await attachDebugger(tab.id);
        return evalViaDebugger(tab.id, code, auto ? "debugger (auto-attached)" : "debugger");
      }
      // Fast path without yellow debug banner; auto-attach debugger if page CSP blocks eval.
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        args: [code],
        func: async (src) => {
          try {
            const fn = new Function(`return (async () => { ${src.includes("return") || src.includes(";") ? src : "return (" + src + ")"} })()`);
            const val = await fn();
            try { return { ok: true, value: JSON.parse(JSON.stringify(val ?? null)) }; }
            catch { return { ok: true, value: String(val) }; }
          } catch (err) {
            return { ok: false, name: err?.name || "Error", error: `${err?.name || "Error"}: ${err?.message || err}` };
          }
        },
      });
      if (!res?.result?.ok) {
        const errMsg = res?.result?.error || "eval failed";
        if (res?.result?.name === "EvalError" || /Content Security Policy|unsafe-eval/i.test(errMsg)) {
          await attachDebugger(tab.id);
          return evalViaDebugger(tab.id, code, "debugger (auto-attached)");
        }
        throw new Error(errMsg);
      }
      return { tab_id: tab.id, via: "scripting", result: res.result.value };
    }

    case "screenshot": {
      const tab = await resolveAllowedTab(args.tab_id);
      if (await isAttached(tab.id)) {
        const res = await chrome.debugger.sendCommand({ tabId: tab.id }, "Page.captureScreenshot", { format: "png" });
        return { tab_id: tab.id, image_data_url: `data:image/png;base64,${res.data}`, text: `Captured tab ${tab.id} via CDP` };
      }
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      return { tab_id: tab.id, image_data_url: dataUrl, text: `Captured visible tab in window ${tab.windowId}` };
    }

    case "tab_new": {
      const url = String(args.url || "");
      if (!isHttpUrl(url)) throw new Error("Only http:// and https:// URLs are allowed.");
      const tab = await chrome.tabs.create({ url, active: args.active !== false });
      const allowed = await getAllowedSet();
      allowed.add(tab.id);
      await saveAllowedSet(allowed);
      return { tab_id: tab.id, url: tab.pendingUrl || tab.url, allowed: true };
    }

    case "tab_focus": {
      const tab = await resolveAllowedTab(args.tab_id);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { tab_id: tab.id, focused: true };
    }

    case "tab_navigate": {
      const tab = await resolveAllowedTab(args.tab_id);
      const url = String(args.url || "");
      if (!isHttpUrl(url)) throw new Error("Only http:// and https:// URLs are allowed.");
      await chrome.tabs.update(tab.id, { url });
      return { tab_id: tab.id, url };
    }

    case "tab_close": {
      const tab = await resolveAllowedTab(args.tab_id);
      await chrome.tabs.remove(tab.id);
      return { tab_id: tab.id, closed: true };
    }

    case "cdp_raw": {
      const tab = await resolveAllowedTab(args.tab_id);
      const method = String(args.method || "");
      if (!method) throw new Error("missing CDP method");
      if (!(await isAttached(tab.id))) await attachDebugger(tab.id);
      const result = await chrome.debugger.sendCommand({ tabId: tab.id }, method, args.params || {});
      return { tab_id: tab.id, method, result: result ?? null };
    }

    default:
      throw new Error(`Unknown extension action: ${action}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || (msg.type !== "rpc" && msg.type !== "popup_rpc")) return false;
  runAction(msg.action, msg.args || {})
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true; // keep channel open for async response
});
