在仓库根目录运行 `pnpm --filter docx-sidecar dev` 可单独启动 Sidecar。首次初始化时用 `pnpm run build:docx-editor` 构建文档引擎。用 `pnpm --filter docx-sidecar run build` 构建 Sidecar，再用 `pnpm --filter docx-sidecar start` 启动构建产物。

Sidecar 读取仓库根目录的 `.env`，进程环境变量优先。监听地址默认为 `127.0.0.1:3000`，可通过 `DOCX_SIDECAR_HOST` 和 `DOCX_SIDECAR_PORT` 配置。主机只接受回环地址。开发日志追加到 `LOG_DIR` 下按 UTC 日期命名的 JSONL 文件，并在终端显示简要日志。生产模式通过 stdout 输出 JSON，需配置独立的 `INTERNAL_SIDECAR_SECRET`。

默认的 `local` 存储使用 `LOCAL_STORAGE_DIR`。运行 `uv sync` 安装仓库的 Python 环境后，Sidecar 从该 `.venv` 调用共享的 `LocalObjectStorage`，复用 Python 的对象键规则、锁和元数据格式。`STORAGE_BACKEND=oss` 通过 OSS V4 签名直接访问私有 Bucket，读取 `.env.example` 中列出的 OSS 配置。相对日志和存储路径以仓库根目录为准。

`GET /healthz` 可直接调用。`POST /internal/docx/*` 接受 JSON，并要求 `X-Internal-Secret`。请求提供 `docx_base64` 或 `storage_key` 作为输入。

| 端点                       | 行为                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `/internal/docx/inspect`   | 返回 Canonical 文档快照。                                                                                               |
| `/internal/docx/apply-ops` | 应用编辑操作，默认生成修订。直传默认返回 Base64，存储模式默认写回源对象。使用 `applied_op_ids` 可对已保存版本幂等重放。 |
| `/internal/docx/export`    | 规范化序列化 DOCX，保留现有修订和批注，默认返回 Base64。                                                                |

`apply-ops` 和 `export` 都接受 `output_storage_key` 指定写入目标。写入成功后返回 `storage_key`、`sha256` 和 `size_bytes`。如需同时返回文件，设置 `return_docx_base64: true`。
