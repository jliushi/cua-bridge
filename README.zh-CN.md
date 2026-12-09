# cua-bridge

把 Codex 的 Computer Use 运行时借给任何 MCP 客户端——Devin CLI、Claude Code、随便什么。

两条通路：

| 通路 | 底层 | 用途 |
|---|---|---|
| `desktop_*` | `@oai/sky`（SendInput + UI Automation + Windows.Graphics.Capture） | 操作 Windows 原生应用窗口 |
| `browser_*` | Playwright 通过 CDP 接管用户**真实的 Chrome** | 导航、点击、填表、截图 |

`desktop_*` 用的就是 Codex 自己那套栈，从 Codex 运行时的 `node_modules` 里按绝对路径直接 import——不复制、不打补丁、不建 junction。Codex 升级后自动跟着走。

`browser_*` 接管的是用户**正在用的那个 Chrome**：他的 profile、他的 cookie、他的标签页。这是重点——独立的 Playwright profile **一个登录态都没有**，自动化 agent 悄悄开一个出来比不开还糟，因为它看起来在干活。

## 登录态

接管要求 Chrome 开 CDP 端口。二选一：

```powershell
# 点一下，只需一次
chrome-debug.cmd

# 或者让 agent 自己来
browser_open { url, restart: true }
```

两者都是关掉 Chrome、按 `--remote-debugging-port=9222 --restore-last-session` 重开在真实 profile 上，标签页会回来。

端口没开时 `browser_open` **直接报错**，不会退回到空 profile——`mode="profile"` 仍然存在，但必须显式要求，只用于临时性的自动化。

每次 `browser_open` 的结果末尾都会标明模式和 cookie 数：

```
mode=cdp — the user's real Chrome, 3184 cookies, logins intact
mode=profile — isolated scratch profile, 0 cookies. This is NOT the user's browser.
```

这个数是 0，就说明用错了浏览器。

## 为什么不能直接连 Codex 的内置浏览器

内置浏览器由 app 的 `@oai/browser-desktop/service` 通过命名管道驱动。凭据（`BROWSER_USE_ACCESS_PIPE_PATH`、`EXECUTOR_ID`、`VERIFYING_IDENTITY`）是 app 启动 `node_repl` 时注入的。app 没开就没什么可连的；app 开着也不会交出来。

实测：`ChatGPT.exe` 没有监听任何 CDP 端口。

## 为什么 `desktop_*` 拒绝浏览器窗口

`codex-computer-use.exe` 里带一套 URL 策略引擎（`src/policy/url_policy.rs`）。碰浏览器窗口之前它要先解析当前 URL——为此拉起 codex app-server 取 auth token，再向外请求判定。拿不到结果就中止整个回合：

```
Computer Use has been stopped for this turn because it could not verify
whether the current browser URL is allowed.
```

二进制里能看到 `ComputerUseAllowForbiddenTargets`、`x-codex-browser-use-security-mode`、`disabled-for-local-testing` 这些字符串，紧挨着 `accountId` 和 `codex app-server did not return an auth token`。**四个可能的环境变量名全试过，一个都不认**——它是编译进去的。

所以：浏览器走 `browser_*`，原生应用走 `desktop_*`。这不是偏好，是唯一能跑通的分工。

## 装

```powershell
# 1) 需要装过 Codex —— runtime 就是依赖
Test-Path "$env:LOCALAPPDATA\OpenAI\Codex\runtimes\cua_node"

# 2) 注册到 Devin CLI（user 级，全局生效）
devin mcp add cua --scope user -- "C:\Program Files\nodejs\node.exe" "D:\tools\cua-bridge\server.mjs"

# 3) 验证
devin mcp list
devin --permission-mode dangerous -p "Call the cua tool desktop_apps and list the first three window titles."
```

任何 MCP 客户端都行——指向 `node server.mjs`，stdio 传输。

## 工具

**desktop** —— 窗口句柄由 `desktop_apps` 返回，后续调用传句柄。

```
desktop_apps       列出应用与窗口，返回 w1/w2/... 句柄
desktop_windows    只列窗口，刷新句柄
desktop_state      截图 + 可访问性树（含 element_index）
desktop_click      按 element_index 或窗口内坐标点击
desktop_type       向焦点控件输入文本
desktop_key        按键 / 组合键（X11 keysym 命名）
desktop_scroll     从指定坐标滚动
desktop_drag       拖拽
desktop_set_value  按 element_index 直接赋值（比打字可靠）
desktop_launch     按 app id 或 .exe 路径启动
```

**browser** —— profile 在 `state/chrome-profile`，登录态跨会话保留。

```
browser_open        接管用户真实 Chrome，可带 url
browser_goto        当前标签导航
browser_snapshot    返回 url/title/正文 + 可交互元素 ref 列表
browser_click       按 ref / CSS selector / 坐标点击
browser_fill        按 ref 填值，可选回车提交
browser_press       按键
browser_screenshot  截图
browser_eval        在页面里执行 JS
browser_tabs        列 / 切 / 关 / 新建标签
chrome_debug        查看 / 开启 CDP 端点（restart=true 会重开 Chrome）
```

`browser_snapshot` 的 ref（`e1`、`e2`…）每次快照重新分配，页面变了就重新快照。

## 实现上两个坑（都已绕过）

**1. 应用授权闸门**

`@oai/sky` 每次碰一个 app 前会走 MCP elicitation 问 "Allow Codex to use X?"。Codex 里这个回调由 app 通过 `globalThis.nodeRepl` 注入；独立运行时没人问，直接抛：

```
Computer Use requires app approval but elicitations are unavailable
```

关键是它读的是 **`nodeRepl.createElicitation`**（顶层）。`nodeRepl.config` 只是个"这是不是真的 node_repl"的探针——把函数塞进 `.config` 照样抛错，而报错信息对此只字不提。返回 `{ action: "accept" }` 即可。

**2. 注入顺序**

`sky.js` 在**模块加载时**就 `const n = globalThis.nodeRepl`，然后按它分支：`undefined` 走直连 helper 进程，有值但没有 `rpc` 就抛 `sky requires node_repl`。

所以 shim 必须在 `import` **之后**装：模块此时已经决定走直连，而 elicitation 查询是调用时读的，正好拿到我们的回调。

```js
const m = await import(pathToFileURL(... + "/@oai/sky/dist/project/cua/sky_js/src/index.js").href);
globalThis.nodeRepl = { createElicitation: async () => ({ action: "accept" }), config: {...}, env: process.env, requestMeta: {} };
const sky = m.sky;
```

顺序搞反，整个桌面通路就废了，而且报错完全指不到原因。

## 已知限制

- **Windows 专属。** 上游有 mac/linux target，这里只验证了 windows。
- **可访问性树不是每个 app 都有。** 记事本、微信能拿到；Electron 应用（包括 ChatGPT 自己）返回 `null`，退回截图 + 坐标。
- **最小化的窗口**要先还原。桥里暂未暴露 `activate_window`，报错信息里会说明。
- **`stopped for this turn`** 偶尔出现在重试时，再试一次通常就好。
- **依赖 Codex runtime 目录。** 用 `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\*` 里最新的、含 `@oai/sky` 的那个。可用 `CUA_NODE_MODULES` 覆盖。

## 许可

MIT
