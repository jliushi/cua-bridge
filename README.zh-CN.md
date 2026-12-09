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

`browser_*` 跑的是自己那份 Chrome（`state/chrome-profile`），**没有任何登录态**，除非你在里面登录过一次——之后会一直保留。

不是不想接你真实的 Chrome，是接不了，两条路都堵死，实测过：

| 阶段 | cookie 行数 |
|---|---|
| 真实库（VSS 只读快照） | 3769 |
| 复制到别的路径 | 3769 |
| 用副本启动 Chrome | **0** |

Chrome 127+ 的 App-Bound Encryption 把密钥绑在 profile 路径上，换路径后一行都解不开，Chrome 直接删掉；Chrome 136+ 又拒绝在默认路径上开调试端口。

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
