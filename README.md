# dsh-shell-console

给 DSH 的**插件级**键鼠 / cmd / PowerShell 控制能力。装一次，之后**任何会话、任何新开的窗口都能调用**——会话与日志归插件管理，不随对话消失。

## 能力总览

| 工具 | 作用 |
| --- | --- |
| `shell_open` | 打开一个真实可见的 cmd / PowerShell 会话（可选 `backend: inject / relay`） |
| `shell_run` | 在会话里执行一条命令，等它跑完并回读输出 |
| `shell_read` | 回读会话当前屏幕文本 |
| `shell_type` | 往会话里键入文本（可带回车） |
| `shell_list` | 列出所有活动会话 |
| `shell_close` | 关闭并忘记一个会话 |
| `shell_run_once` | 一次性执行命令并取 stdout/stderr/exitCode（不建会话，无窗口） |
| `screen_state` | 当前输入后端、判定依据、光标位置、前台窗口、会话号 |
| `screen_key` | 发送组合键（如 `ctrl+shift+esc`） |
| `screen_type` | 向当前焦点窗口键入任意 Unicode 文本 |
| `screen_move` | 移动光标（绝对坐标或相对位移） |
| `screen_click` | 点击（坐标 / 按钮 / 次数 / 间隔） |
| `screen_scroll` | 滚轮（可指定横向与位置） |
| `screen_windows` | 枚举可见顶层窗口（hwnd / 标题 / 类名 / 进程 / 矩形） |
| `screen_focus` | 把某个窗口切到前台（按 hwnd / 标题 / 进程 / 类名） |
| `screen_capture` | 截取窗口或整屏，存 PNG |
| `shell_control_log` | 读取插件自己的运行/报错日志 |

## 两种后端

- **inject**：真的拉起一个可见控制台窗口，用 `PostMessage(WM_CHAR)` 逐字符写入、`WM_KEYDOWN/UP` 提交回车，再用 UI Automation 的 TextPattern 把屏幕文本读回来。中文、引号、管道符都不需要转义，也不需要目标窗口在前台。
- **relay**：不开窗口，用管道喂 stdin / 收 stdout。输出最精确（没有回显、没有截断），适合纯取数据。

`shell_run_once` 不走上面两条，直接 spawn 一个隐藏进程，适合「我只要结果」。

### 中文（CJK）为什么会乱码，以及怎么绕开

cmd 从管道读字节时用的是**控制台输入代码页**（本机 936），所以含中文的命令行一进管道就已经被错误解码，前面再写 `chcp 65001` 也救不回来。因此：

- `shell_run_once` / relay 的 cmd 分支都不把命令直接喂管道，而是先写一个 **UTF-8 无 BOM 的 `.bat`**（首行 `@echo off` + `chcp 65001>nul`），再用 `cmd.exe /d /c call "<file>"` 执行；
- PowerShell 分支在 `-Command` 里先设 `[Console]::OutputEncoding = [Text.Encoding]::UTF8`；
- 回读统一走 `lib/encoding.js` 的 `decodePipe()`（UTF-16 BOM → UTF-8 → GBK 依次回退），长驻会话用 `createLineDecoder()` 逐行判定，避免多字节字符被切块切断。

绝对路径（`cmd.exe` / `powershell.exe`）写死为 `C:\Windows\System32\...`，不依赖 PATH。

## 设置页

设置 → 内置插件 → **Shell 与鼠标控制**：

- 运行状态：当前后端、判定依据（如 `SendInput accepted (desktop is interactive and unlocked)`）、helper 路径、加载时间
- 活动会话：id / shell / backend / hwnd / 存活状态
- 报错日志：带时间、级别、操作、消息，可 **刷新 / 复制 / 清空**

插件列表里还有一张同名卡片，从那里也能进详情。

## 数据落在哪

```
%TEMP%\dsh-shell-console\
  plugin.log               插件运行与报错日志（2 MB 滚动上限）
  state.json               后端判定与加载信息
  sessions.json            inject 会话（重启后按 hwnd 复核存活）
  relay-sessions.json      relay 会话
  scripts\                 会话与一次性命令的 .ps1 / .bat（UTF-8）
  shots\                   screen_capture 的截图
```

HTTP 端点（同源，设置面板就读这些）：

```
GET  /dsh-shell-console/state.json
GET  /dsh-shell-console/logs.json?lines=300
POST /dsh-shell-console/clear
```

## 实现结构

```
package.json          main=lib/host.js，exports 含 . / ./client / ./typert
cordis.patch.yml      以 entry id dsh-shell-console 插入，注入 tools + webServer
src/dshell.cs         C#5 单文件 helper（csc 4.0 编译，无外部依赖）
bin/dshell.exe        编译产物；缺失或源码更新时自动重编
bin/console-text.ps1  UIA TextPattern 读屏
lib/host.js           工具注册、Config、日志、状态、HTTP 端点
lib/sessions.js       inject / relay 双后端会话管理
lib/relay.js          纯管道后端
lib/encoding.js       子进程文本解码（UTF-16 / UTF-8 / GBK，逐行版）
lib/scratch.js        命令脚本目录（自动裁剪，避免 %TEMP% 堆文件）
lib/helper.js         dshell.exe 的编译与调用（name=value 扁平 argv）
lib/client.js         设置面板 + 插件卡片
lib/remote.js         typert Remote（可选面）
lib/schema.js         最小 Standard Schema 实现（Cordis 只认 ~standard.validate）
```

## 已知限制

- 锁屏 / 无人登录的桌面上 `SendInput` 会被系统拒绝；此时 `screen_state` 会给出原因，`shell_*` 与 `screen_capture` 仍可用。
- `screen_key` / `screen_type` 对**非控制台窗口**走真实注入，需要桌面处于解锁状态。
- 本机 PowerShell 是 5.1（无 `pwsh.exe`），`shell_run_once` 的 UTF-8 输出已在其上处理。
- helper 编译依赖 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（系统自带）。

## 卸载

1. 从 `profiles\web\package.json` 的 `dsh.profile.bundles` 与 `dependencies` 里删掉 `dsh-shell-console`；
2. 删掉 `profiles\web\node_modules\dsh-shell-console` 这个 junction；
3. 删掉本目录；
4. 重启 DSH Desktop。
