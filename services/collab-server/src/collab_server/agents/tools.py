"""Role-scoped tools. Callers supply identity and services outside model arguments."""

from dataclasses import asdict, dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Any
from uuid import UUID

from fastapi import Request
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import BaseTool, tool
from pydantic import Field
from shared_py.auth.dependencies import PrincipalContext
from shared_py.auth.security import AuthError
from shared_py.db.session import rls_session_scope
from shared_py.schemas.docx import DocOp, DocxInspectRequest
from shared_py.schemas.stream import AgentMode, CommitMode

from ..documents import _document, _docx_key, commit_agent_ops
from ..kb_client import ClaimInput, KBClient, QueryText
from ..leases import require_document_editor
from ..memory import FilePath, Markdown, MemoryService, PreferenceKey
from ..sandbox import SandboxExecutor
from ..sidecar_client import SidecarClient
from ..streaming import WRITE_ROLES


@dataclass(frozen=True)
class ToolServices:
    request: Request
    memory: MemoryService
    sidecar: SidecarClient
    kb: KBClient
    sandbox: SandboxExecutor


@dataclass(frozen=True)
class ToolContext:
    principal: PrincipalContext
    document_id: UUID | None
    document_version: int | None
    request_id: str
    traceparent: str | None
    lease_token: UUID | None
    commit_mode: CommitMode
    services: ToolServices

    def config(self) -> RunnableConfig:
        return {
            "configurable": {
                "principal": self.principal,
                "document_id": self.document_id,
                "document_version": self.document_version,
                "request_id": self.request_id,
                "traceparent": self.traceparent,
                "lease_token": self.lease_token,
                "commit_mode": self.commit_mode,
                "services": self.services,
            }
        }

    @classmethod
    def from_config(cls, config: RunnableConfig) -> "ToolContext":
        values = config.get("configurable", {})
        return cls(**{name: values[name] for name in cls.__dataclass_fields__})

    def require_document_id(self) -> UUID:
        if self.document_id is None:
            raise AuthError(422, "DOCUMENT_REQUIRED", "This tool needs a document")
        return self.document_id

    def trace_headers(self) -> dict[str, Any]:
        return {"request_id": self.request_id, "traceparent": self.traceparent}


@tool
async def inspect_document(config: RunnableConfig) -> dict[str, Any]:
    """Read the selected DOCX paragraph IDs, text, outline, and revision structure."""
    ctx = ToolContext.from_config(config)
    async with rls_session_scope(
        ctx.services.memory.sessions, ctx.principal.user_id
    ) as session:
        doc = await _document(session, ctx.principal, ctx.require_document_id())
        snapshot = await ctx.services.sidecar.inspect(
            DocxInspectRequest(storage_key=_docx_key(doc)), **ctx.trace_headers()
        )
    return snapshot.model_dump(mode="json")


@tool
async def list_memory_files(config: RunnableConfig) -> list[str]:
    """List the workspace's virtual memory paths."""
    ctx = ToolContext.from_config(config)
    return [file.path for file in await ctx.services.memory.list_files(ctx.principal)]


@tool
async def read_memory_file(path: FilePath, config: RunnableConfig) -> str | None:
    """Read a virtual memory file such as /outline.md or /glossary.md."""
    ctx = ToolContext.from_config(config)
    try:
        return (
            await ctx.services.memory.read_file(ctx.principal, path)
        ).content_markdown
    except AuthError as exc:
        if exc.code == "MEMORY_FILE_NOT_FOUND":
            return None
        raise


@tool
async def search_user_preferences(
    config: RunnableConfig, query: Annotated[str, Field(max_length=2000)] | None = None
) -> list[dict[str, Any]]:
    """Search the authenticated user's personal writing preferences."""
    ctx = ToolContext.from_config(config)
    results = await ctx.services.memory.search_preferences(
        ctx.principal, query, limit=10
    )
    return [result.model_dump(mode="json") for result in results]


TopK = Annotated[int, Field(ge=1, le=50)]


@tool
async def search_kb(
    query: QueryText, config: RunnableConfig, top_k: TopK = 8
) -> dict[str, Any]:
    """Retrieve relevant KB excerpts and their source metadata."""
    ctx = ToolContext.from_config(config)
    result = await ctx.services.kb.retrieve(
        query, top_k, principal=ctx.principal, **ctx.trace_headers()
    )
    return result.model_dump(mode="json")


@tool
async def ask_kb(
    query: QueryText, config: RunnableConfig, top_k: TopK = 8
) -> dict[str, Any]:
    """Ask the KB for an answer with citations."""
    ctx = ToolContext.from_config(config)
    result = await ctx.services.kb.qa(
        query, top_k, principal=ctx.principal, **ctx.trace_headers()
    )
    return result.model_dump(mode="json")


@tool
async def verify_claims_kb(
    claims: Annotated[list[ClaimInput], Field(min_length=1, max_length=20)],
    config: RunnableConfig,
) -> dict[str, Any]:
    """Check up to 20 factual claims against KB evidence."""
    ctx = ToolContext.from_config(config)
    result = await ctx.services.kb.verify_claims(
        claims, principal=ctx.principal, **ctx.trace_headers()
    )
    return result.model_dump(mode="json")


@tool
async def write_memory_file(
    path: FilePath, content_markdown: Markdown, config: RunnableConfig
) -> dict[str, Any]:
    """Save a workspace virtual memory file."""
    ctx = ToolContext.from_config(config)
    require_document_editor(ctx.principal)
    saved = await ctx.services.memory.write_file(ctx.principal, path, content_markdown)
    return saved.model_dump(mode="json")


@tool
async def record_user_preference(
    key: PreferenceKey, content_markdown: Markdown, config: RunnableConfig
) -> dict[str, Any]:
    """Save a writing preference explicitly expressed by the user."""
    ctx = ToolContext.from_config(config)
    require_document_editor(ctx.principal)
    saved = await ctx.services.memory.write_preference(
        ctx.principal, key, content_markdown
    )
    return saved.model_dump(mode="json")


@tool
async def apply_document_ops(
    ops: Annotated[list[DocOp], Field(max_length=100)], config: RunnableConfig
) -> dict[str, Any]:
    """Propose DOCX edits or apply them in the caller-authorized commit mode."""
    ctx = ToolContext.from_config(config)
    require_document_editor(ctx.principal)
    if ctx.commit_mode == "live_preview":
        return {"pending_doc_ops": [op.model_dump(mode="json") for op in ops]}
    return await commit_agent_ops(
        ctx.services.request,
        ctx.principal,
        ctx.require_document_id(),
        ops,
        lease_token=ctx.lease_token,
        expected_version=ctx.document_version,
        request_id=ctx.request_id,
        traceparent=ctx.traceparent,
    )


@tool
async def run_sandbox_script(
    source: Annotated[str, Field(min_length=1, max_length=50_000)],
    config: RunnableConfig,
) -> dict[str, Any]:
    """Run an isolated Python data-analysis script with no ambient workspace files."""
    ctx = ToolContext.from_config(config)
    require_document_editor(ctx.principal)
    with TemporaryDirectory(prefix="collab-analysis-") as location:
        try:
            result = await ctx.services.sandbox.execute_script(Path(location), source)
        except (PermissionError, RuntimeError):
            return {"error": "Isolated execution backend is unavailable"}
    return asdict(result) | {
        "stdout": result.stdout.decode("utf-8", errors="replace"),
        "stderr": result.stderr.decode("utf-8", errors="replace"),
    }


READ_TOOLS = (
    inspect_document,
    list_memory_files,
    read_memory_file,
    search_user_preferences,
    search_kb,
    ask_kb,
    verify_claims_kb,
)
WRITE_TOOLS = (
    write_memory_file,
    apply_document_ops,
    record_user_preference,
    run_sandbox_script,
)


def build_tools_for_principal(
    principal: PrincipalContext, agent_mode: AgentMode
) -> list[BaseTool]:
    tools = list(READ_TOOLS)
    if principal.ws_role in WRITE_ROLES:
        tools.extend(
            tool
            for tool in WRITE_TOOLS
            if tool is not apply_document_ops or agent_mode == "drafting"
        )
    return tools
