<div align="center">

<img src="docs/images/hero-banner.png" alt="dsh-agy-acp — DeepSeek Harness × Google Antigravity ACP Bridge" width="100%" />

# dsh-agy-acp

**新一代 DeepSeek Harness (DSH) × Google Antigravity (`agy acp`) 持久长连接桥接插件**

[English](README.md) · **简体中文**

原生 Windows 支持尚不完整，建议在 Linux 上运行 DSH。使用 Windows 电脑通过浏览器或 SSH 连接 Linux 服务器不受影响。

[![npm version](https://img.shields.io/npm/v/@morsewayne/dsh-agy-acp?style=flat-square&color=38bdf8)](https://www.npmjs.com/package/@morsewayne/dsh-agy-acp)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2024-34d399?style=flat-square)](https://nodejs.org/)
[![Antigravity CLI](https://img.shields.io/badge/agy%20acp-%E2%89%A5%201.5-818cf8?style=flat-square)](#快速开始)
[![License](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](package.json)

持久 ACP JSON-RPC 2.0 长连接 · 分级反向 MCP 网关 · 原生工具卡片实时镜像 · 进程沙箱权限对齐 · 纯匿名出口合规硬熔断 · 多账号 5h/7d 配额调度

[快速开始](#快速开始) · [系统架构](#系统架构) · [控制台预览](#控制台预览) · [核心能力](#核心能力) · [权限与安全不变量](#权限与安全不变量) · [诊断与排查](#诊断与排查)

</div>

---

## 为什么选择 `dsh-agy-acp`

| 维度 | 核心亮点 |
| --- | --- |
| **零冷启动长连接** | 按 DSH 会话与权限指纹池化长驻 `agy acp` 进程；跨空闲与重启优先 `session/resume` → `session/load` → 24K 摘要重建，最大程度保留服务端 Prompt Cache。 |
| **分级反向 MCP 网关** | 内置 **7 组补充能力 + 5 组原生替换**策略、3 档快捷预设与 `dsh_discover_tools` / `dsh_call_tool` 按需元工具网关，配合 **52 KB 预算安全网**，在远低于 `agy acp` 64 KiB 上限的同时无缝复用 DSH 记忆、子代理、文档、工作流与原生审批。 |
| **原生对话工具卡片与精准缓存计量** | 注册 DSH 原生 `tool.call.toolview` 渲染器，直接以 `ReadBlock`（可点击文件/行号）、`DiffBlock`（`+N -M` 变更统计）、`TerminalBlock`（清理输出与退出码徽章）、`SearchBlock`、`WebBlock` 与任务清单呈现每一步工具调用（兼容实时与历史回放）；增量尾随 `transcript.jsonl` 精确还原每步缓存命中率与实时上下文占用。 |
| **纯匿名出口合规硬熔断** | 零第三方 IP 服务依赖，直接通过匿名 Google 端点与 Go `agy` 同源代理路由探测出口；受限地域（如 `HK` / `CN`）在本地 **零发包硬熔断**，漏网 `400` 即时拆旧连并自动切号。 |
| **多账号配额观测与 TOS 隔离** | 支持 5 小时 / 7 天双窗口配额可视化、可选配额权重调度与 ≤15% 低配额预警；命中 `TOS_VIOLATION` 即刻全模型族隔离并阻断自动故障转移，防止连锁风控。 |
| **低开销 DSH 原生控制台与安全门禁** | 后端按需监听 + 180ms SSE 合并节流 + 工具目录缓存，所有 HTTP/SSE 路由均经过 DSH WebServer 认证与所有者身份校验；前端条件挂载与浅/深色 `--dsw-alias-*` 主题原生融合。 |

---

## 系统架构

<p align="center">
  <img src="docs/images/architecture.svg" alt="dsh-agy-acp 系统架构与双向桥接全景" width="100%" />
</p>

<details>
<summary>查看核心源码模块布局</summary>

```text
src/
├── index.ts                  # 插件入口、HTTP/SSE 挂载、工具目录缓存与生命周期协调
├── acp/                      # 持久 agy acp JSON-RPC 2.0 客户端、进程树与单轮 stderr 切片
├── common/                   # 配置常量、分级 MCP 工具策略 (mcp-tool-policy.ts)、地域与共享类型
├── mcp/                      # 会话级回环 HTTP/stdio 反向 MCP 服务端与按需元工具网关
├── provider/                 # DSH LLM Provider 适配器、工具镜像聚合、Transcript 用量尾随与自动审查路由
├── runtime/                  # 会话池、session/resume 索引、出口合规围栏、多账号配额池、TOS 隔离与 /agy-acp doctor
├── transport/                # SSE 广播节流器与受 DSH 访问门禁保护的控制台 REST API
└── client/                   # DSH Web 控制台 UI（会话与用量 / 账号与配额 / 桥接配置与 MCP 策略面板）
```

</details>

---

## 控制台预览

插件深度集成至 DSH Web 顶栏状态胶囊与设置面板，完整适配浅色 / 深色主题（`--dsw-alias-*`）。

### 1. 会话与用量监控
实时呈现活跃会话数、可恢复索引、反向 MCP 调用统计、累计输入/输出/缓存命中率、协商能力胶囊，以及每个会话的实际恢复方式（`session/resume` / `session/load` / 新建）、MCP 传输通道与上下文占用进度。

<p align="center">
  <img src="docs/images/console-sessions.png" alt="Antigravity ACP 控制台 — 会话与用量" width="92%" />
</p>

### 2. 多账号池、出口合规与 5h/7d 配额观测
支持一键检测全部启用账号的代理出口合规状态，展示 5 小时 / 7 天双列可视化配额进度条、≤15% 低配额提醒、冷却倒计时与 TOS 隔离手动解除。

<p align="center">
  <img src="docs/images/console-accounts.png" alt="Antigravity ACP 控制台 — 账号与配额" width="92%" />
</p>

### 3. 桥接配置、自动审查路由与反向 MCP 分级策略
高频设置与高级运维项分层组织：支持默认模型/推理强度配置、跨 Provider 自动审查转发、**省 Token 平衡 / 深度 DSH 接管 / 最小补充**一键预设、实时 **52 KB 字节预算仪表**、12 组三段式策略分段器、受控展开逐工具精细覆写，以及防误操作的底部 Sticky 保存栏。

**Git 提交缺少作者信息，或推送时再次要求登录？** 托管账号的原生终端使用 `~/.dsh/agy-acp/accounts/<id>` 作为 `HOME`。插件默认开启「会话级反向 MCP 桥接」，终端命令优先使用 DSH 的 `bash`。如果会话仍使用原生终端，请检查桥接是否开启，以及「终端命令与后台任务」是否设为「DSH 替代」。修改后保存并新开对话，或重置当前连接。可先运行 `git var GIT_AUTHOR_IDENT` 检查实际作者。远程部署时，以 DSH 服务用户可用的 Git 配置和认证方式为准。

<p align="center">
  <img src="docs/images/console-mcp-config.png" alt="Antigravity ACP 控制台 — 桥接配置与反向 MCP 策略" width="92%" />
</p>

---

## 快速开始

本分支适配 DSH **0.2.3-alpha.4**。ACP 仅在本机执行。使用 AGY 前请将远程会话切回本机。切换工作目录或主机会关闭旧 ACP 会话并撤销待决审批。Code Mode 只公开 `run_code`，桥接器从当前步骤的 `tools:sdk` 段读取可用工具名，参数类型以该段的 TypeScript 声明为准，嵌套调用由 DSH 校验。

### 环境要求
- **Node.js `>= 24`**
- Antigravity CLI（**`agy >= 1.5`**）—— 如尚未安装，可在 DSH Web 打开 **Antigravity ACP** 控制台，使用内置的 **「一键环境检查与安装 `agy`」**（支持可选代理）来安装 CLI。个人号可在网页发起 Google 授权；企业号需在 DSH 所在机器的终端完成登录。
- **至少配置一个显式账号** —— 插件**不会**自动生成并借用本机终端 `agy` 登录态的 `default` 账号。首次使用前，请在 **Antigravity ACP → 账号与配额** 中添加个人号或企业号（或在宿主配置中显式声明 `accounts`）。

### 从 npm 安装

```bash
dsh plugin --profile web add @morsewayne/dsh-agy-acp --registry=https://registry.npmjs.org
```

### 本地源码联调

先执行构建，再通过 DSH 插件管理器直接安装本项目目录（无需手动打包 `.tgz`）：

```bash
pnpm install
pnpm run verify
npm run build
# 打开 DSH Web → 插件管理 → 安装本地项目目录
```

启动或重启 `dsh web` 后，先在 **Antigravity ACP → 账号与配额** 添加账号（若未通过宿主 `accounts` 配置），再在任意聊天框输入：
- `/agy-acp`（或 `/agy-acp status`）：查看活跃连接、恢复索引、反向 MCP 统计、出口合规与 Token 概览
- `/agy-acp doctor`：执行 5 步只读、沙箱隔离且自动脱敏的环境自检

---

## 核心能力

### 1. 持久 `agy acp` 长连接与会话原生连续性
- **会话池化与实时协议同步**（`src/acp/`、`src/runtime/session-pool.ts`）：按 DSH 会话与权限指纹复用长驻子进程，实时消费 `config_option_update` 与 `session_info_update`，支持 `AbortSignal` 毫秒级 `session/cancel`。
- **三级无感恢复**（`src/runtime/session-index.ts`）：轻量索引原子持久化于 `~/.dsh/agy-acp/sessions.json`（`0600` 权限，上限 200 条、7 天过期，**绝不落盘对话正文或凭据**）。空闲回收或 DSH 重启后按能力协商依次尝试 `session/resume` → `session/load`（保留元数据而不重放历史）→ `session/new` + 24K 预算 `<prior_conversation_digest>`。
- **跨 Provider 自动审查路由**：通过 `autoReviewProvider` / `autoReviewModel` / `autoReviewEffort` 可将 DSH 的 `purpose: 'auto-review'` 请求直连转发到任意已注册 DSH Provider（零 `agy acp` 冷启动），或在指定 Antigravity 模型上以自动最低推理档位执行；所有辅助调用均运行在独立只读沙箱中，不污染主会话池。

### 2. 分级反向 MCP 网关与原生委托
- **紧凑常驻 + 按需发现**（`src/common/mcp-tool-policy.ts`、`src/mcp/server.ts`）：
  - **7 组补充能力**：核心记忆（`memory_core`）与交付技能（`delivery_skills`）默认常驻直出；文档办公、目标工作流、记忆管理、图像系统等低频扩展默认按需加载。
  - **5 组原生替换**：子代理和终端任务默认优先使用 DSH。联网搜索、文件读写和计划定时默认使用 `agy` 原生工具。
  - **元工具网关 & 52 KB 安全网**：低频工具通过 `dsh_discover_tools` + `dsh_call_tool` 按需查询完整 schema 与执行调用，复用 DSH 原生审批卡片并在等待审批期间自动暂停 ACP 空闲超时；若自定义常驻配置超限，52 KB 预算安全网会自动降级兜底并告警。
- **回环传输与代理免疫**：优先使用原生回环 HTTP MCP（`127.0.0.1` + 会话级 Bearer 鉴权，旧版自动回退 stdio），不污染全局 `~/.gemini/config/mcp_config.json`；内置代理环境变量免疫、`NO_PROXY` 回环加固、单调用超时中止（`-32001`）与单会话并发上限（`-32005`）。

### 3. 原生对话工具卡片渲染与精准缓存计量
- **压缩对齐重开与摘要置顶保底**：当 DSH 写入新的 `compact-checkpoint`（自动压缩或手动 `/compact`）时，正在进行中的多步工具回合会安全收尾，下一轮新请求会自动关闭旧底层 ACP 会话并重开轻装新会话（重启后也不会误恢复压缩前的旧绑定）。重开与换号交接简报会为最新压缩摘要预留顶部保护配额（最高 12,000 字符），避免被尾部工具日志挤掉。
- **可回查的读取与命令摘录**：标准 AGY 会话中，本策略不动最近 20 条成功的原生 `read_file` 读取，以及独立计数的最近 12 条 AGY 发起的 `bash` / `run_command` 终端输出。更早、超过 2,048 字符的纯文本回执可变成首尾摘录（读取留 768/256、命令留 512/512）。用 `agy_read_history` 和摘录所给的序号，能分页取回**生成这条摘录前模型可见的那一版**，不重新读文件也不重跑命令。若 DSH 已经按默认规则裁掉中间部分，再次摘录后也只能取回 DSH 保留的首尾版，不能越过它取回中间内容。无法验证的替换、失败回执一律跳过。
  - 只有宿主支持且本会话的反向 MCP 桥已提供回查工具时才新增摘录。回查不能指定其他会话；关闭该工具会停止新增摘录，不会还原已有摘录。
- **DSH 原生 `tool.call.toolview` 渲染**（`src/provider/mirror-tool.ts`、`src/client/mirror-tool-view.ts`）：工具进入 `in_progress` 即并发推送状态更新，直接复用 DSH Web 原生组件将 `agy_acp_tool` 渲染为可读的步级卡片（含 Read 可点击文件行号、Edit/Write 的 `+N -M` 差异块、Terminal 退出码徽章、Grep/Glob 搜索、Web 检索抓取与 `update_steps` 清单），同时支持实时流与历史会话回放。
- **Transcript 步级用量归因**：直接增量尾随账号目录下的 `transcript.jsonl`（`PLANNER_RESPONSE` 记录），在每个工具边界准确上报实时上下文压力与真实缓存命中率；无 transcript 时平滑回退到按比例缩放的占用估算。

### 4. 纯匿名出口合规探测与防风控熔断（GeoFence Guard）
- **零第三方依赖纯匿名探测**（`src/runtime/egress-guard.ts`）：直接探测 `HEAD https://aistudio.google.com/` 与匿名 `POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`，不发送任何凭据，严格对齐 Go `agy` 的代理路由规则（`NO_PROXY` → `HTTPS_PROXY` → `ALL_PROXY` → `HTTP_PROXY`），原生支持 HTTP `CONNECT`、SOCKS5/SOCKS5H（`ATYP=0x03` 远端解析防 DNS 泄露）及直连/TUN，完美适配 Clash Verge 等分流代理。
- **控制台 → 配置 → 本地地域检查**：默认开启（`block`），也可选严格检查（`strict`）或仅告警（`warn`）。关闭并保存（`off`）后，对话、辅助请求、模型目录及配额查询均跳过自动出口预检；上游明确拒绝地域时仍会报错，但不会因此锁账号 60 秒。账号页的「检测出口」仍可手动使用，不会重新打开开关。配额冷却与账号风控隔离不受影响。

### 5. 多账号配额池、面板内引导登录与 TOS 隔离
- **自动轮换时看所有可用账号的模型**：模型目录按账号分别缓存，菜单合并同名模型和推理档位。例如 A 只有 Hydrogen，B 有 Hydrogen 和 Neon，自动轮换时两个模型都能选，Neon 请求只走支持它的账号。选定单个账号后，菜单只显示该账号的目录。
- **控制台一键 OAuth 加号与隔离多账号管理**（`src/runtime/account-store.ts`、`src/runtime/account-login.ts`）：在「账号与配额」页点击 **「+ 添加个人号」** 即可直接弹出 Google OAuth 授权页，无需预先手填账号名称或 ID；粘回授权码完成登录后自动识别 Google 邮箱并命名，原子落盘至 `~/.dsh/agy-acp/accounts.json`（`0600` 权限）与独立隔离目录 `~/.dsh/agy-acp/accounts/<id>` 并即时热生效（中途取消自动清理临时目录、不留空壳）。随时支持展开设置专属代理、改名、启停或删除。
- **添加或重新登录企业号（GCP 项目）**：企业号网页交互向导已停用。在账号面板获取隔离登录命令，在 **DSH 所在机器**的终端执行（远程部署才需要 SSH）。在自己的浏览器打开这次终端显示的 Google 链接，把新授权码粘回同一终端，完成企业订阅或项目选择；然后回面板点「刷新接管」。只有企业身份和可用模型通过核验，账号才会标为已验证。不需要重登已在使用的企业号。
- **Windows 兼容范围看宿主，不看浏览器**：Windows 电脑可以使用 Linux 服务器上的面板，并通过 SSH 在该服务器执行命令。DSH 若直接运行在 Windows 上，目前不支持企业号终端登录（不提供 PowerShell / CMD 命令）。个人号面板走 `agy acp --login`，有 `agy.exe` 查找和 Windows 账号目录适配，但尚未验证原生 Windows 上完整的 Google 授权、账号保存及模型调用；此外，当前 DSH 的原生 Windows 沙箱只提供部分隔离，而插件要求完整隔离：只读模型目录探测和受限权限的对话会被拒绝。建议把 DSH 运行在 Linux，不要为此放宽权限。
- **显式账号要求与升级说明**：插件已移除自动生成并借用本机终端/钥匙串登录态的 `default` 账号；首次启用必须在面板添加账号或通过宿主配置声明 `accounts`。已有的托管账号与手动配置的宿主账号（含显式配置的宿主 `default` 账号）均会保留，历史用量与会话记录也不改绑。使用自动回退策略的规则仍可借用其他可用账号；指向已移除自动 `default` 的严格规则（`strict`）须在面板重新选择目标账号，不会被改成自动。
- **一键环境检查与官方 `agy` 安装/升级**（`src/runtime/env-setup.ts`、`src/runtime/doctor.ts`）：控制台顶部自动检测 `agy` 安装状态，支持一键执行 5 项只读环境自检与官方源一键安装/升级（支持填可选代理地址），装完热生效无需重启 DSH。
- **独立凭据槽与配额权重调度**（`src/runtime/account-pool.ts`、`src/runtime/account-quota.ts`）：非阻塞异步凭据槽租约，支持直连上游配额接口 + 只读 CLI 兜底，开启「配额感知调度」后优先分配高余量账号。
- **隐藏异常与 TOS 保护**：通过只读 SQLite 轨迹步骤识别伪装成 `end_turn` 的上游错误（`400` / `429` / `TOS_VIOLATION` / `INVALID_THINKING_SIGNATURE`）。命中 `TOS_VIOLATION` 时以最高优先级隔离全模型族并阻断自动故障转移，避免牵连池内其他账号。

---

## 权限与安全不变量

权限策略始终归属发起请求的 DSH 会话（旧 `permissionMode` 已废弃，HTTP 接口不可覆盖会话权限）：

| DSH 主会话权限 | `agy acp` 执行边界与审批策略 |
| --- | --- |
| **仅可查看** | 进程启动即进入 DSH 只读文件沙箱；仅放行读/搜索类回调，修改、命令和未知请求一律拒绝。 |
| **工作区内修改** | 运行在会话级 `full` 工作区进程沙箱内。经路径归一化与 `realpathSync` 防软链逃逸校验的工作区编辑/删除/移动及常规终端命令智能放行；命中高危命令护栏（提权、危险删除、`git push`/`reset --hard`/`clean -f`、远端脚本、外网上传、凭据读取、发包/部署等）、超长/未知命令或越界路径时升级交由 DSH 人工审批。 |
| **自动审查** | CLI 与账号支持原生 `auto` 时启用之，仍上报的请求交由 DSH；不支持时严格使用 `default` 交由 DSH 审批，绝不静默降级为自动同意。 |
| **完全权限** | 不附加文件沙箱，但保留 ACP 权限回调通道，仅单次放行当次操作，绝不写入 `always allow`。 |

> **强沙箱与访问门禁不变量**：
> - 所有受限模式调用（模型目录探测、辅助调用、配额查询、`/agy-acp doctor`）要求宿主 `sandbox.confine` 返回 `enforcement === 'full'`；不满足时直接拒绝启动，绝不无沙箱降级执行。
> - 所有 `/plugins/agy-acp/*` HTTP 与 SSE 路由均向 DSH WebServer 声明 `auth: required`，并校验已认证访问者的所有者身份，同时要求所有 `POST` 请求使用 `application/json` 且响应声明 `Cache-Control: no-store`。

---

## 诊断与排查

### 控制台与运行时说明
- **配置与账号持久化**：控制台白名单配置原子写入 `~/.dsh/agy-acp/config.json`（`0600`），支持一键「放弃修改」与二次确认「恢复默认」；控制台托管的多账号单独原子写入 `~/.dsh/agy-acp/accounts.json`（`0600`），隔离目录严格限定于 `~/.dsh/agy-acp/accounts/<id>`，宿主配置里定义的 `accounts` 与 `credentialSlotDir` 仍保持只读。
- **超时语义**：`requestTimeoutMs` 对 `session/prompt` 表示**活跃空闲超时**而非整轮硬上限；有效模型输出与工具进展会重置计时，等待人工审批、长耗时反向 MCP 工具与主动取消均有独立生命周期处理。
- **配额与隔离边界**：仅针对明确归属隔离账号且未过期的文件凭据尝试直连配额 API（不续签 OAuth、不读取机器默认共享令牌）；`3P` 为共享额度，满额滚动窗口的占位时间不会被误判为真实倒计时。插件仅清理可核实归属的私有临时目录，不触碰真实 HOME 中的共享会话数据库或规则目录。
- **异常自愈**：若检测到已损坏的 `thinking` 签名，插件会自动作废对应会话索引并在下轮以摘要重建，不会盲目重跑已执行过的工具；SSE 断连时控制台会明确提示当前展示的是最后快照。

---

## 开发、验证与发布

```bash
# 安装依赖
pnpm install

# 全量校验：架构依赖检查 + TypeScript 类型检查 + tsdown 构建 + 全套单元测试
pnpm run verify
```

在准备发布的 `main` 分支执行以下命令，GitHub Actions 将自动校验标签、运行 `pnpm run verify` 并发布至 npm：

```bash
npm version patch   # 或 minor / major
git push --atomic origin main "v$(node -p "require('./package.json').version")"
```

## License

[MIT](package.json) · Third-party notices in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
