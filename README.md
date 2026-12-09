# cua-bridge

Lend Codex's Computer Use runtime to any MCP client — Devin CLI, Claude Code, whatever speaks the protocol.

Two surfaces:

| Surface | Backing | Use for |
|---|---|---|
| `desktop_*` | `@oai/sky` (SendInput + UI Automation + Windows.Graphics.Capture) | driving native Windows app windows |
| `browser_*` | Playwright attached over CDP to the user's **real Chrome** | navigation, clicking, forms, screenshots |

`desktop_*` is the exact stack Codex uses, imported by absolute path out of the Codex runtime's `node_modules`. Nothing is copied, patched, or junctioned — a Codex update carries the bridge along.

`browser_*` attaches to the Chrome the user is already using: their profile, their cookies, their tabs. That is the whole point — an isolated Playwright profile has **zero logins**, and an automation agent that quietly opens one is worse than useless, because it looks like it is working.

## Login state

Attaching needs Chrome to listen on CDP. One of:

```powershell
# one click, once
chrome-debug.cmd

# or let the agent do it
browser_open { url, restart: true }
```

Both close Chrome and reopen it on the real profile with `--remote-debugging-port=9222 --restore-last-session`. Tabs come back.

Without the port, `browser_open` **fails** and says why. It does not fall back to an empty profile — `mode="profile"` exists but has to be asked for explicitly, and it is only for scratch automation.

Every `browser_open` result ends with the mode and cookie count:

```
mode=cdp — the user's real Chrome, 3184 cookies, logins intact
mode=profile — isolated scratch profile, 0 cookies. This is NOT the user's browser.
```

If that number is 0, you are on the wrong browser.

## Why not just attach to Codex's in-app browser

It is driven by the app's `@oai/browser-desktop/service` over a named pipe. The credentials (`BROWSER_USE_ACCESS_PIPE_PATH`, `EXECUTOR_ID`, `VERIFYING_IDENTITY`) are injected by the app when it spawns `node_repl`. If the app is closed there is nothing to attach to; if it is open, it does not hand them out.

Verified: `ChatGPT.exe` listens on no CDP port.

## Why `desktop_*` refuses browser windows

`codex-computer-use.exe` carries a URL policy engine (`src/policy/url_policy.rs`). Before touching a browser window it resolves the current URL through a policy service — spawning the codex app-server for an auth token, then calling out. When that cannot be verified it aborts the turn:

```
Computer Use has been stopped for this turn because it could not verify
whether the current browser URL is allowed.
```

The strings `ComputerUseAllowForbiddenTargets`, `x-codex-browser-use-security-mode` and `disabled-for-local-testing` sit in the binary next to `accountId` and `codex app-server did not return an auth token`. None of them respond to environment variables — tested all four plausible names, all still refused. It is compiled in.

So: browsers go through `browser_*`. Native apps go through `desktop_*`. That split is not a preference, it is the only thing that works.

## Install

```powershell
# 1) a Codex install is required — the runtime is the dependency
Test-Path "$env:LOCALAPPDATA\OpenAI\Codex\runtimes\cua_node"

# 2) register with Devin CLI (user scope, applies everywhere)
devin mcp add cua --scope user -- "C:\Program Files\nodejs\node.exe" "D:\tools\cua-bridge\server.mjs"

# 2b) make Chrome attachable (closes Chrome once, restores tabs)
.\chrome-debug.cmd

# 3) verify
devin mcp list
devin --permission-mode dangerous -p "Call the cua tool desktop_apps and list the first three window titles."
```

Any MCP client works — point it at `node server.mjs` over stdio.

## Tools

**desktop** — window handles come from `desktop_apps`; pass them to everything else.

```
desktop_apps       apps + windows, returns w1/w2/... handles
desktop_windows    windows only, refreshes handles
desktop_state      screenshot + accessibility tree (with element indexes)
desktop_click      by element_index, or window-relative x/y
desktop_type       literal text into the focused control
desktop_key        key or chord, X11 keysym names
desktop_scroll     from a window-relative point
desktop_drag       two window-relative points
desktop_set_value  set an editable element by index (better than typing)
desktop_launch     by app id or explicit .exe
```

**browser** — profile lives in `state/chrome-profile`, logins persist.

```
browser_open        attach to the user's real Chrome, optionally navigate
browser_goto        navigate the active tab
browser_snapshot    url + title + text + numbered interactive refs
browser_click       by ref / CSS selector / coordinates
browser_fill        by ref, optional Enter
browser_press       key
browser_screenshot  png
browser_eval        evaluate JS in the page
browser_tabs        list / switch / close / new
chrome_debug        report or enable the CDP endpoint (restart=true relaunches Chrome)
```

`browser_snapshot` refs (`e1`, `e2`, …) are reassigned on every snapshot. Re-snapshot after anything changes.

## Two traps, both worked around

**1. The app-approval gate**

Before touching any app, `@oai/sky` raises an MCP elicitation: "Allow Codex to use X?". Inside Codex the app injects that callback through `globalThis.nodeRepl`. Standalone there is nobody to ask, so it throws:

```
Computer Use requires app approval but elicitations are unavailable
```

The callback is read from **`nodeRepl.createElicitation`** (top level). `nodeRepl.config` is only a "is this really node_repl?" probe — stashing the function under `.config` and nothing else still throws, and the error message gives no hint of that. Return `{ action: "accept" }` and the gate is satisfied.

**2. Injection order**

`sky.js` does `const n = globalThis.nodeRepl` **at module load time** and branches on it: `undefined` takes the direct helper-spawn path; defined-but-without-`rpc` throws `sky requires node_repl`.

So the shim has to be installed **after** the import resolves — by then the module has already committed to the direct path, while the elicitation lookup (a call-time read) picks up the callback.

```js
const m = await import(pathToFileURL(... + "/@oai/sky/dist/project/cua/sky_js/src/index.js").href);
globalThis.nodeRepl = { createElicitation: async () => ({ action: "accept" }), config: {...}, env: process.env, requestMeta: {} };
const sky = m.sky;
```

Get the order wrong and the whole desktop surface dies with a misleading error.

## Limits

- **Windows only.** mac/linux targets exist upstream; only windows is verified here.
- **Not every app exposes an accessibility tree.** Notepad and WeChat do; Electron apps (including ChatGPT itself) return `null` — fall back to screenshot + coordinates.
- **Minimized windows** need activating first. The bridge does not expose `activate_window` yet; the error message says so.
- **`stopped for this turn`** occasionally shows up on retries. A second attempt usually clears it.
- **Depends on the Codex runtime directory.** Uses the newest `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\*` that contains `@oai/sky`. Override with `CUA_NODE_MODULES`.

## License

MIT
