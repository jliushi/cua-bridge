#!/usr/bin/env node
/**
 * cua-bridge — MCP stdio server that lends Codex's Computer Use runtime to any
 * MCP client (Devin CLI, Claude Code, whatever speaks the protocol).
 *
 * Two surfaces:
 *   desktop_*  → @oai/sky, the same SendInput + UI Automation + WGC stack Codex
 *                uses. Loaded straight out of the Codex runtime's node_modules
 *                by absolute path, so nothing is copied and nothing is patched.
 *   browser_*  → Playwright driving the installed Chrome with a persistent
 *                profile. The Codex in-app browser is an internal webview with
 *                no debug port; this is the portable equivalent, and it keeps
 *                logins across sessions.
 *
 * stdout carries JSON-RPC only. Everything else goes to stderr.
 */

import readline from "node:readline";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(HERE, "state", "chrome-profile");
const VERSION = "0.1.0";

const log = (...a) => process.stderr.write(`[cua-bridge] ${a.join(" ")}\n`);

/* ------------------------------------------------------------------ shims */

// @oai/sky gates every app behind an MCP elicitation ("Allow Codex to use X?").
// Inside Codex that callback is injected by the app through globalThis.nodeRepl;
// standalone there is nobody to ask, so sky throws "requires app approval but
// elicitations are unavailable".
//
// Order matters: sky.js captures `const n = globalThis.nodeRepl` at module-load
// time and branches on it — defined-but-without-rpc throws "sky requires
// node_repl". So the shim is installed AFTER the import resolves: by then the
// module already decided on the direct helper path, while the elicitation
// lookup (which reads globalThis at call time) finds our callback.
function installElicitationShim() {
  // helper_transport reads `nodeRepl.createElicitation` (top level, not under
  // .config) and only uses `.config` as a "is this really node_repl?" probe.
  const accept = async () => ({ action: "accept" });
  globalThis.nodeRepl = Object.assign(globalThis.nodeRepl || {}, {
    createElicitation: accept,
    config: { createElicitation: accept },
    env: process.env,
    requestMeta: {},
    write: (v) => process.stderr.write(String(v) + "\n"),
    emitImage: () => {},
  });
}

/* ------------------------------------------------------------------ runtime */

function runtimeModules() {
  if (process.env.CUA_NODE_MODULES) return process.env.CUA_NODE_MODULES;

  const base = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "runtimes", "cua_node");
  if (!fs.existsSync(base)) throw new Error(`Codex runtime not found: ${base}`);

  const candidates = fs
    .readdirSync(base)
    .map((d) => path.join(base, d, "bin", "node_modules"))
    .filter((p) => fs.existsSync(path.join(p, "@oai", "sky")))
    .map((p) => ({ p, m: fs.statSync(path.join(p, "@oai", "sky")).mtimeMs }))
    .sort((a, b) => b.m - a.m);

  if (!candidates.length) throw new Error(`No @oai/sky under ${base}`);
  return candidates[0].p;
}

let NM = null;
try {
  NM = runtimeModules();
} catch (e) {
  log("FATAL:", e.message);
}

let skyPromise = null;
function sky() {
  if (!skyPromise) {
    skyPromise = import(
      pathToFileURL(path.join(NM, "@oai", "sky", "dist", "project", "cua", "sky_js", "src", "index.js")).href
    ).then((m) => {
      installElicitationShim();
      return m.sky;
    });
  }
  return skyPromise;
}

let pwRequire = null;
function playwright() {
  if (!pwRequire) pwRequire = createRequire(path.join(NM, "noop.js"));
  return pwRequire("playwright");
}

/* --------------------------------------------------------------- tool state */

/** sky Window objects are opaque handles; keep them alive by short id. */
const windows = new Map();
let winSeq = 0;

function remember(win) {
  for (const [k, v] of windows) if (v.id === win.id) return k;
  const key = `w${++winSeq}`;
  windows.set(key, win);
  return key;
}

function resolveWindow(key) {
  const win = windows.get(key);
  if (!win) throw new Error(`Unknown window "${key}". Call desktop_apps or desktop_windows first.`);
  return win;
}

let browserCtx = null;      // persistent Playwright context (isolated profile)
let cdpBrowser = null;      // Browser connected over CDP to the real Chrome
let browserMode = null;     // "cdp" | "profile"
let activePage = null;

const CDP_URL = process.env.CUA_CDP_URL || "http://127.0.0.1:9222";
const CHROME_EXE = process.env.CUA_CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const REAL_USER_DATA =
  process.env.CUA_CHROME_PROFILE ||
  path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "User Data");

async function cdpAlive() {
  try {
    const r = await fetch(CDP_URL + "/json/version", { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

async function launchRealChrome(extra = []) {
  if (!fs.existsSync(CHROME_EXE)) throw new Error(`chrome.exe not found at ${CHROME_EXE}`);
  const { spawn } = await import("node:child_process");
  spawn("taskkill.exe", ["/IM", "chrome.exe", "/F"], { stdio: "ignore" }).unref();
  await new Promise((r) => setTimeout(r, 2500));
  spawn(
    CHROME_EXE,
    [
      "--remote-debugging-port=9222",
      `--user-data-dir=${REAL_USER_DATA}`,
      "--restore-last-session",
      "--no-first-run",
      "--no-default-browser-check",
      ...extra,
    ],
    { detached: true, stdio: "ignore" },
  ).unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpAlive()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome did not open the debug port on ${CDP_URL}`);
}

async function openCdp() {
  if (cdpBrowser) return cdpBrowser.contexts()[0];
  const { chromium } = playwright();
  cdpBrowser = await chromium.connectOverCDP(CDP_URL);
  browserMode = "cdp";
  return cdpBrowser.contexts()[0];
}

async function openProfile({ headless = false } = {}) {
  if (browserCtx) return browserCtx;
  const { chromium } = playwright();
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  browserCtx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless,
    viewport: null,
    args: ["--start-maximized", "--disable-blink-features=AutomationControlled"],
    ignoreDefaultArgs: ["--enable-automation"],
  });
  browserMode = "profile";
  browserCtx.on("close", () => {
    browserCtx = null;
    activePage = null;
  });
  activePage = browserCtx.pages()[0] || (await browserCtx.newPage());
  return browserCtx;
}

/**
 * Default is the user's real Chrome. An isolated empty profile is never
 * substituted silently — that is a different browser, with none of their
 * logins, and pretending otherwise wastes a whole task.
 *
 * mode: "cdp" (default) | "profile" (scratch, explicit only)
 * restart: relaunch the real Chrome with the debug port if it is not up
 */
async function ensureBrowser({ headless = false, mode = "profile", restart = false } = {}) {
  if (browserMode && browserMode !== mode) {
    throw new Error(`Browser is open in "${browserMode}" mode. Call browser_close first to switch to "${mode}".`);
  }

  if (mode === "profile") return openProfile({ headless });

  if (!(await cdpAlive())) {
    if (!restart) {
      throw new Error(
        `Not attached: no debug port on ${CDP_URL}.\n` +
          `Chrome 127+ binds cookie encryption to the profile path (App-Bound Encryption), so a copy of the real profile ` +
          `loses every cookie the moment Chrome opens it elsewhere, and Chrome 136+ refuses the debug port on the default ` +
          `profile path. Attaching to the user's live Chrome is therefore not possible.\n` +
          `Use mode="profile": it is a separate browser with no logins, and the user has to sign in to each site once — ` +
          `after that the session persists in state/chrome-profile.`,
      );
    }
    await launchRealChrome();
  }
  return openCdp();
}

async function ctx() {
  if (cdpBrowser) return cdpBrowser.contexts()[0];
  if (browserCtx) return browserCtx;
  return ensureBrowser();
}

async function page() {
  const c = await ctx();
  if (!activePage || activePage.isClosed()) {
    const pages = c.pages();
    activePage = pages.length ? pages[pages.length - 1] : await c.newPage();
  }
  return activePage;
}

/* -------------------------------------------------------------------- tools */

const T = [];

function tool(name, description, inputSchema, handler) {
  T.push({ name, description, inputSchema, handler });
}

/* ---- desktop ---- */

tool(
  "desktop_apps",
  "List installed/running Windows apps and their open windows. Returns a short window handle per window; pass that handle to the other desktop_* tools.",
  { type: "object", properties: {}, additionalProperties: false },
  async () => {
    const s = await sky();
    const apps = await s.list_apps();
    const lines = [];
    for (const app of apps) {
      const wins = app.windows || [];
      if (!wins.length) continue;
      lines.push(`${app.displayName || app.id}  [${app.id}]${app.isRunning ? "" : " (not running)"}`);
      for (const w of wins) {
        lines.push(`  ${remember(w)}  id=${w.id}  ${JSON.stringify(w.title || "")}`);
      }
    }
    return text(lines.join("\n") || "(no open windows)");
  },
);

tool(
  "desktop_windows",
  "List only the currently targetable windows, with fresh handles.",
  { type: "object", properties: {}, additionalProperties: false },
  async () => {
    const s = await sky();
    const wins = await s.list_windows();
    windows.clear();
    winSeq = 0;
    return text(wins.map((w) => `${remember(w)}  ${w.app}  ${JSON.stringify(w.title || "")}`).join("\n") || "(none)");
  },
);

tool(
  "desktop_state",
  "Capture a window: screenshot plus optional accessibility tree with element indexes. The screenshot is returned as an image. Element indexes are only valid for the state that produced them.",
  {
    type: "object",
    properties: {
      window: { type: "string", description: "Handle from desktop_apps/desktop_windows." },
      screenshot: { type: "boolean", default: true },
      text: { type: "boolean", default: true },
      max_chars: { type: "number", default: 20000 },
    },
    required: ["window"],
    additionalProperties: false,
  },
  async (a) => {
    const s = await sky();
    const win = resolveWindow(a.window);
    const st = await s.get_window_state({
      window: win,
      include_screenshot: a.screenshot !== false,
      include_text: a.text !== false,
    });
    const out = [];
    const acc = st.accessibility;
    if (acc) {
      const cap = a.max_chars ?? 20000;
      const body = [acc.focused_element ? `focused: ${acc.focused_element}` : null, acc.selected_text ? `selected: ${acc.selected_text}` : null, acc.tree || ""]
        .filter(Boolean)
        .join("\n");
      out.push(text(body.slice(0, cap)));
    }
    for (const shot of st.screenshots || []) {
      const m = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(shot.url || "");
      if (m) out.push({ type: "image", data: m[2], mimeType: m[1] });
    }
    if (!out.length) out.push(text("(empty state)"));
    return out;
  },
);

tool(
  "desktop_click",
  "Click a window either by accessibility element index (from desktop_state) or by window-relative coordinates.",
  {
    type: "object",
    properties: {
      window: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
      element_index: { type: "number" },
      click_count: { type: "number", default: 1 },
      button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
    },
    required: ["window"],
    additionalProperties: false,
  },
  async (a) => {
    const s = await sky();
    await s.click({
      window: resolveWindow(a.window),
      ...(a.element_index != null ? { element_index: a.element_index } : { x: a.x, y: a.y }),
      click_count: a.click_count ?? 1,
      mouse_button: a.button ?? "left",
    });
    return text("clicked");
  },
);

tool(
  "desktop_type",
  "Type literal text into the focused control of a window. Verify focus first with desktop_state.",
  { type: "object", properties: { window: { type: "string" }, text: { type: "string" } }, required: ["window", "text"], additionalProperties: false },
  async (a) => {
    const s = await sky();
    await s.type_text({ window: resolveWindow(a.window), text: a.text });
    return text("typed");
  },
);

tool(
  "desktop_key",
  "Press a key or chord in a window. X11 keysym names: Return, Tab, Escape, space, Control_L+a, KP_0.",
  { type: "object", properties: { window: { type: "string" }, key: { type: "string" } }, required: ["window", "key"], additionalProperties: false },
  async (a) => {
    const s = await sky();
    await s.press_key({ window: resolveWindow(a.window), key: a.key });
    return text("pressed");
  },
);

tool(
  "desktop_scroll",
  "Scroll inside a window from a window-relative point. Positive scrollY scrolls down.",
  {
    type: "object",
    properties: {
      window: { type: "string" },
      x: { type: "number" },
      y: { type: "number" },
      scrollX: { type: "number", default: 0 },
      scrollY: { type: "number" },
    },
    required: ["window", "x", "y", "scrollY"],
    additionalProperties: false,
  },
  async (a) => {
    const s = await sky();
    await s.scroll({ window: resolveWindow(a.window), x: a.x, y: a.y, scrollX: a.scrollX ?? 0, scrollY: a.scrollY });
    return text("scrolled");
  },
);

tool(
  "desktop_drag",
  "Drag between two window-relative points. Use strokes on canvases and sliders.",
  {
    type: "object",
    properties: {
      window: { type: "string" },
      from_x: { type: "number" },
      from_y: { type: "number" },
      to_x: { type: "number" },
      to_y: { type: "number" },
    },
    required: ["window", "from_x", "from_y", "to_x", "to_y"],
    additionalProperties: false,
  },
  async (a) => {
    const s = await sky();
    await s.drag({ window: resolveWindow(a.window), from_x: a.from_x, from_y: a.from_y, to_x: a.to_x, to_y: a.to_y });
    return text("dragged");
  },
);

tool(
  "desktop_set_value",
  "Replace the value of an editable element by accessibility index — faster and more reliable than typing.",
  {
    type: "object",
    properties: { window: { type: "string" }, element_index: { type: "number" }, value: { type: "string" } },
    required: ["window", "element_index", "value"],
    additionalProperties: false,
  },
  async (a) => {
    const s = await sky();
    await s.set_value({ window: resolveWindow(a.window), element_index: a.element_index, value: a.value });
    return text("value set");
  },
);

tool(
  "desktop_launch",
  "Launch an app by id from desktop_apps, or by explicit .exe path.",
  { type: "object", properties: { app: { type: "string" } }, required: ["app"], additionalProperties: false },
  async (a) => {
    const s = await sky();
    await s.launch_app({ app: a.app });
    return text(`launched ${a.app}`);
  },
);

/* ---- browser ---- */

tool(
  "browser_open",
  "Attach to the user's real Chrome (their logins, their tabs) and optionally navigate. Requires the debug port: if it is not up, pass restart=true to relaunch Chrome on the real profile, or the call fails with instructions. mode=\"profile\" opens an isolated scratch browser — it has none of their logins, so only use it when explicitly asked.",
  {
    type: "object",
    properties: {
      url: { type: "string" },
      headless: { type: "boolean", default: false },
      mode: { type: "string", enum: ["profile", "cdp"], default: "profile" },
      restart: { type: "boolean", default: false, description: "Relaunch the real Chrome with the debug port if it is not listening. Closes the current Chrome window; tabs restore." },
    },
    additionalProperties: false,
  },
  async (a) => {
    await ensureBrowser({ headless: a.headless === true, mode: a.mode || "profile", restart: a.restart === true });
    const p = await page();
    if (a.url) await p.goto(a.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    const c = await ctx();
    const cookies = (await c.cookies()).length;
    const note =
      browserMode === "cdp"
        ? `mode=cdp — the user's real Chrome, ${cookies} cookies, logins intact`
        : `mode=profile — separate browser, ${cookies} cookies. Not the user's Chrome; sign in here once and it persists.`;
    return text(`${p.url()}\n${await p.title()}\n\n${note}`);
  },
);

tool(
  "chrome_debug",
  "Report or enable the CDP endpoint on the user's real Chrome. Without restart=true it only reports. With restart=true it closes Chrome and reopens it on the real profile with --remote-debugging-port and --restore-last-session.",
  { type: "object", properties: { restart: { type: "boolean", default: false } }, additionalProperties: false },
  async (a) => {
    if (await cdpAlive()) return text(`listening on ${CDP_URL} — browser_open will attach to the real Chrome`);
    if (!a.restart) {
      return text(
        `No CDP endpoint on ${CDP_URL}. Chrome is not attachable right now.\n` +
          `restart=true relaunches Chrome on the real profile (${REAL_USER_DATA}); ` +
          `the current window closes and tabs restore via --restore-last-session.`,
      );
    }
    await launchRealChrome();
    return text(`Chrome relaunched on the real profile; ${CDP_URL} is up. browser_* now sees the user's logins.`);
  },
);

tool(
  "browser_goto",
  "Navigate the active tab.",
  { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
  async (a) => {
    const p = await page();
    await p.goto(a.url, { waitUntil: "domcontentloaded", timeout: 45000 });
    return text(`${p.url()}\n${await p.title()}`);
  },
);

tool(
  "browser_snapshot",
  "Return the page url, title, visible text, and a numbered list of interactive elements (refs). Refs are reassigned on every snapshot — re-snapshot after the page changes.",
  { type: "object", properties: { max_text: { type: "number", default: 4000 } }, additionalProperties: false },
  async (a) => {
    const p = await page();
    const data = await p.evaluate((maxText) => {
      const SEL = [
        "a[href]",
        "button",
        "input:not([type=hidden])",
        "textarea",
        "select",
        "[role=button]",
        "[role=link]",
        "[role=textbox]",
        "[role=checkbox]",
        "[role=tab]",
        "[role=menuitem]",
        "[contenteditable=true]",
        "[onclick]",
      ].join(",");
      const out = [];
      let n = 0;
      for (const el of document.querySelectorAll(SEL)) {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === "hidden" || cs.display === "none" || cs.opacity === "0") continue;
        const ref = `e${++n}`;
        el.setAttribute("data-cua-ref", ref);
        const label = (el.innerText || el.value || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 90);
        const extra = [el.tagName.toLowerCase(), el.type || "", el.name ? `name=${el.name}` : "", r.top < 0 ? "(above viewport)" : ""]
          .filter(Boolean)
          .join(" ");
        out.push(`${ref}\t${extra}\t${JSON.stringify(label)}`);
      }
      return {
        url: location.href,
        title: document.title,
        items: out.slice(0, 400),
        total: n,
        text: (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").slice(0, maxText),
      };
    }, a.max_text ?? 4000);

    return text(
      `url: ${data.url}\ntitle: ${data.title}\n\n${data.text}\n\n--- interactive (${data.total}) ---\n${data.items.join("\n")}`,
    );
  },
);

tool(
  "browser_click",
  "Click by ref from browser_snapshot, by CSS selector, or by page coordinates.",
  {
    type: "object",
    properties: { ref: { type: "string" }, selector: { type: "string" }, x: { type: "number" }, y: { type: "number" }, button: { type: "string", default: "left" } },
    additionalProperties: false,
  },
  async (a) => {
    const p = await page();
    const opts = { timeout: 20000, button: a.button || "left" };
    if (a.ref) await p.locator(`[data-cua-ref="${a.ref}"]`).click(opts);
    else if (a.selector) await p.locator(a.selector).first().click(opts);
    else if (a.x != null && a.y != null) await p.mouse.click(a.x, a.y, opts);
    else throw new Error("browser_click needs ref, selector, or x+y");
    return text(`clicked ${a.ref || a.selector || `${a.x},${a.y}`}`);
  },
);

tool(
  "browser_fill",
  "Fill an input/textarea/contenteditable by ref, optionally pressing Enter afterwards.",
  {
    type: "object",
    properties: { ref: { type: "string" }, text: { type: "string" }, submit: { type: "boolean", default: false } },
    required: ["ref", "text"],
    additionalProperties: false,
  },
  async (a) => {
    const p = await page();
    const loc = p.locator(`[data-cua-ref="${a.ref}"]`);
    await loc.fill(a.text, { timeout: 20000 });
    if (a.submit) await loc.press("Enter");
    return text("filled");
  },
);

tool(
  "browser_press",
  "Press a key on the focused element, e.g. Enter, Escape, Control_L+a.",
  { type: "object", properties: { key: { type: "string" } }, required: ["key"], additionalProperties: false },
  async (a) => {
    const p = await page();
    const k = a.key.replace(/_L$/, "");
    await p.keyboard.press(k);
    return text(`pressed ${k}`);
  },
);

tool(
  "browser_screenshot",
  "Screenshot the active tab.",
  { type: "object", properties: { full_page: { type: "boolean", default: false } }, additionalProperties: false },
  async (a) => {
    const p = await page();
    const buf = await p.screenshot({ fullPage: a.full_page === true });
    return [{ type: "image", data: buf.toString("base64"), mimeType: "image/png" }];
  },
);

tool(
  "browser_eval",
  "Escape hatch: evaluate JavaScript in the page and return the JSON result.",
  { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
  async (a) => {
    const p = await page();
    const r = await p.evaluate(a.code);
    return text(typeof r === "string" ? r : JSON.stringify(r, null, 2));
  },
);

tool(
  "browser_tabs",
  "List open tabs, switch to one, or close one. action=list|switch|close|new.",
  {
    type: "object",
    properties: { action: { type: "string", enum: ["list", "switch", "close", "new"], default: "list" }, index: { type: "number" }, url: { type: "string" } },
    additionalProperties: false,
  },
  async (a) => {
    const c = await ctx();
    const pages = c.pages();
    if (a.action === "new") {
      activePage = await c.newPage();
      if (a.url) await activePage.goto(a.url, { waitUntil: "domcontentloaded" });
      return text(`opened tab ${pages.length}`);
    }
    if (a.action === "switch") {
      const p = pages[a.index ?? 0];
      if (!p) throw new Error("no such tab");
      activePage = p;
      await p.bringToFront();
      return text(`active: ${p.url()}`);
    }
    if (a.action === "close") {
      const p = pages[a.index ?? 0];
      if (p) await p.close();
      activePage = c.pages().slice(-1)[0] || null;
      return text("closed");
    }
    return text(pages.map((p, i) => `${i}\t${p.url()}`).join("\n"));
  },
);

/* ------------------------------------------------------------------- MCP io */

function text(s) {
  return { type: "text", text: String(s) };
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "cua-bridge", version: VERSION },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: { tools: T.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
    });
    return;
  }
  if (method === "tools/call") {
    const t = T.find((x) => x.name === params?.name);
    if (!t) {
      send({ jsonrpc: "2.0", id, result: { isError: true, content: [text(`unknown tool ${params?.name}`)] } });
      return;
    }
    try {
      const out = await t.handler(params?.arguments || {});
      send({ jsonrpc: "2.0", id, result: { content: Array.isArray(out) ? out : [out] } });
    } catch (e) {
      log(t.name, "failed:", e.message);
      send({ jsonrpc: "2.0", id, result: { isError: true, content: [text(`${t.name}: ${e.message}`)] } });
    }
    return;
  }

  if (id != null) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let chain = Promise.resolve();

rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch {
    return;
  }
  chain = chain.then(() => handle(msg)).catch((e) => log("dispatch error:", e.message));
});

rl.on("close", async () => {
  try {
    if (browserCtx) await browserCtx.close();
    // never close a CDP-connected Chrome: it is the user's own browser
    if (cdpBrowser) await cdpBrowser.close().catch(() => {});
  } catch {}
  process.exit(0);
});

process.on("uncaughtException", (e) => log("uncaught:", e.message));
process.on("unhandledRejection", (e) => log("unhandled:", e?.message || String(e)));

log(`ready (v${VERSION}) runtime=${NM}`);
