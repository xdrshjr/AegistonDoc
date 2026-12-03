# AGENTS.md

本文件为在本仓库中协作的 AI Coding Agents 提供项目地图、架构不变量、权威命令与改动红线。修改代码前请先遵守以下约定。

---

## 1. 仓库定位与双域结构

AegistonDoc 是一个 **Python (`uv` workspace) + TypeScript (`pnpm` workspace)** 混合 Monorepo，包含两个解耦的应用域：

- **Collab（协同写作）**：`apps/collab-web` (`:5173`) → `services/collab-server` (`:8000`, DB `collab_dev`) → `services/docx-sidecar` (`:3000`)，并通过 `X-KB-API-Key` 调用 KB 检索能力。
- **KB（证据知识库）**：`apps/kb-web` (`:5174`) → `services/kb-server` (`:8001`, DB `kb_dev`) + `services/kb-workers` (Celery on Redis)。
- **共享内核**：
  - `services/shared-py`：认证与 RBAC、PostgreSQL RLS 会话管理、动态 `ModelHub` 与计量传输层、对象存储抽象（本地签名/阿里云 OSS）、结构化日志与 OpenTelemetry/Phoenix 追踪、OpenAPI 导出。
  - `packages/api-client`：由 FastAPI OpenAPI 自动生成的 TS SDK、TanStack Query hooks 与 Zod Schema。
  - `packages/docx-agent-bridge`：浏览器与 Node.js 双端通用的 DOCX 检视（`inspectDocument`）、原生修订写入（`applyDocOps`）与空正文兼容（`ensureEditableDocx` / `openDocx`）。
  - `packages/ui`：基于 Base UI + Tailwind v4 + shadcn 的共享组件与认证外壳。

---

## 2. 目录边界与禁止直接修改的区域

| 路径 | 规则 |
| --- | --- |
| `vendor/docx-editor/` | 固定版本的上游 Apache-2.0 依赖（`@docx-editor.dev/*`）。**默认不要修改上游源码**；业务兼容与适配请优先做在 `packages/docx-agent-bridge`、`services/collab-server` 或 `apps/collab-web`。 |
| `packages/api-client/src/{collab,kb}/` | **自动生成代码，禁止手改**。修改后端接口或 Schema 后必须通过 `uv run export-openapi && pnpm run codegen` 重新生成。 |
| `packages/api-client/openapi/*.json` | 由 `uv run export-openapi` 产出，禁止手改。 |
| `.storage/` | 本地开发对象存储目录，对应数据库中的 `content_sha256`、`size_bytes` 及 `.storage/.meta`。**禁止直接原地修改其中的历史文件**，对历史文件的兼容应通过内存修复或正常新版本保存链路完成。 |

---

## 3. 架构不变量（修改时严禁破坏）

### 3.1 数据库双角色与强制多租户隔离（RLS）
- PostgreSQL 16 定制镜像同时承载关系表、`pgvector`、`PGroonga` 与 `Apache AGE`。
- 业务连接使用 `NOSUPERUSER NOBYPASSRLS` 的 `app_user`，表上启用 `FORCE ROW LEVEL SECURITY`；DDL / Alembic 迁移使用 `*_MIGRATION_DATABASE_URL`（`postgres` 角色）。
- **红线**：新增工作空间作用域表时必须同步配置 Alembic 迁移、RLS 策略与对应权限；业务查询必须经由既有会话上下文，不得绕过租户隔离。

### 3.2 前后端 API 契约零漂移
- CI 会执行 `uv run export-openapi && pnpm run codegen && git diff --exit-code`。
- 任何对 FastAPI 路由、请求/响应 Pydantic 模型、错误响应结构的修改，都必须同步重新导出 OpenAPI 并运行 `codegen`，同时保持 `services/docx-sidecar` 复用的 `@workspace/api-client/collab/zod` 兼容。

### 3.3 原生 OOXML 往返与零段落 DOCX 兼容
- 坚持原生 DOCX 往返（浏览器编辑器与 `docx-sidecar` 共用 `@docx-editor.dev/core` + `packages/docx-agent-bridge`），不要引入会丢失样式/修订的 Markdown 中间层改写。
- `@docx-editor.dev/core` 将 `<w:body>` 不含 `<w:p>` 的 DOCX 判定为 `editable: false` 且无可用 `para_id`：
  - 服务端生成/转换 DOCX 时，由 `services/collab-server/src/collab_server/conversion.py`（`_ensure_docx_paragraph`）保证至少有一个 `<w:p/>` 且保留原 XML 命名空间与 ZIP 条目；
  - 打开历史遗留的零段落 DOCX 时，由 `packages/docx-agent-bridge` 的 `ensureEditableDocx` / `openDocx` 在内存中懒修复（必须同时兼容 Node.js 无 DOM 环境与浏览器环境，且对正常有段落文档零额外 ZIP 读写开销）。
- 文档写互斥依赖 Redis 编辑租约（`X-Document-Lease-Token`），修改保存或 AI 写入链路时必须尊重租约校验。

### 3.4 统一 ModelHub、传输层计量与流式超时
- **所有**模型调用（Chat / VL / Embedding / Rerank）必须通过 `services/shared-py/src/shared_py/ai_hub.py`（`ModelHub`），禁止在业务服务中直接实例化裸 `ChatOpenAI` / `OpenAI` 绕过动态槽位、审计、限流与追踪。
- 超时与并发槽位由 `services/shared-py/src/shared_py/model_transport.py`（`SlotTransport` / `MeteredStream`）统一接管：
  - 响应头与非流式正文受 `slot.timeout_seconds` 约束；
  - SSE 流式响应采用**逐行空闲超时 + Redis 并发租约后台自动续租**，不要再为流式读取设置固定总时长 `timeout_at` 或在 `ChatOpenAI` 上叠加冲突的 `stream_chunk_timeout` / `httpx` read timeout。

### 3.5 服务间鉴权与存储同构
- Collab → Sidecar 走 `X-Internal-Secret`；Collab → KB 走 `X-KB-API-Key`。
- 文件上传下载统一走预签名直传/直下抽象（`shared_py/storage.py`），确保本地存储模式与阿里云 OSS 行为一致。

---

## 4. 权威命令速查

### 环境与构建
```bash
pnpm install
uv sync
pnpm run build:docx-editor        # 构建 vendored editor 的 dist（CI 与首次开发必需）
pnpm run build                    # 全量构建 editor + apps + docx-sidecar
```

### API 契约同步
```bash
uv run export-openapi && pnpm run codegen
```

### 代码检查与格式化
```bash
# TypeScript (Rust 工具链：oxlint / oxfmt)
pnpm run lint
pnpm run format:check
pnpm run format

# Python (Rust 工具链：ruff / ty)
uv run ruff check
uv run ruff format --check
uv run ty check

# 全量类型检查（TS + Python ty）
pnpm run typecheck
```

### 测试
```bash
# TS / 前端 / Sidecar / Bridge
pnpm run test
# 定向运行（Windows 下建议加 --pool=threads）
pnpm exec vitest run --pool=threads packages/docx-agent-bridge services/docx-sidecar apps/collab-web

# Python
pnpm run test:py
# 定向运行
uv run pytest services/shared-py/tests/test_ai_hub.py services/collab-server/tests/test_conversion.py
```

### Windows 环境注意事项
- 在受限执行策略的 PowerShell 中，若 `pnpm` 因 `.ps1` 策略报错，请使用 `pnpm.cmd`；Python 可直接调用 `.venv\Scripts\pytest.exe` / `.venv\Scripts\ruff.exe` / `.venv\Scripts\ty.exe`。
- 运行测试或脚本后，注意确认仓库根目录没有残留临时目录（如 `collab-pandoc-*`、`pytest-of-*`）。

---

## 5. 开发与提交规范

- **最小改动原则**：只修改与当前任务直接相关的文件；不要顺手重构无关模块。
- **Commit Message 风格**：遵循仓库现有的中文 Conventional Commits，例如：
  - `fix(collab): 修复流式模型总时长误超时并补全历史零段落 DOCX 服务端兼容`
  - `feat(kb): 新增知识图谱冲突证据筛选与定位`
- **交付前自检**：
  1. 若改动了后端 API/Schema，已同步运行 `uv run export-openapi && pnpm run codegen`。
  2. 新增或修改逻辑已补充对应单元测试，且相关 `pytest` / `vitest` 全部通过。
  3. `ruff check`、`ruff format --check`、`ty check`、`oxlint`、`oxfmt --check`、`typecheck` 无报错。
  4. `git status` 干净，无遗留临时文件或未请求的改动。
