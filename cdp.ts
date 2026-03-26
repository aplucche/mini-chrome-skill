#!/usr/bin/env bun
// cdp - minimal Chrome DevTools Protocol CLI
// Zero deps. Usage: bun cdp.ts <command> [args] [--json] [--port 9222]

import { appendFileSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "fs";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const LOG = process.env.CDP_LOG || "cdp.jsonl";
const TAB_FILE = ".cdp-tab";

let BROWSER_ID = "unknown";
async function getBrowserId(port: number) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    const v = (await r.json()) as any;
    // webSocketDebuggerUrl contains a stable browser instance ID
    BROWSER_ID = (v.webSocketDebuggerUrl || "").split("/").pop() || "unknown";
  } catch {}
}

function log(entry: any) {
  try { appendFileSync(LOG, JSON.stringify({ ts: Date.now() / 1000, browser: BROWSER_ID, ...entry }) + "\n"); } catch {}
}
function saveTab(id: string) { try { writeFileSync(TAB_FILE, id); } catch {} }
function loadTab(): string | null { try { return existsSync(TAB_FILE) ? readFileSync(TAB_FILE, "utf-8").trim() : null; } catch { return null; } }

// ── CDP ────────────────────────────────────────────────

async function getPages(port: number) {
  const r = await fetch(`http://127.0.0.1:${port}/json`);
  return ((await r.json()) as any[]).filter(t => t.type === "page");
}

async function getWS(port: number, tabIdx?: number) {
  const pages = await getPages(port);
  if (!pages.length) throw new Error("No browser tabs found");
  if (tabIdx !== undefined) return pages[Math.min(tabIdx, pages.length - 1)].webSocketDebuggerUrl;
  const saved = loadTab();
  const match = saved && pages.find(p => p.id === saved);
  return (match || pages[0]).webSocketDebuggerUrl;
}

function tabId(wsUrl: string) { return wsUrl.split("/").pop() || ""; }

function cdp(wsUrl: string) {
  let id = 0;
  const pending = new Map<number, { resolve: Function; reject: Function; method: string; t0: number }>();
  return new Promise<{ send: (m: string, p?: any) => Promise<any>; close: () => void }>((ok, fail) => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => {
      ok({
        async send(method: string, params: any = {}) {
          const mid = ++id, t0 = Date.now();
          const p = new Promise((res, rej) => {
            pending.set(mid, { resolve: res, reject: rej, method, t0 });
            setTimeout(() => { if (pending.delete(mid)) rej(new Error(`CDP timeout: ${method}`)); }, 15000);
          });
          ws.send(JSON.stringify({ id: mid, method, params }));
          return p;
        },
        close() { ws.close(); },
      });
    });
    ws.addEventListener("message", async (ev: MessageEvent) => {
      const raw = typeof ev.data === "string" ? ev.data
        : ev.data instanceof Blob ? await ev.data.text()
        : ev.data instanceof ArrayBuffer ? new TextDecoder().decode(ev.data)
        : String(ev.data);
      let msg: any; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)!; pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      }
    });
    ws.addEventListener("error", () => fail(new Error("WebSocket failed")));
  });
}

// ── Chrome Launcher ────────────────────────────────────

async function launch(port: number, headless: boolean) {
  const bins = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium",
  ];
  let bin: string | null = null;
  for (const b of bins) if (await Bun.file(b).exists()) { bin = b; break; }
  if (!bin) throw new Error("Chrome/Chromium not found");
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=/tmp/cdp-cli-profile`, "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-dev-shm-usage"];
  if (headless) args.push("--headless=new");
  const proc = Bun.spawn([bin, ...args], { stdout: "ignore", stderr: "ignore" });
  // Wait for debug port AND at least one page tab
  for (let i = 0; i < 80; i++) {
    try {
      const pages = await getPages(port);
      if (pages.length > 0) return proc;
    } catch {}
    await sleep(100);
  }
  throw new Error(`Chrome didn't start on port ${port}`);
}

// ── Helpers ────────────────────────────────────────────

async function evalJS(c: any, expr: string) {
  const r = await c.send("Runtime.evaluate", { expression: expr, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "JS error");
  return r.result.value;
}

async function nav(c: any, url: string) {
  await c.send("Page.enable");
  await c.send("Page.navigate", { url: url.startsWith("http") ? url : `https://${url}` });
  for (let i = 0; i < 100; i++) {
    try { if (await evalJS(c, "document.readyState") === "complete") return; } catch {}
    await sleep(100);
  }
}

async function waitNav(c: any) {
  await sleep(300);
  for (let i = 0; i < 50; i++) {
    try { if (await evalJS(c, "document.readyState") === "complete") return; } catch {}
    await sleep(100);
  }
}

async function info(c: any) {
  return { title: await evalJS(c, "document.title"), url: await evalJS(c, "location.href") };
}

function formatAXNodes(nodes: any[]): string {
  // Build a compact text representation of the accessibility tree
  const idMap = new Map<string, any>();
  for (const n of nodes) idMap.set(n.nodeId, n);
  const lines: string[] = [];
  function roleName(n: any) { return n.role?.value || "?"; }
  function nodeName(n: any) { return n.name?.value || ""; }
  function nodeValue(n: any) { return n.value?.value || ""; }
  function visit(n: any, depth: number) {
    const role = roleName(n);
    // Skip ignored nodes but process children
    if (n.ignored) { for (const cid of (n.childIds || [])) { const c = idMap.get(cid); if (c) visit(c, depth); } return; }
    // Skip generic containers with no name (noise reduction)
    const name = nodeName(n);
    const value = nodeValue(n);
    const props: string[] = [];
    if (name) props.push(`"${name}"`);
    if (value) props.push(`val="${value}"`);
    // Include useful properties
    for (const p of (n.properties || [])) {
      if (['focusable', 'focused', 'required', 'checked', 'disabled', 'expanded', 'selected', 'level', 'url'].includes(p.name)) {
        const v = p.value?.value ?? p.value;
        if (v === true) props.push(p.name);
        else if (v !== false && v !== undefined) props.push(`${p.name}=${v}`);
      }
    }
    const indent = "  ".repeat(depth);
    const propsStr = props.length ? ` ${props.join(" ")}` : "";
    // Only emit nodes that have some semantic content
    if (role !== "none" && role !== "generic" || name || value) {
      lines.push(`${indent}[${role}]${propsStr}`);
    }
    for (const cid of (n.childIds || [])) { const c = idMap.get(cid); if (c) visit(c, depth + 1); }
  }
  for (const n of nodes) {
    if (!nodes.some(other => (other.childIds || []).includes(n.nodeId))) {
      visit(n, 0); // start from root nodes
    }
  }
  return lines.join("\n");
}

// ── Commands ───────────────────────────────────────────

type Ctx = { c: any; args: string[]; flags: Record<string, string | boolean>; wsUrl: string };
const cmds: Record<string, { help: string; run: (x: Ctx) => Promise<any> }> = {
  goto: {
    help: "goto <url>              Navigate to URL",
    async run({ c, args, wsUrl }) {
      if (!args[0]) throw new Error("Usage: cdp goto <url>");
      saveTab(tabId(wsUrl));
      await nav(c, args[0]);
      return info(c);
    },
  },
  click: {
    help: "click <text>            Click element by visible text/label",
    async run({ c, args }) {
      const text = args.join(" ");
      if (!text) throw new Error("Usage: cdp click <text>");
      const r = await evalJS(c, `(() => {
        const t = ${JSON.stringify(text)}.toLowerCase();
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        function names(el) {
          const n = [];
          const tc = (el.textContent||'').trim(); if (tc) n.push(tc);
          for (const a of ['aria-label','title','placeholder','alt']) {
            const v = el.getAttribute(a); if (v) n.push(v.trim());
          }
          if (el.value && typeof el.value === 'string') n.push(el.value.trim());
          return n;
        }
        let best = null, bestLen = Infinity, bestSource = '';
        while (walk.nextNode()) {
          const el = walk.currentNode;
          if (el.offsetParent === null && el.tagName !== 'BODY') continue;
          for (const s of names(el)) {
            if (s.toLowerCase().includes(t) && s.length < bestLen) {
              best = el; bestLen = s.length; bestSource = s.slice(0, 80);
            }
          }
        }
        if (!best) return null;
        best.click();
        return { tag: best.tagName, text: bestSource };
      })()`);
      if (!r) throw new Error(`No element matching: "${text}"`);
      await waitNav(c);
      return { ...r, ...(await info(c)) };
    },
  },
  nav: {
    help: "nav <link#>             Follow link by index from 'links'",
    async run({ c, args }) {
      const idx = parseInt(args[0]);
      if (isNaN(idx)) throw new Error("Usage: cdp nav <number>");
      const r = await evalJS(c, `(() => {
        const a = [...document.querySelectorAll('a[href]')].filter(a=>a.textContent.trim())[${idx}];
        if (!a) return null; a.click();
        return { text: a.textContent.trim().slice(0,80), href: a.href };
      })()`);
      if (!r) throw new Error(`Link [${idx}] not found`);
      await waitNav(c);
      return { ...r, ...(await info(c)) };
    },
  },
  back: {
    help: "back                    Go back in history",
    async run({ c }) {
      await c.send("Page.enable");
      const h = await c.send("Page.getNavigationHistory");
      if (h.currentIndex <= 0) throw new Error("No history to go back to");
      await c.send("Page.navigateToHistoryEntry", { entryId: h.entries[h.currentIndex - 1].id });
      await waitNav(c);
      return info(c);
    },
  },
  forward: {
    help: "forward                 Go forward in history",
    async run({ c }) {
      await c.send("Page.enable");
      const h = await c.send("Page.getNavigationHistory");
      if (h.currentIndex >= h.entries.length - 1) throw new Error("No forward history");
      await c.send("Page.navigateToHistoryEntry", { entryId: h.entries[h.currentIndex + 1].id });
      await waitNav(c);
      return info(c);
    },
  },
  text:  { help: "text                    Dump visible page text",
    async run({ c }) { return { text: await evalJS(c, "document.body.innerText") }; } },
  html:  { help: "html [selector]         Get HTML (optionally of a selector)",
    async run({ c, args }) {
      const s = args[0], expr = s ? `document.querySelector(${JSON.stringify(s)})?.outerHTML||null` : `document.documentElement.outerHTML`;
      const h = await evalJS(c, expr); if (h === null) throw new Error(`Not found: ${s}`); return { html: h };
    } },
  links: { help: "links                   List all links on the page",
    async run({ c }) {
      return { links: await evalJS(c, `[...document.querySelectorAll('a[href]')].filter(a=>a.textContent.trim()).map((a,i)=>({i,text:a.textContent.trim().slice(0,60),href:a.href}))`) };
    } },
  snap:  { help: "snap [file.png]         Take a screenshot",
    async run({ c, args }) {
      const f = args[0] || `snap-${Date.now()}.png`, { data } = await c.send("Page.captureScreenshot", { format: "png" });
      const buf = Buffer.from(data, "base64"); await Bun.write(f, buf); return { file: f, bytes: buf.length };
    } },
  eval:  { help: "eval <expression>       Evaluate JavaScript",
    async run({ c, args }) { const e = args.join(" "); if (!e) throw new Error("Usage: cdp eval <expr>"); return { value: await evalJS(c, e) }; } },
  tabs:  { help: "tabs                    List open tabs",
    async run({ flags }) {
      const pages = await getPages(Number(flags.port) || 9222), active = loadTab();
      return { tabs: pages.map((t, i) => ({ i, active: t.id === active, title: t.title, url: t.url })) };
    } },
  tab:   { help: "tab <index>             Switch to tab by index",
    async run({ args, flags }) {
      const idx = parseInt(args[0]); if (isNaN(idx)) throw new Error("Usage: cdp tab <index>");
      const port = Number(flags.port) || 9222, pages = await getPages(port);
      if (idx >= pages.length) throw new Error(`Tab ${idx} not found`);
      saveTab(pages[idx].id); await fetch(`http://127.0.0.1:${port}/json/activate/${pages[idx].id}`);
      return { switched: idx, title: pages[idx].title, url: pages[idx].url };
    } },
  close: { help: "close [index]           Close tab (current or by index)",
    async run({ args, flags }) {
      const port = Number(flags.port) || 9222, pages = await getPages(port);
      let t: any;
      if (args[0] !== undefined) { const i = parseInt(args[0]); t = pages[i]; if (!t) throw new Error(`Tab ${args[0]} not found`); }
      else { const id = loadTab(); t = (id && pages.find(p => p.id === id)) || pages[0]; }
      await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
      const rest = await getPages(port);
      if (rest.length) saveTab(rest[0].id); else try { unlinkSync(TAB_FILE); } catch {}
      return { closed: t.title, remaining: rest.length };
    } },
  wait:  { help: "wait <text|selector>    Wait for text or element",
    async run({ c, args }) {
      const target = args.join(" "); if (!target) throw new Error("Usage: cdp wait <text>");
      const t0 = Date.now();
      while (Date.now() - t0 < 10000) {
        if (await evalJS(c, `document.querySelector(${JSON.stringify(target)})?true:document.body.innerText.includes(${JSON.stringify(target)})`))
          return { found: target, elapsed: Date.now() - t0 };
        await sleep(200);
      }
      throw new Error(`Timeout: "${target}"`);
    } },
  type:  { help: "type <sel|#n> <text>    Type into input (CSS selector or form field #n)",
    async run({ c, args }) {
      const sel = args[0], text = args.slice(1).join(" ");
      if (!sel || !text) throw new Error("Usage: cdp type <selector|#n> <text>");
      // Support form field index: #0, #1, etc.
      const fieldIdx = sel.match(/^#(\d+)$/);
      const expr = fieldIdx
        ? `(()=>{const fields=[...document.querySelectorAll('input,textarea,select,[contenteditable=true]')].filter(e=>e.offsetParent!==null||e.tagName==='INPUT'&&e.type==='hidden');const e=fields[${fieldIdx[1]}];if(!e)throw new Error('Field #${fieldIdx[1]} not found');e.focus();e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return e.name||e.id||e.type})()`
        : `(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('Not found');e.focus();e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))})()`;
      const fieldName = await evalJS(c, expr);
      return { selector: sel, typed: text, ...(fieldName ? { field: fieldName } : {}) };
    } },
  form:  { help: "form [selector]         List form fields with labels, types, values",
    async run({ c, args }) {
      const formSel = args[0] || null;
      return await evalJS(c, `(() => {
        function labelFor(el) {
          // Explicit <label for="id">
          if (el.id) { const l = document.querySelector('label[for="'+CSS.escape(el.id)+'"]'); if (l) return l.textContent.trim(); }
          // Wrapping <label>
          const label = el.closest('label'); if (label) return label.textContent.trim();
          // aria-label / placeholder / title
          return el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '';
        }
        const scope = ${formSel ? `document.querySelector(${JSON.stringify(formSel)})` : 'document'};
        if (!scope) return null;
        const forms = ${formSel ? '[scope]' : `[...document.querySelectorAll('form')]`};
        if (!forms.length) {
          // No form tags — collect loose inputs
          const fields = [...scope.querySelectorAll('input,textarea,select,[contenteditable=true]')]
            .filter(e => e.offsetParent !== null || (e.tagName === 'INPUT' && e.type === 'hidden'));
          return { forms: [{ selector: null, action: null, method: null, fields: fields.map((e, i) => ({
            i, tag: e.tagName.toLowerCase(), type: e.type || null, name: e.name || null,
            label: labelFor(e), value: e.value || '', required: e.required || false,
            checked: e.type === 'checkbox' || e.type === 'radio' ? e.checked : undefined,
            options: e.tagName === 'SELECT' ? [...e.options].map(o => ({ text: o.textContent.trim(), value: o.value, selected: o.selected })) : undefined,
          }))}]};
        }
        return { forms: forms.map(f => {
          const fields = [...f.querySelectorAll('input,textarea,select,[contenteditable=true]')]
            .filter(e => e.offsetParent !== null || (e.tagName === 'INPUT' && e.type === 'hidden'));
          return {
            selector: f.id ? '#'+f.id : (f.name ? 'form[name="'+f.name+'"]' : 'form'),
            action: f.action || null, method: (f.method||'GET').toUpperCase(),
            fields: fields.map((e, i) => ({
              i, tag: e.tagName.toLowerCase(), type: e.type || null, name: e.name || null,
              label: labelFor(e), value: e.value || '', required: e.required || false,
              checked: e.type === 'checkbox' || e.type === 'radio' ? e.checked : undefined,
              options: e.tagName === 'SELECT' ? [...e.options].map(o => ({ text: o.textContent.trim(), value: o.value, selected: o.selected })) : undefined,
            })),
          };
        })};
      })()`);
    } },
  tree:  { help: "tree <text> [depth]     Find element by text, show DOM ancestry & selector",
    async run({ c, args }) {
      const text = args[0]; if (!text) throw new Error("Usage: cdp tree <text> [depth]");
      const depth = parseInt(args[1]) || 3;
      return await evalJS(c, `(() => {
        const t = ${JSON.stringify(text)}, maxDepth = ${depth};
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
        let best = null, bestLen = Infinity;
        while (walk.nextNode()) {
          const el = walk.currentNode;
          if (el.offsetParent === null && el.tagName !== 'BODY') continue;
          const s = (el.textContent||'').trim();
          if (s.toLowerCase().includes(t.toLowerCase()) && s.length < bestLen) { best = el; bestLen = s.length; }
        }
        if (!best) return null;
        // Build selector path
        function selectorFor(el) {
          if (el.id) return '#' + CSS.escape(el.id);
          let s = el.tagName.toLowerCase();
          if (el.className && typeof el.className === 'string') {
            const cls = [...new Set(el.className.trim().split(/\\s+/))].filter(Boolean);
            if (cls.length) s += '.' + cls.map(c => CSS.escape(c)).join('.');
          }
          // nth-of-type for disambiguation
          const parent = el.parentElement;
          if (parent) {
            const siblings = [...parent.children].filter(c => c.tagName === el.tagName);
            if (siblings.length > 1) s += ':nth-of-type(' + (siblings.indexOf(el) + 1) + ')';
          }
          return s;
        }
        // Walk up ancestors
        const ancestors = [];
        let cur = best;
        for (let i = 0; i < maxDepth && cur && cur !== document.documentElement; i++) {
          ancestors.unshift({
            tag: cur.tagName.toLowerCase(),
            id: cur.id || undefined,
            classes: (typeof cur.className === 'string' && cur.className.trim()) ? cur.className.trim().split(/\\s+/) : undefined,
            role: cur.getAttribute('role') || undefined,
            ariaLabel: cur.getAttribute('aria-label') || undefined,
            selector: selectorFor(cur),
          });
          cur = cur.parentElement;
        }
        // Full path from root for a unique selector
        const pathParts = [];
        let p = best;
        while (p && p !== document.body) { pathParts.unshift(selectorFor(p)); p = p.parentElement; }
        pathParts.unshift('body');
        // Suggested unique short selector — try classes first, fall back to full path
        let unique = null;
        if (best.id) { unique = '#' + CSS.escape(best.id); }
        else {
          // try the direct selector
          const direct = selectorFor(best);
          if (document.querySelectorAll(direct).length === 1) unique = direct;
          else {
            // try parent > child
            const parent = best.parentElement;
            if (parent) {
              const combo = selectorFor(parent) + ' > ' + selectorFor(best);
              if (document.querySelectorAll(combo).length === 1) unique = combo;
            }
          }
          if (!unique) unique = pathParts.join(' > ');
        }
        return {
          match: best.outerHTML.length > 500 ? best.outerHTML.slice(0, 500) + '...' : best.outerHTML,
          ancestors,
          path: pathParts.join(' > '),
          selector: unique,
        };
      })()`);
    } },
  a11y:  { help: "a11y [selector]         Dump accessibility tree (or subtree)",
    async run({ c, args }) {
      await c.send("DOM.enable");
      await c.send("Accessibility.enable");
      if (args[0]) {
        // Subtree of a specific element
        const doc = await c.send("DOM.getDocument", { depth: 0 });
        const node = await c.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector: args[0] });
        if (!node.nodeId) throw new Error(`Not found: ${args[0]}`);
        const { nodes } = await c.send("Accessibility.getPartialAXTree", { nodeId: node.nodeId, fetchRelatives: true });
        return { tree: formatAXNodes(nodes), selector: args[0] };
      }
      const { nodes } = await c.send("Accessibility.getFullAXTree", { depth: 8 });
      return { tree: formatAXNodes(nodes) };
    } },
  help:  { help: "help                    Show this help",
    async run() { return { commands: Object.values(cmds).map(c => `  ${c.help}`) }; } },
};

// ── Output ─────────────────────────────────────────────

function fmt(r: any, json: boolean): string {
  if (json) return JSON.stringify(r, null, 2);
  if (r === null) return "No match found";
  if (r.text !== undefined) return r.text;
  if (r.html) return r.html;
  if (r.links) return r.links.map((l: any) => `[${l.i}] ${l.text} → ${l.href}`).join("\n");
  if (r.tabs) return r.tabs.map((t: any) => `[${t.i}]${t.active ? "*" : " "} ${t.title} — ${t.url}`).join("\n");
  if (r.commands) return `cdp — Chrome DevTools Protocol CLI\n\nCommands:\n${r.commands.join("\n")}`;
  if (r.file) return `Saved: ${r.file} (${r.bytes} bytes)`;
  if (r.value !== undefined) return String(r.value);
  if (r.found) return `Found "${r.found}" in ${r.elapsed}ms`;
  if (r.switched !== undefined) return `Tab ${r.switched}: ${r.title}`;
  if (r.closed) return `Closed: ${r.closed} (${r.remaining} left)`;
  // form command
  if (r.forms) {
    const lines: string[] = [];
    for (const f of r.forms) {
      const header = f.selector ? `Form ${f.selector}` : `Form (no <form> tag)`;
      const meta = [f.method, f.action].filter(Boolean).join(" ");
      lines.push(meta ? `${header} (${meta})` : header);
      for (const field of f.fields) {
        const parts = [`  [${field.i}]`, field.name || "—", `type=${field.type || "text"}`];
        if (field.label) parts.push(`label="${field.label}"`);
        if (field.value) parts.push(`value="${field.value}"`);
        if (field.required) parts.push("required");
        if (field.checked !== undefined) parts.push(field.checked ? "checked" : "unchecked");
        if (field.options) parts.push(`options=[${field.options.map((o: any) => (o.selected ? "*" : "") + o.text).join(",")}]`);
        lines.push(parts.join("  "));
      }
    }
    return lines.join("\n");
  }
  // tree command
  if (r.match && r.ancestors && r.path) {
    const lines = ["Match: " + r.match, "", "Ancestors:"];
    for (const a of r.ancestors) {
      const parts = [a.tag];
      if (a.id) parts.push(`#${a.id}`);
      if (a.classes) parts.push(`.${a.classes.join(".")}`);
      if (a.role) parts.push(`role="${a.role}"`);
      if (a.ariaLabel) parts.push(`aria-label="${a.ariaLabel}"`);
      lines.push(`  ${parts.join(" ")}`);
    }
    lines.push("", "Path: " + r.path, "Selector: " + r.selector);
    return lines.join("\n");
  }
  // a11y command
  if (r.tree !== undefined) return r.selector ? `a11y subtree [${r.selector}]:\n${r.tree}` : r.tree;
  if (r.title && r.url) return `${r.title} — ${r.url}`;
  if (r.typed) return `Typed "${r.typed}" into ${r.selector}`;
  return JSON.stringify(r, null, 2);
}

// ── Main ───────────────────────────────────────────────

const argv = process.argv.slice(2);
const flags: Record<string, string | boolean> = {};
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--json") flags.json = true;
  else if (argv[i] === "--launch") flags.launch = true;
  else if (argv[i] === "--headless") flags.headless = true;
  else if (argv[i] === "--port" && argv[i + 1]) flags.port = argv[++i];
  else if (argv[i] === "--tab" && argv[i + 1]) flags.tab = argv[++i];
  else if (!argv[i].startsWith("--")) pos.push(argv[i]);
}

const command = pos[0], args = pos.slice(1), port = Number(flags.port) || 9222, json = !!flags.json;

if (!command || command === "help") { console.log(fmt(await cmds.help.run({} as Ctx), json)); process.exit(0); }
const cmd = cmds[command];
if (!cmd) { console.error(`Unknown: ${command}. Run 'cdp help'`); process.exit(1); }

let proc: any = null;
if (flags.launch) proc = await launch(port, !!flags.headless);
await getBrowserId(port);

try {
  const wsUrl = await getWS(port, flags.tab !== undefined ? Number(flags.tab) : undefined);
  const tab = tabId(wsUrl);
  const c = await cdp(wsUrl);
  const t0 = Date.now();
  const result = await cmd.run({ c, args, flags, wsUrl });
  log({ cmd: command, args, tab, elapsed: Date.now() - t0, result });
  console.log(fmt(result, json));
  c.close(); process.exit(0);
} catch (e: any) {
  log({ cmd: command, args, error: e.message });
  console.error(json ? JSON.stringify({ error: e.message }) : `Error: ${e.message}`);
  process.exit(1);
} finally { if (proc) proc.kill(); }
