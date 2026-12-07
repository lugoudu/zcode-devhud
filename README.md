# zcode-devhud

在 ZCode 输入框底部显示**模型输出速率（TPS）**的小工具。零后端、单文件、不重打包，数据直接复用 ZCode 内置“开发者工具”的那一份。

```
[＋] [权限] [电脑操作]    ● 运行中 21分36秒 · TPS 124.4 · 本轮 74 次 · 输出 51k tok · 命中 97.8%    [模型] [语音] [发送]
```

## 它长什么样

- 位置在输入框卡片底部那一行、左右两组按钮之间的空位，**不压按钮、不浮在对话上**。
- 只显示**当前会话自己的**数据；设置页、插件市场、切走的会话都不显示。
- 窗口变窄时文案自动缩短：完整 → `TPS 124.4 · 本轮 74 次` → `124.4 tok/s` → 只留数字；实在放不下就不显示（宁缺勿挡）。
- 没有数据时（刚重启、新对话、官方接口暂时取不到）显示“待命”或“运行中 · 暂无速率”的占位，**不会整条消失**。
- 运行中状态点会呼吸闪烁；鼠标悬停可看口径说明（TPS 算法、首输出延迟、最近几次 TPS）。
- 应用重启后，先接着显示该会话上一轮的数字（存在浏览器 localStorage 里），直到有新数据。

## 数据从哪来

ZCode 自带一个隐藏的“开发者工具”侧栏面板（Token 调试），它按单次模型请求记录输出 token 数与耗时，并算出 TPS：

```
TPS = 输出 token ÷（请求耗时 − 首输出延迟）
```

本项目不自己统计、不拦截网络，而是通过页面内脚本调用 ZCode 渲染层已有的 `zcodeAgentService.readSessionDebug(...)`，读的就是那个面板的同一份数据。所以：

- 口径与官方面板完全一致（仅主代理请求，`main_turn`）；
- 不联网、不上传任何东西；
- 官方数据只在内存里，应用重启即清空——这就是“重启后先显示上一轮”的原因。

## 兼容性

| 项目 | 情况 |
|---|---|
| ZCode | 4.0.0（10870）、4.1.2（11125）实测可用 |
| macOS | 实测（Apple Silicon） |
| Windows / Linux | **未实测**。脚本内置了常见安装路径的自动探测（`%LOCALAPPDATA%\Programs\ZCode\resources\app.asar`、`/opt/ZCode/resources/app.asar` 等），失败时可用 `--asar` 指定 |
| Python | 3.8+（仅安装/卸载用；运行时不需要） |

> ZCode 升级会替换 `app.asar`，注入随之失效、速率条消失。**升级后重跑一次 `./install.sh` 即可。**

## 安装

```bash
git clone https://github.com/lugoudu/zcode-devhud.git
cd zcode-devhud
./install.sh
```

然后**完全退出 ZCode 再打开**（不是关窗口，是退出应用）。macOS 上也可以：

```bash
./install.sh --restart      # 20 秒后自动退出并重开，留时间保存手头工作
```

安装做了两件事：

1. 把 `hud.js` 复制到 `~/.zcode/devhud/hud.js`（固定位置，与仓库放在哪无关）；
2. 在 `app.asar` 里的 `out/renderer/index.html` 中插入一行 `<script defer src="file://…/hud.js">`。

两处都可回退：`./uninstall.sh` 会把 `app.asar` **逐字节**还原成厂商原包（macOS 可用 `_CodeSignature/CodeResources` 的 SHA-1 封印核验）。

## 更新 / ZCode 升级后

```bash
cd zcode-devhud && git pull && ./install.sh    # 复制新 hud.js；已注入时会跳过注入
```

- 只更新 `hud.js`：上面这条命令后重启 ZCode 即可（页面每次启动都读那个文件）。
- ZCode 升级后：注入被覆盖，`./install.sh` 会重新注入。
- 想知道当前状态：`python3 tools/asar-inject.py status`

## 卸载

```bash
./uninstall.sh            # 还原 app.asar
./uninstall.sh --purge    # 同时删除 ~/.zcode/devhud 下的副本与安装记录
```

卸载后重启 ZCode，数据条消失。

## 排查

先看状态：

```bash
python3 tools/asar-inject.py status
```

在 ZCode 里打开开发者工具（系统菜单栏 **帮助 → 切换开发者工具**），在控制台执行：

```js
copy(''+__zcodeDevHud.debug()+' ')
```

然后粘贴出来，会得到：已加载版本、当前状态（`data` / `restored` / `standby:*` / `hidden`）、连续失败次数与最近一次错误、工作区标识、页面里每个会话输入框被采用或排除的原因、按钮几何、可用空位、各档文案宽度。

不开开发者工具也能看：无障碍树里标题以“数据来自官方”开头的那个元素就是数据条，它的位置和提示文字可以直接核对。

常见情况：

| 现象 | 原因与处理 |
|---|---|
| 完全看不到数据条 | 多半是 ZCode 升级覆盖了注入：重跑 `./install.sh` 并重启 |
| 显示“待命” | 这次运行里该会话还没有数据（刚重启 / 新对话 / 远程会话接口未就绪）；发一条消息即可 |
| 远程工作区（SSH 到服务器）的会话 | 已支持：读取时会带上工作区标识（`workspaceIdentity`），与官方面板一致 |
| “运行中 · 暂无速率” | 取数接口报错（例如 `Session runtime is not ready`），会一直重试；恢复后自动回到数字 |

## 实现原理

`app.asar` 是一个带头部 JSON 的归档文件。`tools/asar-inject.py` 的做法是：

1. 取出 `out/renderer/index.html`，在 `<head>` 后插入一行 `<script defer src="file://…/hud.js" data-zcode-devhud="1">`；
2. 把新内容**追加到 asar 文件尾部**；
3. 只改头部该条目的 `size` / `offset` / `hash` 三个值（新旧位数相同，头部字节长度不变）。

其余条目（含原生模块、`app.asar.unpacked`）一个字节都不动，也不需要重打包。写入在同级临时文件上完成，校验条目数值、内容哈希、其余条目未变之后才原子替换；任何一步不符就中止，原文件不动。

`tools/asar-inject.py selftest` 会在临时副本上完整演练“注入 → 校验 → 卸载 → 封印比对”。

## 风险与边界

- **修改 `app.asar` 会使 macOS 代码签名封印与厂商原包不一致**。应用能正常运行，但任何核对签名的流程都会报“已修改”。介意的话请用 `uninstall.sh` 还原。
- 这是对 ZCode 界面的**非官方扩展**，依赖其内部结构（`data-testid`、React fiber 上的字段）。ZCode 改动界面时可能失效；`status` 与 `selftest` 会给出明确报错而不是静默破坏。
- 只在**主进程渲染页**注入，不涉及主进程、不涉及网络请求；不收集任何数据。
- 已知限制：只统计主代理请求；数字在单次请求完成后才更新（没有实时估算）。

## 目录结构

```
hud.js                 运行时脚本（唯一需要加载的文件）
test-hud.mjs           离线测试（假 DOM 驱动，75 项）
install.sh             安装
uninstall.sh           卸载
tools/asar-inject.py   注入 / 还原 / 状态 / 自检
tools/restart-zcode.py 延时重启 ZCode（macOS）
```

## 开发

```bash
node test-hud.mjs        # 75 项离线测试
```

改完 `hud.js`：

- 只验证：在开发者工具控制台执行 `import('file://' + <hud.js 路径> + '?' + Date.now())` 热加载（重复加载会先卸载旧实例）；
- 正式生效：`./install.sh` 后重启 ZCode。

## 与旧仓库的关系

旧的 [`zcode-token-rate-hud`](https://github.com/lugoudu/zcode-token-rate-hud-deprecated)（现已改名 `zcode-token-rate-hud-deprecated`）是早期方案：它改宿主安装目录、需要重打包，并已于 2026-11-27 停用。本仓库是重写后的独立实现（零后端、不重打包、可逐字节还原），与旧仓库没有代码关系。

---

非官方项目，与 ZCode 官方无关。
