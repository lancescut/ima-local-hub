# ImaLocalHub

**让 ima 知识库使用你自己的大模型（本机 / 局域网）—— 一键安装，永久地址，自动维护。**

```
ima/腾讯后端 ──HTTPS──▶ 公网入口 ──▶ ImaLocalHub 代理(鉴权/协议翻译/工具调用) ──▶ Ollama / 局域网模型
```

## 它解决什么问题

ima 的「自定义模型」接口地址由**腾讯服务器**调用，本机 `127.0.0.1` / 局域网地址它够不着。
ImaLocalHub 把你的模型通过安全隧道发布到公网，并处理好 ima 的全部协议细节：

- ✅ **校验探测秒回**——绕开保存模型时的 30 秒超时（仅适用于从 1.0.4 迁移且未编辑过的模型；1.1.0 新增或编辑过的模型会把短对话真实转发给上游）
- ✅ **OpenAI ↔ Ollama 协议翻译**（含 function calling 工具调用双向转换、关闭思考模式提速）
- ✅ **知识库问答可用**——ima 的 `mcp_knowledge_search` 等工具调用原样透传
- ✅ **SSE 流式保活**——长预填充不再被中间层掐断
- ✅ **公网入口**：Tailscale Funnel（推荐，支持流式）+ 可选 Cloudflare Quick Tunnel（仅非流式测试，默认关闭）
- ✅ **自动维护**：入口健康巡检、进程自动拉起、Cloudflare 地址变更自动检测+提醒
- ✅ **安全**：本机服务仅监听回环；隧道提供公网访问；两个入口使用独立端口和密钥；鉴权前置、失败日志合并、4MB 请求上限

## 安装（Windows）

### 1.1.0：内网 URL＋模型 ID 与紧凑界面

窗口首次使用紧凑布局时约为 920×680，按屏幕工作区缩小；之后由独立应用配置记住用户调整的大小与位置。页面分为「概览」「模型服务」「ima 接入」「设置」，内容随窗口宽度展开。

在「模型服务 → 添加模型」中填写显示名称、内网 URL、内网模型 ID，以及可选的上游 API Key。例如 URL 为 `http://192.168.1.50:8000/v1/chat/completions`，模型 ID 为 `my-model-01`。仅填主机地址或 `/v1` 时会补全标准聊天路径，页面显示实际请求地址；自定义完整路径保持不变。支持 OpenAI Chat Completions 兼容接口，模型服务不必提供 `/v1/models` 或支持浏览器跨域；也可添加本机 Ollama 模型。

每条配置可独立测试、保存、编辑、删除、启停、设为默认。多个地址可以使用相同内网模型 ID，但须指定不同的 **ima 模型 ID**，例如 `office-model` 和 `home-model`。进入该模型的「ima 配置」，复制公网地址、入口 Key 和 ima 模型 ID；程序会把这个 ID 转为对应的内网模型 ID，发送到指定 URL。选默认模型不会修改 ima 已填写的 ID；未知或停用 ID 会明确报错。

「测试真实对话」由本机服务直接调用所填 URL，最长 20 秒，区分网络、鉴权、路径及无效响应；它不会被旧版探测兼容响应误判为通过。新增或编辑后的模型短对话同样转发上游；未编辑的旧模型保留原有探测兼容行为。真实模型回复仍受上游服务能力和速度影响。

编辑时 Key 留空会保留原 Key，也可明确清除。HTTP 内网需勾选明文传输确认。保存模型不重新安装工具、不重建公网入口、不轮换入口密钥。从 1.0.4 升级自动导入原有模型、路由与 Key；数据保留为安装向导默认选项。

**前提**：准备本机 Ollama 模型或一个可用的远程模型后端。Tailscale / cloudflared 无需提前安装，管理页会检测并引导。

1. 运行 Windows 安装程序（内置 Node 运行时），安装后在独立 Edge 应用窗口打开管理页。需要已安装 Microsoft Edge。
2. 在「模型服务」添加或测试模型；「设置 → 连接工具」会显示已安装 / 待安装 / 待登录状态。已有工具直接复用；缺少时点击安装并确认，程序从官方来源下载、校验并安装。
3. Tailscale 安装可能弹出 Windows 管理员授权，需要用户确认。之后点击「登录 Tailscale」，打开官方登录页面完成注册或登录；无需向 ImaLocalHub 提供账号密码。cloudflared 安装到本应用目录，无需账号，也不会因安装工具自动启用公网入口。
4. 在「设置」选择入口，点击「开始配置」。若所选工具缺失，确认后依次安装；完成登录后自动继续本次配置。失败时显示原因，可重试或使用官方下载链接手动安装后「重新检测」。
5. 把配置卡中的地址、Key、模型名粘贴进 ima，点「我已填好，开始验证」，并在 ima 中确认模型实际回复。

自动安装当前支持 Windows x64 的 Tailscale / cloudflared，以及 Windows ARM64 的 Tailscale；其他平台显示官方下载入口。下载包版本和 SHA-256 固定在 `lib/prerequisite-packages.json`，Tailscale 还会验证 Windows 数字签名。网络不可达、拒绝管理员授权、要求重启均会明确提示，不会伪报成功。关闭页面后后台安装仍会继续，重新打开可查看结果；此前尚未提交的配置需再次点击「开始配置」。

从源目录安装可运行 `scripts\install.ps1`，它统一调用 `dist` 中对应版本的安装包。安装连接工具不等于安装模型，模型仍需另行准备。

**升级与重复打开（Windows 1.0.4 起）**：桌面、开始菜单及开机自启共用启动器；重复打开会唤回已有窗口，不重启服务。系统启动锁保证同一台机器只运行一个正式服务（开发模式使用独立锁）。同一浏览器配置中的重复管理页面会显示“已打开”，避免同时编辑。

新版使用固定的应用标识，并沿用已登记的安装目录；不能另选目录并排安装。安装前关闭本应用旧进程，覆盖原程序，更新同一条卸载记录和快捷方式，并清理默认目录中可确认的旧脚本安装副本。安装向导默认保留配置、密钥与日志，也可选择清空应用数据重新配置；模型文件及 Tailscale 账号不受影响。未登记的任意手动源码副本不视为安装版，不扫描或删除。

**卸载**：使用 Windows 设置 → 应用 → ImaLocalHub → 卸载；配置数据默认保留。

## 安装（macOS，beta）

```bash
bash scripts/install-mac.sh
```

## 日常使用

- 管理页：`http://127.0.0.1:18080`（安装后常驻，开机自启）
- 更改入口或模型：高级区「更改入口 / 模型」；取消 Tailscale 后保存会撤销对应公网转发，保持勾选则继续正常服务
- 远程 OpenAI 兼容后端优先填 HTTPS；远程 HTTP 需要明确确认明文风险，旧配置未经确认的远程 HTTP 转发会被拒绝
- Cloudflare 临时地址变更：顶部会自动弹提醒，复制新地址去 ima 改一次即可；用 Tailscale 入口则永远不用改
- 轮换 Key：先在配置卡选择入口，再轮换；旧 Key 立即失效，新 Key 需同步填入 ima，另一入口不受影响

## 架构与端口

| 组件 | 地址 |
|---|---|
| 单实例锁 | `127.0.0.1:18079`（开发模式为 18078） |
| 管理页 | `127.0.0.1:18080`（仅本机） |
| Tailscale 模型代理 | `127.0.0.1:18081`（仅接受 Tailscale 对应 Key） |
| Cloudflare 模型代理 | `127.0.0.1:18082`（仅接受 Cloudflare 对应 Key） |
| 公网入口 | `https://<机器名>.<尾网>.ts.net:8443`（Funnel）+ 可选 Cloudflare 隧道 |
| 安装目录 | `%LOCALAPPDATA%\Programs\ImaLocalHub`（Win）/ `~/Applications/ImaLocalHub`（Mac） |
| 配置/日志 | `%ProgramData%\ImaLocalHub`（Win）/ `~/Library/Application Support/ImaLocalHub`（Mac） |

## 测试

```bash
node test/run-all.js        # 协议、安全及首次安装引导回归（隔离环境，不修改生产配置）
node test/run-all.js --e2e  # 附加真实环境 E2E（需 hub 运行中 + Ollama + Tailscale）
node scripts/scan-secrets.js # 可达 Git 历史及当前文件的指定凭证模式扫描
node test/test-ui.cjs       # 需开发环境安装 playwright 和 Edge；隔离验证引导与重复窗口
```

构建 Windows 安装包：`powershell -File scripts\build-win.ps1`。版本号唯一来源为 `package.json`，输出 `dist\ImaLocalHub-Setup-<版本>.exe` 及同名 `.sha256`；macOS 的 dmg 由 `installer/macos/build-dmg.sh` 构建，同样生成 `.sha256`。

运行时需满足 `package.json` 的安全补丁基线（22.23.4 / 24.22.1 / 26.12.1 或对应分支后续版本）。Windows 源目录测试可使用 `installer\runtime-win\node.exe`。打包使用 `installer/runtime.json` 锁定版本与归档 SHA-256；发布流程运行隔离回归和凭证模式扫描后再打包。

## 已知边界（诚实说明）

- ima 的模型配置存于腾讯云端，最后一步粘贴无法自动化（已压缩到 3 次复制）
- Tailscale Funnel 的中继不解密内容；Cloudflare HTTP 隧道在边缘终结 TLS，内容与该入口 Key 对 Cloudflare 可见。后端若使用远程 HTTP，后半程也为明文
- 纯 CPU 跑大模型依然慢（这是硬件问题）；建议 8B 级或局域网 GPU 后端
- macOS 版为 beta（代码跨平台，未在实机全量验证）
- Quick Tunnel 官方不支持 SSE，应用会明确拒绝其流式请求（422）。若需要 Cloudflare 流式服务，须另行部署 named tunnel 并完成真实流式验证；本版本不自动配置 named tunnel
- 仅使用 Tailscale 的旧配置保留 Key；如旧版配置记录过 Cloudflare 共享入口，升级会撤销旧共享 Key，需要在 ima 中更新 Tailscale Key。Cloudflare 迁移至独立端口和新 Key，需重新确认风险并成对更新地址与 Key
- 配置损坏时停止启动并保留原文件，不再静默换 Key；请恢复备份或修复配置
- 入口健康检查从本机发起，访问自己的 ts.net 地址时可能经 Tailscale 内部网络直达，不经过 Funnel 公网中继；「本机自检通过」不能证明外网可达，最终以 ima 实际回复为准
- 1.1.0 新增或编辑过的模型不再秒回校验探测：慢模型或冷启动的 Ollama 在 ima 保存模型时仍可能超过 30 秒。建议先在本机「测试连接」预热模型，再到 ima 保存
- Windows 数据目录位于 `%ProgramData%\ImaLocalHub`，同一台电脑只支持一个 Windows 用户使用；若该目录由其他账户创建，服务会拒绝写入密钥并停止
- 安装包未做代码签名，dmg 未经 Apple 公证：Windows 首次运行可能出现 SmartScreen 提示；macOS 需在「系统设置 → 隐私与安全性」点「仍要打开」。请用发布页的 `.sha256` 核对下载文件
- 转发到 Ollama 时默认 `keep_alive: 60m`，让模型常驻以避免 ima 请求遇到冷启动；可在后端配置 `keepAlive` 中修改。远程图片地址不会被代为下载，只支持内嵌的 base64 图片
- 日志在每次启动服务前按大小滚动（超过 5MB 改名为 `.1`，保留 1 份）
- 卸载时会撤销本应用创建的 Tailscale Funnel 映射；无法撤销时会提示手动运行 `tailscale funnel --https=<端口> off`
- 安全评审的证据、范围和未验证项见 [安全评审报告](docs/安全评审报告-v1.0.1.md)
