# dsh-cpu-guard

> Reclaims CPU burned by **stray DeepSeek Harness host processes** on Windows.

[中文说明见下](#中文说明)

---

## The problem

If you ever launch a second DeepSeek Harness host from a temporary profile to
develop a plugin, for example:

```powershell
"DeepSeek Harness.exe" --expose-internals `
  "...\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" `
  --profile probe --port 3311 --no-open
```

that process is a **full host**. It mounts the same feature set as the GUI and
starts the same polling loops — and nothing in a headless host ever stops them.
With no window and no session it still burns **about one full core, forever**.

Because it is launched from the *same executable* as the GUI, Task Manager
shows a pile of `DeepSeek Harness.exe` entries and it looks like the app itself
is eating 100% CPU, even though the visible window is idle.

Measured on a 12-core machine:

| State | CPU of the whole Harness process family |
| --- | --- |
| Before | ~14.7% of all cores (one thread of the stray at ~99% of a core) |
| After reclaiming the stray | ~6.5% of all cores |

That is roughly **14 percentage points of total CPU** recovered, with the GUI
untouched.

## What it does

Every `intervalMs` the plugin enumerates every `DeepSeek Harness.exe` process,
classifies it, and terminates only the ones that are **provably not** serving
the live application.

| Bucket | Detected by | Action |
| --- | --- | --- |
| `helper` | command line contains `--type=` (renderer, gpu-process, utility) | never touched — killing one closes your window |
| live host | `dsh-desktop-host/lib/index.js` in argv, and its parent | never touched |
| `runner` | contains `dsh-subprocess-local` (shell/tool children) | never touched |
| `probe` | `--profile` or `--port` differs from the live host's | **reclaimed** |
| `legacy` | launched from `dsh-desktop-host/lib/cli.js` with no profile/port marker | **reclaimed** |

Extra safety rules:

- A candidate must have existed for **at least 60 seconds** (no race with a
  window that is still starting).
- The first scan is delayed **15 seconds** after the host boots.
- The **parent of the live host** is never touched — that is the GUI supervisor.
- `probe` is matched **before** any `dsh-desktop-host` skip. A stray host is
  launched by the same `cli.js`, so its path contains `dsh-desktop-host` too;
  matching that package name first would make the guard a no-op on exactly the
  process it targets.

## Install

Requires DeepSeek Harness with the plugin manager, on Windows.

```powershell
git clone https://github.com/Jihao2048/dsh-cpu-guard.git
```

Then install the directory as a bundle — point the plugin manager at the
absolute path of the cloned folder:

```
plugin_manager  action: install_bundle
                target: C:\path\to\dsh-cpu-guard
```

`application: "applied"` in the result means the row is live. Restart the
desktop app once after the first install so the Host picks it up.

### Manual / local wiring

Add the row to a profile's `cordis.patch.yml` (`@local/` scope only works when
the package is linked into that profile):

```yaml
- insert:
    - id: cpu-guard
      name: 'dsh-cpu-guard'
```

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Run the watchdog. |
| `intervalMs` | `60000` | Scan period; clamped to a minimum of 15000. |
| `kill` | `true` | Terminate detected strays. `false` = report only. |
| `warnOnly` | `false` | Log detections but never terminate (overrides `kill`). |
| `traceToFile` | `false` | Append every decision to `$DSH_HOME/cpu-guard.log`. |

`traceToFile` can also be switched on with the `DSH_CPU_GUARD_TRACE=1`
environment variable. The file looks like:

```
2026-12-13T06:21:20.787Z pid=11708 DEBUG armed: scanning every 60s for stray hosts (live profile "desktop", port "5010")
2026-12-13T06:21:36.934Z pid=11708 INFO reclaimed stray Harness host pid 5052 (probe)
2026-12-13T06:21:36.934Z pid=11708 DEBUG 9 Harness process(es): 5 host, 4 helper; 1 stray reclaimed since start
```

**Try it safely first.** Set `kill: false` (or `warnOnly: true`) and let it run
for a while; then check the trace log to confirm it classifies your processes
the way you expect before turning termination on.

## Scope and limits

- **Windows only.** It reads command lines through `Win32_Process`. On other
  platforms the row loads and does nothing.
- It removes the *stray host* class of leak. It does **not** make the GUI
  itself cheaper — animated themes with WebGL backdrops and heavy
  `backdrop-filter` blur have a real, intended cost.
- Process enumeration shells out to `pwsh` once per scan. That is one short
  process per minute, far less than the core it saves.

## Uninstall

```
plugin_manager  action: remove_bundle
                target: dsh-cpu-guard
```

## License

MIT

---

## 中文说明

### 问题

如果你为了开发插件，用临时配置启动过第二个 DeepSeek Harness 宿主，例如：

```powershell
"DeepSeek Harness.exe" --expose-internals `
  "...\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" `
  --profile probe --port 3311 --no-open
```

这个进程是一个**完整的宿主**：它加载了和 GUI 相同的功能集，也启动了同样的轮询循环，
而无人值守的宿主**永远不会停掉这些循环**——没有窗口、没有会话，它仍会持续吃掉
**大约一整个核心**。

因为它和 GUI 是由**同一个可执行文件**启动的，任务管理器里会显示一堆
`DeepSeek Harness.exe`，看起来就像"界面明明空闲、CPU 却被吃满"。

实测（12 核）：

| 状态 | 整个 Harness 进程族的 CPU |
| --- | --- |
| 回收前 | 约 14.7% 全部核心（残留宿主单线程 ~99% 一个核） |
| 回收后 | 约 6.5% 全部核心 |

**净降约 14 个百分点，且 GUI 完全不受影响。**

### 它做什么

每隔 `intervalMs` 扫描所有 `DeepSeek Harness.exe` 进程并分类，**只回收那些可以证明
不属于当前应用的进程**：

| 分类 | 判定依据 | 处理 |
| --- | --- | --- |
| `helper` | 命令行含 `--type=`（renderer / gpu / utility） | 永不触碰——杀掉会关闭你的窗口 |
| 活宿主 | 含 `dsh-desktop-host/lib/index.js` 及其父进程 | 永不触碰 |
| `runner` | 含 `dsh-subprocess-local`（shell/工具子进程） | 永不触碰 |
| `probe` | `--profile` 或 `--port` 与当前宿主不同 | **回收** |
| `legacy` | 无 profile/端口标记、直接由 `cli.js` 启动 | **回收** |

额外的安全规则：

- 候选进程必须已存在 **至少 60 秒**（避免误杀正在启动的窗口）
- 宿主启动后**延迟 15 秒**才第一次扫描
- **活宿主的父进程永不触碰**（那是 GUI 的 supervisor）
- `probe` 判定**先于**任何 `dsh-desktop-host` 跳过。残留宿主由同一个 `cli.js` 启动，
  其路径同样含 `dsh-desktop-host`；若先按包名跳过，插件对它唯一的目标完全失效。

### 安装

需要 Windows 上的 DeepSeek Harness（带插件管理器）。

```powershell
git clone https://github.com/Jihao2048/dsh-cpu-guard.git
```

然后把克隆下来的目录路径交给插件管理器：

```
plugin_manager  action: install_bundle
                target: C:\path\to\dsh-cpu-guard
```

返回 `application: "applied"` 即表示已生效。首次安装后请**重启一次桌面应用**，
让宿主加载新插件。

### 建议先安全试跑

把 `kill` 设为 `false`（或 `warnOnly: true`），让它跑一段时间，再查看追踪日志，
确认它对你机器上的进程分类符合预期，然后再开启真正的终止。

### 局限

- **仅 Windows**：通过 `Win32_Process` 读取命令行；其他平台加载后不做任何事。
- 它消除的是**残留宿主**这类泄漏，并**不会**让 GUI 本身变快——带 WebGL 背景和
  大量 `backdrop-filter` 模糊的动画主题有其固有的、设计上的开销。
- 每次扫描会调用一次 `pwsh` 枚举进程：每分钟一个短进程，远小于它省下的一个核心。

### 许可证

MIT
