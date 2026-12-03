# AegistonDoc

面向科研与专业文档编纂的 **AI 协同写作与证据知识库平台**。

AegistonDoc 由两个职责清晰、可独立演进又可通过服务密钥联动的应用域组成：

- **协同写作工作台（Collab）**：原生 DOCX 在线排版编辑、人机编辑锁协同、AI 对话与改稿（直接产出原生 Word 修订与批注）、审阅面板、引文管理（CSL / GB/T 7714 / IEEE）、数据集图表与沙箱分析、工作空间长期记忆（`/outline.md`、`/glossary.md`）。
- **证据知识库（KB）**：文献采集与解析入库、分块/术语/三元组人工复核、混合检索（向量 + 中文全文 + 知识图谱 + 观点冲突检测）、PDF 坐标级溯源高亮、图谱探索与 RAG 评测看板。

---

## 架构总览

```mermaid
flowchart LR
  subgraph Web["前端应用 (React 19 + Vite 8 + Tailwind v4)"]
    CW["collab-web :5173\n协同写作工作台"]
    KW["kb-web :5174\n证据知识库"]
  end

  subgraph Services["业务服务"]
    CS["collab-server :8000\nFastAPI + LangGraph / DeepAgents"]
    DS["docx-sidecar :3000\nHono + Node 无头 DOCX 引擎"]
    KS["kb-server :8001\nFastAPI + 混合检索 / 图谱 / 评测"]
    KWORK["kb-workers\nCelery 异步解析与采集"]
  end

  subgraph Infra["数据与可观测基础设施"]
    PG["PostgreSQL 16\npgvector + PGroonga + Apache AGE\nFORCE RLS 多租户隔离"]
    RD["Redis 7\n编辑锁 / 模型并发槽 / Celery"]
    ST["私有对象存储\n本地签名模拟 / 阿里云 OSS"]
    PH["Arize Phoenix :6006\nOpenTelemetry LLM 链路追踪"]
  end

  CW --> CS
  KW --> KS
  CS -- "X-Internal-Secret" --> DS
  CS -- "X-KB-API-Key" --> KS
  KS --> KWORK
  CS & KS & KWORK --> PG
  CS & KS & KWORK --> RD
  CS & DS & KS & KWORK --> ST
  CS & KS --> PH
```

### 本地服务与端口速查

| 组件 | 路径 | 默认端口 | 技术栈 | 职责 |
| --- | --- | --- | --- | --- |
| `collab-web` | `apps/collab-web` | `5173` | React 19, Vite 8, Base UI, TanStack Query | 文档库、原生 DOCX 编辑、AI 检查器、数据集分析 |
| `kb-web` | `apps/kb-web` | `5174` | React 19, Vite 8, AntV G6, PDF.js, ECharts | 知识库管理、检索问答、PDF 溯源、知识图谱与评测 |
| `collab-server` | `services/collab-server` | `8000` | FastAPI, LangGraph, DeepAgents, Pandoc, Polars | 文档/租约管理、多线程 AI 对话与改稿、空间记忆 |
| `docx-sidecar` | `services/docx-sidecar` | `3000` | Node 24, Hono, `@docx-editor.dev/core` | 服务端无头 DOCX 解析、原生修订写入与标准化导出 |
| `kb-server` | `services/kb-server` | `8001` | FastAPI, pgvector, PGroonga, Apache AGE | 知识库入库编排、复核、混合检索、图谱与评测 API |
| `kb-workers` | `services/kb-workers` | — | Celery (Redis), pypdf | 文献抓取、解析、切块、向量化与抽取后台任务 |
| `postgres` / `redis` / `phoenix` | `docker-compose.dev.yml` | `5432` / `6379` / `6006` | Docker Compose | 统一数据库、缓存/锁/队列、LLM 链路追踪 |

---

## 技术选型

AegistonDoc 在选型上刻意克制“堆中间件”的冲动，优先把复杂度收敛到清晰、可验证的边界内：

### 1. 一台 PostgreSQL 16 承接「关系 + 向量 + 中文全文 + 图谱 + 多租户强隔离」
- 传统 RAG + 图谱系统往往要同时维护 PostgreSQL、向量库、Elasticsearch 和 Neo4j；本项目通过定制镜像（`deploy/dev/Dockerfile.postgres`）集成 **`pgvector`（向量）+ `PGroonga`（原生支持中文分词的全文检索）+ `Apache AGE`（Cypher 属性图）**，用单库完成事务一致性与混合召回，极大降低部署与备份成本。
- 数据库层采用**双角色强隔离**：Alembic DDL 使用 `postgres` 角色，所有业务连接固定使用 `NOSUPERUSER NOBYPASSRLS` 的 `app_user`，并开启 `FORCE ROW LEVEL SECURITY`。即使业务代码漏写 `WHERE workspace_id = ...`，数据库引擎也会兜底阻断跨工作空间越权。

### 2. 浏览器与 Node Sidecar 共用同一套 OOXML 引擎，AI 改稿直接产出原生 Word 修订
- 很多 AI 写作工具把 DOCX 转成 Markdown 让模型改写再转回 DOCX，结果必然丢失样式、脚注、公式与复杂表格。本项目将 Apache-2.0 的 `@docx-editor.dev`（收容于 `vendor/docx-editor`）同时运行在**浏览器端**与**无头 Node Sidecar（`services/docx-sidecar`）**，并通过共享包 `packages/docx-agent-bridge` 统一抽象 `inspectDocument` / `applyDocOps`。
- AI 改稿只输出按 `para_id` 锚定的结构化 `DocOp`（替换/插入/删除段落、添加批注），直接以 **Word 原生 Track Changes（`w:ins` / `w:del`）与批注**落盘，用户在编辑器或 Microsoft Word 中可逐条接受或拒绝。
- 协同写入不强行在复杂 OOXML 树上实现易碎的 CRDT，而是采用 **Redis 文档编辑租约（`X-Document-Lease-Token`）** 协调人与 AI 的写入互斥，简单可靠且语义清晰。

### 3. Contract-First 跨语言契约零漂移 + 全栈 Rust 化工具链
- 后端是 Python（FastAPI + Pydantic v2），前端和 Sidecar 是 TypeScript。通过 `uv run export-openapi` 导出 OpenAPI，再由 `@hey-api/openapi-ts` 自动生成强类型 SDK、TanStack Query hooks 与 Zod Schema（连 `docx-sidecar` 也直接消费生成的 Zod 校验器）。
- CI 中强制执行 `uv run export-openapi && pnpm run codegen && git diff --exit-code`，从根源杜绝接口文档、后端代码与前端类型不同步。
- 研发工具链全面采用 Rust 实现的高速工具：**Python 侧 `uv + ruff + ty`**，**TS 侧 `pnpm + oxlint + oxfmt + Vite 8 + Vitest 5`**，配合 `lefthook` 实现毫秒级本地检查。

### 4. 数据库动态模型槽位 + 传输层真实计量与防误杀流式超时
- `services/shared-py` 内置 `ModelHub`，通过数据库动态配置模型槽位，无缝切换阿里云百炼（DashScope）、私有化 vLLM 或任意 OpenAI 兼容网关，无需重启服务。
- 并发限流、Token 用量审计与超时控制全部下沉到 HTTPX 真实传输层（`SlotTransport` / `MeteredStream`）：
  - 连接、首包与非流式响应严格遵守 `slot.timeout_seconds`；
  - 进入 SSE 流式输出后切换为**逐行空闲超时 + Redis 并发槽位后台自动续租**——既不会像“固定总时长截止”那样误杀长文改稿或深度思考链，也能在连接假死时迅速释放槽位并落盘审计。
- 结合 OpenTelemetry + OpenInference，所有 LangChain / LangGraph 调用链路直接上报至本地 Arize Phoenix（`:6006`）可视化排障。

### 5. 双域解耦与本地/云端同构的预签名存储
- `collab` 与 `kb` 独立建库（`collab_dev` / `kb_dev`）、独立服务，通过 `X-KB-API-Key` 进行机器间调用，既可一体部署，也方便独立扩缩容。
- 开发环境通过本地目录（`./.storage`）+ HMAC 签名直传/直下路由模拟阿里云 OSS 私有 Bucket，使前端上传、下载与版本校验链路与生产环境完全同构，无需为本地开发维护分支逻辑。

---

## 目录结构

```text
AegistonDoc/
├── apps/
│   ├── collab-web/            # 协同写作前端（React 19 + DocxEditor）
│   └── kb-web/                # 证据知识库前端（React 19 + G6 + PDF.js）
├── packages/
│   ├── api-client/            # 由 OpenAPI 自动生成的 TS SDK / Query / Zod 契约
│   ├── docx-agent-bridge/     # 浏览器与 Node 共用的 DOCX 检视、操作与空正文兼容层
│   └── ui/                    # 共享设计系统（Base UI + Tailwind v4 + 认证外壳）
├── services/
│   ├── shared-py/             # 共享 Python 内核：认证/RLS、ModelHub、传输计量、存储、可观测
│   ├── collab-server/         # 协同写作后端与 LangGraph/DeepAgents 工作流
│   ├── docx-sidecar/          # 无头 DOCX 处理服务（Hono）
│   ├── kb-server/             # 证据知识库后端（检索、图谱、复核、评测）
│   └── kb-workers/            # Celery 异步采集与解析 Worker
├── vendor/
│   └── docx-editor/           # 固定版本的上游 @docx-editor.dev (Apache-2.0)
├── deploy/dev/                # 定制 PostgreSQL 16 (pgvector/PGroonga/AGE) 构建文件
└── scripts/start-dev.ps1      # Windows 一键拉起全部 6 个开发服务（带日志聚合与进程树清理）
```

---

## 快速开始

### 前置条件

- **Node.js** >= 24、`pnpm` 11（`corepack enable`）
- **Python** >= 3.12、`uv`
- **Docker & Docker Compose**（运行定制 PostgreSQL 16、Redis 7 与 Arize Phoenix）
- **Pandoc**（用于 DOCX / Markdown / LaTeX 格式互转）

### 1. 配置环境变量并启动基础设施

```bash
cp .env.example .env
# 按需在 .env 中填写 DASHSCOPE_API_KEY / BOOTSTRAP_ADMIN_* 等配置

docker compose -f docker-compose.dev.yml up -d
```

### 2. 安装依赖并预构建内嵌 DOCX 编辑器

```bash
pnpm install
uv sync

# 工作区引用 vendor/docx-editor 的构建产物（已被 gitignore），首次拉取必须执行
pnpm run build:docx-editor
```

### 3. 执行数据库迁移

```bash
uv run alembic -c services/collab-server/alembic.ini upgrade head
uv run alembic -c services/kb-server/alembic.ini upgrade head
```

### 4. 启动本地开发服务

**Windows 一键启动全部 6 个服务**（推荐，自动聚合终端/文件日志并在 `Ctrl+C` 时彻底清理子进程树）：

```powershell
.\scripts\start-dev.ps1
# 也可按需只启动部分服务：
.\scripts\start-dev.ps1 -Services collab-server,docx-sidecar,collab-web
```

**跨平台手动分终端启动**：

```bash
# 终端 1：前端双应用 + docx-sidecar
pnpm run dev

# 终端 2：collab-server (:8000)
uv run uvicorn collab_server.main:app --host 127.0.0.1 --port 8000 --reload

# 终端 3：kb-server (:8001)
uv run uvicorn kb_server.main:app --host 127.0.0.1 --port 8001 --reload

# 终端 4：kb-workers (Celery)
uv run celery -A kb_workers.celery_app worker --loglevel=info --pool=solo
```

启动后访问：
- 协同写作工作台：`http://localhost:5173`
- 证据知识库：`http://localhost:5174`
- Arize Phoenix 链路追踪：`http://localhost:6006`

---

## 常用研发命令

| 用途 | 命令 |
| --- | --- |
| 导出 OpenAPI 并重新生成 TS SDK / Zod | `uv run export-openapi && pnpm run codegen` |
| 全量前端/Sidecar 单元测试 | `pnpm run test` |
| 全量 Python 单元测试 | `pnpm run test:py` |
| 全量类型检查（TS + Python `ty`） | `pnpm run typecheck` |
| 代码规范检查（`oxlint` + `ruff`） | `pnpm run lint && uv run ruff check` |
| 代码格式检查（`oxfmt` + `ruff format`） | `pnpm run format:check && uv run ruff format --check` |
| 生产构建（含 `docx-editor`） | `pnpm run build` |
