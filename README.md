# PI Agent Web IDE

Browser-based IDE with a coding agent (PI) on the left and a live WebContainer preview on the right.

## 界面语言与字体

平台界面支持简体中文和英文。登录页、工作区列表和编辑器都提供「中文 / English」切换；
用户选择保存在浏览器 localStorage（key `sxym-locale`），默认简体中文。网址、登录回调和
API 路径不随语言变化，也没有按语言索引的独立地址。

只翻译平台自身文案：首页、工作区、聊天、编辑器、预览及登录提示支持双语；用户项目内容、
代码、文件名、AI 回复、终端进程输出和预览应用保持原样。切换语言不会刷新页面或重建
WebContainer、Agent 会话；Monaco 编辑器的内置界面语言在首次加载后保持，下次刷新页面生效。

国际化实现位于 `app/lib/i18n/`：`zhCN`（`messages.ts`）是基准字典，其类型是所有语言
字典的契约；新增或修改文案时必须同时更新 `en.ts`，文案用函数或参数插值，不拼接句子片段。
服务端错误在 `app/lib/i18n/api-messages.ts` 维护稳定的 `messageKey` 与安全参数。

首页展示商业咨询 QQ 群号 `1135649093` 和微信号 `HyperDevOps`。可通过服务端环境变量
`COMMERCIAL_QQ_GROUP_URL` 配置 `https://qm.qq.com/…` 或 `https://jq.qq.com/…` 的官方入群链接；
未配置或地址不合法时仅显示群号和微信号，不生成虚假链接。Kubernetes 部署需要把该变量加入 Deployment。

字体统一在 `app/globals.css` 的 `:root` 中配置：
- `--font-chinese-ui`：中文界面字体，优先使用系统已安装的苹方、微软雅黑等。
- `--font-code`：代码与终端的等宽字体及中文回退字体。

不下载远程中文字体。Monaco 编辑器的官方中文语言包和相关资源由
`scripts/prepare-monaco.mjs` 从本机依赖复制到 `public/monaco`，随 `dev` / `build`
自动准备，按需从本站加载，不使用 CDN。生成目录已忽略；若其中混入手动修改或陌生文件，
脚本会拒绝覆盖，请先检查内容，不要直接删除。

## WebContainer 依赖安装

WebContainer 启动 shell、依赖安装和开发服务器进程时，通过进程环境变量
`npm_config_registry=https://registry.npmmirror.com/` 设置 npm 和 pnpm 的默认仓库；
这些进程启动的子进程也会继承该设置。不修改宿主机或工作区的 `.npmrc` 和锁文件。
scoped 仓库、锁文件中固定的下载地址或另行启动的进程可能仍使用其他来源；该设置
也不改变 StackBlitz 托管的 WebContainer 运行时。

## 项目部署设置（发布功能开发中）

工作区的「设置」可保存服务器和项目配置：工作区显示名称可自定义，应用名称取用户
填写的网站域名第一段；所有环境变量统一按公开值处理，不要填写密码或令牌。服务器
设置提供 15 分钟有效的设置命令：服务器所有者在 Ubuntu 22.04、24.04 或 26.04
（x86_64/ARM64）的交互式终端执行命令。支持以所配置的 SSH 用户执行，或以 root/sudo
执行；公钥始终写入所配置账号的 `authorized_keys`。同一脚本在尚未安装时下载并安装 Dokku v0.38.34，检查
`dokku version`，将同一公钥添加为 Dokku admin，并以 SSH 用户检查 `docker info`。需要
curl、wget、联网和 sudo 权限。脚本会启动现有的 SSH 服务或套接字；如 SSH 未安装则安装，
并在 UFW 已启用时添加 22/tcp 规则。若现有配置未监听 22 端口，脚本会停止而不覆盖自定义
配置；云安全组、其他防火墙和 NAT 仍须另行配置。已有 Dokku 不会升级；相同管理密钥可
重复设置，名称或密钥冲突时不会覆盖现有密钥。

首次设置时，脚本通过 HTTPS 提交本机配置的 SSH 主机密钥指纹。平台仅在连接的服务器
出示匹配的密钥且 SSH 认证成功后记录身份；服务器身份变化时会拒绝连接，不会自动信任。
用户必须通过可信方式在目标服务器运行命令并妥善保管短期 URL：持有 URL 者可能冒充目标
服务器。URL 15 分钟后失效；`curl | sudo sh` 下载失败时 curl 会显示错误，但管道退出码可能仍为
零。完成后请再次点击「检查服务器」；该检查不代表网站已发布或应用正常。

安全的远端旧密钥撤销尚未实现，因此平台暂时拒绝重置密钥，不会声称旧授权已删除。
服务器删除不会撤销远端密钥；私钥不会返回浏览器。检查拒绝内网、回环和云元数据等不安全
地址；仍需管理员配置独立的出站网络策略。

**SSH 私钥和项目环境变量值以明文存储在 MySQL 中**；有权限的数据库用户可以通过
SQL 读取。启用前管理员必须核实数据库及其备份的静态加密、访问控制和传输安全；本项目
不保证这些保护已配置或生效。公钥泄露本身不能用于登录；私钥泄露可能让攻击者取得该
SSH 账号和 Dokku 的权限，root、sudo 或 Docker 权限可能导致服务器完全失陷。应限制数据库、
备份和服务器的访问，并考虑使用独立低权限账号、受限网络和密钥管理服务。

若怀疑私钥泄露，应立即限制访问并保留可信的服务器登录方式，在 SSH 和 Dokku 中分别
核对并撤销旧公钥，再设置和验证新密钥，检查服务器及可能暴露的其他凭据。平台内重置或
删除服务器不会撤销远端授权，也不会自动清理备份中的旧私钥。安装脚本下载的 Dokku 引导
脚本来自可变地址，目前没有校验其内容的签名或校验和。

目前只面向 Node.js 项目，网站设置不再要求选择应用模式。未来申请 Let's Encrypt 证书
时统一使用 `devops@vibe-coding.host` 作为联系人，该邮箱必须由平台管理员管理；证书签发
仍需验证网站域名，HTTP-01 验证还需要公网可访问的 80 端口。历史记录中的旧模式和邮箱
在保存设置前不会被批量改写。

**目前尚未实现**自动服务器初始化、工作区快照打包、腾讯云 COS、Dokku 发布或 SSL 申请；
界面不会提供虚假的发布按钮。详细方案和待确认条件见
`.data/dokku-deployment-requirements.md`。

### 部署设置迁移切换

启用设置保存前需应用 Prisma 迁移。若已有旧版部署设置，管理员应在获得明确授权后：

1. 停止所有旧版写入者，并保持停止直到迁移完成；核实目标数据库和迁移状态。
2. 确认旧表 `server_secrets` 和 `deployment_secrets` 均为空；若表不存在，先核实该
   数据库确实没有旧版部署数据。任一表非空、无法确认或存在异常时立即中止，保留数据并
   单独制定恢复方案；不要删除或丢弃记录以强行继续。
3. 在受控的维护窗口按已核实的迁移状态应用 Prisma 迁移，再确认架构和应用状态后恢复
   写入。迁移依赖 MySQL 8.0.16 及以上的强制检查约束。MySQL DDL 可能部分应用：失败时
   先检查实际表结构（包括可能遗留的 `_deployment_plaintext_preflight` 表）和 Prisma
   迁移记录并确定恢复方案，不要盲目重试或直接标记迁移成功。

数据库和备份、旧秘密恢复以及任何实际生产操作均须另行明确授权；上述步骤不是已执行的操作。

## 将本地密钥写入 Kubernetes

先准备好项目 `.env.local` 中的 `PI_LITELLM_BASE_URL`、`PI_LITELLM_API_KEY`、
`AUTH_CLIENT_SECRET`、`AUTH_SESSION_KEY` 四个变量，再执行：

```bash
# 只做服务端校验，不写入 Secret
node scripts/sync-k8s-secret.mjs --context default --dry-run
# 首次创建 agents/webcontainer-env
node scripts/sync-k8s-secret.mjs --context default
# 后续仅更新这四个变量，保留 Secret 内的其他字段
node scripts/sync-k8s-secret.mjs --context default --update
```

脚本使用 Node.js 22 的环境文件解析能力，仅读取指定文件中的白名单变量，
不会继承同名进程环境变量、上传整个 `.env.local`、打印密钥值或生成含密钥的 YAML。
默认使用当前 context，可显式指定 `--context`、`--namespace`、`--name`、`--env-file`。
目标 Secret 已存在时，必须显式传入 `--update`；更新采用带 resourceVersion 的合并补丁。
macOS / Linux 环境需要事先安装并配置 kubectl。请先确认 context 是预期集群。

首次缺少 Secret 的 Pod 会在创建 Secret 后自动重试启动。更新已有运行中 Pod 的环境变量后，
需要手动重启并等待就绪：

```bash
kubectl -n agents rollout restart deployment/webcontainer
kubectl -n agents rollout status deployment/webcontainer
```

仅在本机访问集群 Service：先确认并停止占用本机 3000 端口的应用，不要关闭整个 Docker 服务。

```bash
kubectl -n agents port-forward --address localhost svc/webcontainer 3000:3000
# 打开 http://localhost:3000/（同时监听 IPv4 和 IPv6 回环地址）
```

保持端口转发进程运行。它不会创建公网入口，也不会改变生产环境的 Authing HTTPS 回调。

## Authing single sign-on

The app uses OIDC authorization code + PKCE S256, state and nonce. ID tokens
are validated against the issuer's JWKS with **RS256**. Configure this signing
algorithm in the Authing application. Access tokens and client secrets remain
server-side; the encrypted ID token is used only as the standard `id_token_hint`
when redirecting to Authing logout. No tokens are stored in browser localStorage.
Browser sessions use Secure, HttpOnly, SameSite=Lax cookies. Sessions are
revocable, persist in MySQL, and expire at the earlier of eight hours or ID-token
expiry. Refresh tokens are not requested; sign in again after expiry.

Configure these exact URLs in Authing:

| Setting | URL |
| --- | --- |
| Login callback | `https://vibe-coding.host/auth/callback` |
| Logout callback | `https://vibe-coding.host/` |
| Login initiation | `https://vibe-coding.host/auth/login` |

Set `AUTH_ORIGIN`, `AUTH_ISSUER`, and `AUTH_CLIENT_ID` as shown in `.env.example`.
Set `AUTH_CLIENT_SECRET` and `AUTH_SESSION_KEY` only in the server environment
(or the existing `agents/webcontainer-env` Kubernetes Secret). Generate the latter
with `openssl rand -hex 32`. Never bake secrets into Docker build arguments or
client bundles. Rotate any secret disclosed in chat or logs. Keep the session key
stable across restarts; changing it prevents provider logout for old sessions.

The registered HTTPS origin must reach the application through a trusted ingress
or equivalent TLS endpoint. The supplied ClusterIP Service does **not** create
DNS, HTTPS ingress, certificates, or Authing application configuration. Local HTTP
port-forwarding alone cannot complete this production callback flow.

### Local SSO with the production hostname

Local development uses the same Authing SSO as production, including when
`PI_RUNTIME_MODE=local`. To test `https://vibe-coding.host` against the local
application:

1. Add `127.0.0.1 vibe-coding.host` to your hosts file. This affects only name
   resolution; it does not provide HTTPS or forward port 443.
2. Obtain a certificate and private key for `vibe-coding.host` that your browser
   trusts (for example, a locally trusted mkcert certificate). Place them at
   `.data/tls/tls.crt` and `.data/tls/tls.key`. This directory is ignored by Git
   and excluded from Docker build contexts; keep the private key restricted to
   your user. Alternatively, set `ENVOY_TLS_CERT` and `ENVOY_TLS_KEY` to absolute
   paths outside the repository. The files are mounted read-only, and Docker Compose
   will fail if they are missing.
3. Set `AUTH_ORIGIN=https://vibe-coding.host`, `AUTH_CLIENT_SECRET`, and
   `AUTH_SESSION_KEY` in `.env.local`, and ensure the Authing URLs above are
   registered. Set `PI_RUNTIME_MODE=local`, run `pnpm dev`, and keep it running.
   The Next.js development server binds to `127.0.0.1:3000`.
4. Start Envoy with Docker Desktop:

   ```bash
   docker compose -f deploy/compose.envoy.yaml up -d
   # Open https://vibe-coding.host
   # When finished:
   docker compose -f deploy/compose.envoy.yaml down
   ```

   Envoy listens on `127.0.0.1:443` and forwards to the host's port 3000. It
   preserves the Host and HTTPS scheme, supports WebSocket upgrades, and keeps
   event streams open. Port 443 must be free before starting. For a proxy-only
   connectivity test, set `ENVOY_HTTPS_PORT` to an unused port; the alternate
   origin is not the registered Authing callback and will not complete SSO.
   Restart Envoy after replacing the certificate or key.

   If Envoy cannot reach the app, check that Docker Desktop can reach the
   loopback-only Next.js server using `host.docker.internal`:

   ```bash
   docker run --rm curlimages/curl:latest --noproxy '*' --connect-timeout 5 http://host.docker.internal:3000/api/healthz
   ```

   Host-loopback reachability can vary by Docker setup. Do not rebind the local
   development server to a public interface as a workaround.

The hosts entry redirects this hostname away from production; remove it after
local testing. Use a separate browser profile: local and production share an
origin and therefore cookies, and SSO logout may affect the production session.
Do not expose the proxy or development server to the network: the local agent can
execute commands on this host. Workspaces created by the former local administrator
remain in the database but are not automatically assigned to an Authing user.

For local HTTP debugging of a production container, `AUTH_ALLOW_HTTP_LOCALHOST`
is an explicit opt-in; the supplied production deployment leaves it disabled and
uses HTTPS. Remote HTTP remains rejected.

Every workspace API checks the signed-in owner before filesystem or agent
operations. Missing sessions return JSON 401, and non-owned workspaces return 404.
Mutation requests require an Origin matching `AUTH_ORIGIN`. Project IDs are never
recycled, even after deletion, so a new owner cannot inherit an old agent session
or CR. Health checks remain public. The unused `/api/chat` CLI endpoint returns 410 for owned workspaces:
running arbitrary coding commands inside the web server would expose server
credentials and other users' files. Use per-workspace PiWorker RPC instead.
Snapshots are served only through authenticated APIs; `/snapshots/*` is blocked.

### MySQL and Prisma

Application metadata and authentication queries use Prisma's MySQL connector
against the MySQL 8.0 database selected by `DATABASE_URL`
(`mysql://user:pass@host:3306/dbname`). Workspace files live on the per-workspace
agent volumes, not in the database. `pnpm dev` and `pnpm build` generate Prisma
Client automatically.

The schema is managed by Prisma Migrate (`prisma/migrations/`); apply it with
`npx prisma migrate deploy` before starting the app against a new database. For
local development, `deploy/local/compose.envoy.yaml` provides a MySQL 8.0
container matching the default `DATABASE_URL` in `.env.example`. Keep
`AUTH_SESSION_KEY` unchanged across the migration to preserve existing encrypted
sessions.

### Existing project ownership

Migration preserves existing rows and files but leaves historical projects
unowned and invisible. Never automatically assign them to the first login.
After the intended owner has logged in, stop the app, back up the MySQL database,
and assign only explicitly selected projects using the user's verified **issuer
and subject**, not an email address. For example, in a MySQL administration
session, using bound parameters rather than interpolated user input:

```sql
SELECT id, issuer, subject, name FROM auth_users;
SELECT id, name FROM workspaces WHERE owner_id IS NULL;
UPDATE workspaces SET owner_id = (
  SELECT id FROM auth_users WHERE issuer = :issuer AND subject = :subject
) WHERE id = :workspace_id AND owner_id IS NULL
  AND EXISTS (SELECT 1 FROM auth_users WHERE issuer = :issuer AND subject = :subject);
```

Review the affected-row count before restarting. Session and ownership tables
live in MySQL; the database must not share storage with the workspace volumes.
Application ownership checks are not a container isolation boundary: PiWorker pods must mount only their
own workspace and must not receive the web server's credentials or privileged
Kubernetes permissions. Verify the per-workspace NFS/PVC mount isolation before
enabling agents for untrusted users; Service RPC transport alone does not provide
filesystem isolation.

### 附件及工作区大小限制

在 `.env.local`（本地）或 `deploy/deployment.yaml`（Kubernetes）中配置：

- `WORKSPACE_MAX_FILE_BYTES`：单个文件上限，默认 `10485760` 字节（10 MiB）。
- `WORKSPACE_MAX_TOTAL_BYTES`：工作区所有非忽略文件的总大小上限，默认 `52428800` 字节（50 MiB），必须不小于单文件上限。

单位均为字节，1 MiB = 1,048,576 字节；附件以原始二进制上传，不会按 UTF-8 重编码。工作区总大小也包含代码和 `.attachments/`。上传附件时会检查总上限，避免附件使工作区无法生成文件树或快照；工作区中的 agent 进程可能同时改动文件，因此应用内检查不是跨进程的存储配额。快照生成另有 100 MiB 的输出上限，调大工作区总上限时也要考虑此限制及服务内存。

应用环境变量只控制应用，不控制上游网关。`deploy/ingress.yaml` 使用 Traefik，当前清单没有设置请求体大小上限；如果 413 响应来自网关，请检查实际部署的 Traefik middleware、负载均衡器和其他前置代理，将它们的请求体上限至少设为单文件上限。修改环境变量后须重启本地服务或更新 Kubernetes Deployment，并确保浏览器加载新版前端。

### Agent 运行模式（local / prod）

项目通过显式的 `PI_RUNTIME_MODE` 只保留两种运行模式（必须配置，不自动猜测）：

- **`PI_RUNTIME_MODE=local`**（本地开发）：在服务端启动本机
  `pi --mode rpc --provider litellm`，工作目录为该工作区在本机磁盘上的目录，直接
  读写本地文件。页面提供新建和恢复上次会话图标；仅可恢复最后修改时间在过去
  24 小时内的会话，不提供历史列表。启动时自动恢复符合条件的最近一次会话，否则
  开始新会话。session 默认保存在宿主机用户的 `~/.pi/agent/sessions/` 对应 cwd
  目录，可用 `PI_LOCAL_SESSION_ROOT` 覆盖根目录。只恢复 session 头部 cwd 与当前
  工作区一致的记录，不会恢复其他项目。旧版本 session 可能被 Pi 迁移，自动恢复会
  跳过旧格式；手动恢复需确认。删除工作区不会删除宿主机上的 Pi session 文件；
  已有本机模式使用 `--no-session` 产生的聊天未曾持久化，无法追溯恢复。

  应用自动为本机 Pi 创建临时隔离配置并注册 LiteLLM provider。API key 写入 0600
  临时文件，不出现在命令行或常规环境变量中；进程退出时清理配置和密钥。
  `PI_BIN` 可指定二进制路径（默认 `pi`）。`NODE_ENV=production` 时该模式被拒绝——
  生产服务器绝不运行本地编码 CLI。

  恢复依赖 Pi 已写入的 session：首次 assistant 消息之前 Pi 可能还未创建文件；刚新建
  的空会话若重新打开，可能自动恢复之前已保存的会话。强制退出也可能丢失尚未落盘的
  消息和流式内容。断线后的未知请求不会自动重放。不要同时用独立 Pi 进程写入同一个
  工作区 session。

- **`PI_RUNTIME_MODE=prod`**（线上部署，`deploy/deployment.yaml` 已设置）：webcontainer 后端
  使用每个 PiWorker 的 `status.serviceName`，通过
  `ws://<serviceName>.<PI_NAMESPACE>.svc:8080/v1/rpc` 连接 agent，不使用 Ingress
  endpoint，也没有 endpoint 模式或 TLS 转发配置。Bearer token 认证和项目归属检查
  保持不变，token 不交给浏览器。PiWorker 的持久会话恢复尚未实现。

操作详情展示 Pi 请求的命令及参数、可验证的工作区内路径和部分数字信息；不单独展示
命令输出、文件正文、搜索工具的搜索词或修改前后的内容。命令本身可能包含搜索词、
凭据、私有路径或内嵌文件片段，展示时不会保证自动脱敏，请注意屏幕共享。本地会话
历史对该工作区的授权页面共享；详细文本按字节限长，超出会提示，控制字符显示为
转义形式。

prod 连接链路为：浏览器 → webcontainer 后端 → PiWorker ClusterIP Service → agent。
`kubectl port-forward svc/webcontainer 3000:3000` 只转发 Web UI；RPC 仍从集群内的
webcontainer Pod 发出。

当前 PiWorker operator 仍会创建 Ingress 资源；本应用不使用其 RPC 数据路径，
也不修改 operator/CRD，不删除其管理的资源。

### 离开工作区后的 agent 回收

每个工作区页面使用独立的 client lease。站内导航、刷新或关闭标签页时，页面会
尽力释放自己的 lease，不主动停止 PiWorker。最后一个页面离开后有 5 分钟空闲宽限：
期间重新进入会接回同一台云电脑；超过宽限仍无页面连接时，服务端关闭 RPC，并请求
operator 回收 PiWorker。没有确认断开的半开连接由活动超时回收。

浏览器重新进入工作区或网络恢复时，先确认租约和 Pi RPC，再订阅 SSE。存在属于该页面
或已无人连接的未完成消息时，重连会结束旧处理，不等待旧回复，也不会重发消息。仍由另一个
在线页面处理的消息不受影响。必要时只重建 Pi RPC，保留 PiWorker 和已落盘的历史及文件。
自动重连不会唤醒已经关闭的云电脑；不带保留参数的显式停止仍在最后一个页面释放后立即回收 PiWorker。

生命周期状态和操作串行化在当前单个 Node 进程内维护，部署必须保持单副本；本机制
不替代服务器进程崩溃后的持久资源回收控制器。页面请求中的 clientId 不是认证凭据，
所有接口仍检查会话、项目归属与变更 Origin。

Tests prioritize the mainline system workflow, not unit-test count or code
coverage. See [tests/README.md](tests/README.md) for the isolated MySQL/test-app
setup. `pnpm test` runs the real HTTP/agent system workflow plus one MySQL
integration smoke test; missing prerequisites fail explicitly rather than
silently skipping everything. `pnpm test:system` and `pnpm test:db` run either
suite separately. Use `pnpm exec tsc --noEmit` and `pnpm lint` for static checks.
Browser SSO, WebContainer preview, and interactive UI acceptance remain explicit
release checks; API system tests do not claim to cover those browser behaviors.

## Architecture

```mermaid
graph TB
    subgraph Browser["🖥️ Browser"]
        direction LR
        subgraph IDE["IDE Layout"]
            direction LR
            ChatPane["Chat Panel"]
            PreviewPane["Preview Panel"]
        end
        
        subgraph Runtime["Runtime Components"]
            direction TB
            Container["WebContainer Runtime"]
            Terminal["Terminal"]
            Container --> Terminal
        end
    end

    subgraph Backend["☁️ Backend Services"]
        direction TB
        WorkspaceAPI["Workspace API"]
        AgentRuntime["PI Agent Runtime"]
        ProjectSource["Project Source"]
        
        WorkspaceAPI --> ProjectSource
        AgentRuntime --> ProjectSource
    end

    %% Force vertical layout: Browser above, Backend below
    Browser --> Backend
    
    IDE -.->|"instructions"| AgentRuntime
    IDE -.->|"1. request"| WorkspaceAPI
    WorkspaceAPI -.->|"2. files"| Runtime
    ProjectSource -.->|"3. updated"| WorkspaceAPI
    WorkspaceAPI -.->|"4. notify"| IDE
```


## Component Responsibilities

| Component | Role | Location |
|-----------|------|----------|
| **Chat Panel** | User interface for PI agent interaction | Left side (1/3 width) |
| **Preview Panel** | Displays the running application | Right side (2/3 width) |
| **WebContainer Runtime** | Executes the project in a sandboxed browser environment | Client-side |
| **Terminal** | Interactive shell inside the container | Bottom of Preview Panel |
| **Workspace API** | Serves project files and tracks versions | Backend service |
| **PI Agent Runtime** | Processes user instructions and modifies code | Backend service |
| **Project Source** | The actual application being developed | File system |

## WebContainer Preview Startup

The preview runs inside the browser. The Workspace API supplies the project
files; dependency installation and the dev server run inside WebContainer.

```mermaid
flowchart TD
    Open["打开工作区"] --> Terminal["加载 xterm 终端"]
    Terminal --> Boot["启动或复用当前页面的 WebContainer"]
    Boot --> Tree["向 Workspace API 请求项目文件树"]
    Tree --> Files{"文件已就绪？"}
    Files -->|是| Mount["挂载项目文件并启动终端 Shell"]
    Files -->|空目录且未超时| Wait["短暂等待后重试"]
    Wait --> Tree
    Mount --> Install["安装依赖：pnpm install --prefer-offline"]
    Install --> Dev["清理 .next，运行 pnpm run dev"]
    Dev --> Ready["收到 server-ready，探测预览地址"]
    Ready --> Preview["在 iframe 中打开预览"]
```

The preview requests the JSON tree from `GET /api/v1/workspaces/{id}/tree`.
Empty trees are retried while a new workspace is being initialized. The
`server-ready` event signals that the dev server has a URL; the browser still
needs to load the page in the iframe. See
[`WebContainerPreview.tsx`](app/components/WebContainerPreview.tsx).

## PI Agent Modification Flow

```mermaid
sequenceDiagram
    participant User
    participant CP as Chat Panel
    participant Agent as PI Agent Runtime
    participant FS as Project Source
    participant API as Workspace API
    participant PP as Preview Panel

    User->>CP: "Change header to blue"
    CP->>Agent: POST instruction
    Agent->>FS: Read current files
    Agent->>Agent: Analyze & plan changes
    Agent->>FS: Write modified files
    Agent-->>CP: "Updated header styles"

    CP->>User: Show confirmation

    Note over FS,API: Go API detects<br/>revision change

    User->>PP: Click "Refresh"
    PP->>API: GET /v1/workspaces/{id}
    API->>FS: Scan directory
    API-->>PP: New revision

    PP->>API: GET /snapshot
    API-->>PP: Updated snapshot
    PP->>PP: Re-mount & restart dev server
    PP-->>User: Display updated app
```

## Key Characteristics

- **Separation of Concerns** — UI, runtime, and backend services are independently deployable
- **Eventual Consistency** — Code changes propagate from agent → source → API → preview on explicit refresh
- **Sandboxed Execution** — User code runs in an isolated WebContainer, never on the host
- **Stateless Backend** — Workspace API serves files; no session state persists server-side
- **Resizable Layout** — Both vertical (left/right) and horizontal (preview/terminal) dividers are draggable

## Technology Stack

| Layer | Technology |
|-------|------------|
| IDE Shell | Next.js 16 (App Router), React 19, Tailwind CSS v4 |
| Container Runtime | @webcontainer/api (WASM-based Node.js) |
| Terminal Emulator | xterm.js |
| Workspace API | Go 1.26 (custom binary) |
| Agent Runtime | pi CLI (Node.js, litellm → kimi-k3) |
| Project Template | Next.js 15 (Pages Router), React 19, sql.js (SQLite WASM) |


## Longhron
```bash
kubectl apply -f https://raw.githubusercontent.com/longhorn/longhorn/v1.13.0/deploy/longhorn.yaml
```