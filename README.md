# 任务完成桌面通知 (dsh-task-notify)

每轮任务结束时弹一条 Windows 桌面通知：告诉你**为什么结束**、**用了多久**，以及**最后一句话是什么**。适合让 DSH 在后台跑长任务时，切去干别的事也能第一时间知道结果。

## 安装到你的 DSH

需要 Windows 10/11 上的 DSH Desktop；本包在 DSH Desktop 0.3.0-rc.3 上开发和验证，较旧版本未验证。无需安装任何依赖。

### 方式一：从 GitHub 直接安装（推荐）

仓库：<https://github.com/Loading51/dsh-task-notify>

把下面这句话发给你的 DSH，让它从 GitHub 安装并启用：

> 请通过插件管理工具从 GitHub 安装并启用 DSH 插件 `github:Loading51/dsh-task-notify`。它叫 dsh-task-notify，是 Windows 任务完成桌面通知插件。安装后请确认已启用。

DSH 会自动下载安装，不需要你手动下载文件或保留某个文件夹。

### 方式二：从本地文件夹安装（离线包）

1. 把整个 `dsh-task-notify` 文件夹放到一个以后不会移动或删除的位置，例如 `C:\Users\<你>\Documents\dsh-plugins\dsh-task-notify`。DSH 安装的是指向这个目录的链接，装好后请保留该目录。
2. 在 DSH Desktop 中打开「插件」→「添加插件」（Add plugin），选择这个 `dsh-task-notify` 文件夹，然后安装并启用「任务完成桌面通知」。
3. 也可以直接把下面这句话发给 DSH，让它代你安装：

   > 请用插件管理工具把 `C:\Users\<你>\Documents\dsh-plugins\dsh-task-notify` 作为本地 bundle 安装并启用，它叫 dsh-task-notify，是 Windows 任务完成通知插件。

装好后跑一个稍微久一点的任务，任务结束时应弹出 Windows 通知。若没有弹出，检查 Windows「设置 → 系统 → 通知」中是否允许 **DeepSeek Harness** 发通知。

## 通知长这样

```
任务完成 · 1 分 05 秒          ← 加粗标题行
巡检报告整理                    ← 会话标题（没有标题时用工作目录名）
已汇总 3 台设备的加固项…        ← 最终回答首行，自动去掉 Markdown 记号
```

- 结束原因会区分：任务完成 / 被阻止 / 出错结束 / 达到输出上限 / 被中断 / 已取消。
- 通知使用 DSH 桌面端自己的应用标识（`com.deepseek.dsh`），所以在通知中心里显示为 **DeepSeek Harness**，不会另外冒出一个 PowerShell 图标。
- 同一次会话的后续通知会替换前一条，不会越堆越多。

## 什么时候不弹

- 你在中途手动停止（`notifyOnAbort: true` 可以打开）。
- 回合耗时低于 `minDurationSeconds`（默认 0 秒，即不限制）。
- 子代理（subagent）自己的回合，除非 `subagents: true`。
- DSH 没有在运行，或系统关掉了该应用的通知（Windows 设置 → 系统 → 通知）。

## 配置

改当前 Desktop profile 的 `cordis.yml`（`%USERPROFILE%\.dsh\profiles\desktop\cordis.yml`）里这个插件条目的 `config`，也可以直接把要改的值告诉你的 DSH。手写 YAML 时数字和布尔值写成字符串（如 `"300"`、`"false"`）也能识别：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `appId` | `com.deepseek.dsh` | 通知使用的 AppUserModelID；换了会自动出现在通知中心对应应用下 |
| `minDurationSeconds` | `0` | 只有耗时不少于该秒数的回合才通知，过滤掉一问一答的短回合 |
| `notifyOnAbort` | `false` | 手动停止也通知 |
| `notifyOnError` | `true` | 出错结束也通知 |
| `notifyOnMaxTokens` | `true` | 达到输出上限也通知 |
| `subagents` | `false` | 子代理回合也通知 |
| `sound` | `true` | 播放系统提示音 |
| `showAnswerPreview` | `true` | 在通知里显示最终回答首行 |
| `previewLength` | `120` | 摘要最多字符数（20–400） |

## 实现

Host 插件，只监听会话事件，不碰 UI、不常驻后台进程：

1. `turn/start` 记下开始时间；`assistant/message` 记下该轮最后一段回答文本；
2. `turn/end` 读取 `event.data.reason.kind` 与耗时，过滤后拼出 3 行文本；
3. 把文本写成 `%TEMP%` 下的临时 JSON，用隐藏窗口启动
   `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File toast.ps1 <payload>`；
4. `toast.ps1` 读完即删临时文件，用 WinRT `ToastNotificationManager` + `ToastGeneric` 模板弹出通知，`Tag` 用会话 id 去重、`Group` 固定为 `dsh-task-notify`。

整个通知在独立进程里完成，DSH 主进程不加载 WinRT，也不受通知弹窗耗时影响。

## 要求与边界

- 仅 Windows 10/11（插件在其它平台会自动静默待命）。
- 依赖系统自带的 Windows PowerShell 5.1 与 WinRT 通知 API，无需安装任何依赖。
- 只在 DSH 宿主运行时发送通知；如果 DSH 已经退出，任务不会继续跑，也就没有通知。
- 若 `%TEMP%` 不可写或 PowerShell 被策略完全禁用，通知会失败并在 DSH 日志里留下一条警告，任务本身不受影响。
