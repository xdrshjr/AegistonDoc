from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from shared_py.auth.dependencies import Session
from shared_py.auth.security import AuthError

from .crawl_routes import Reader
from .m2m_auth import require_service_api_key
from .rag_qa import answer_kb_question, verify_kb_claims
from .retrieval import hybrid_retrieve
from .retrieval_graph import get_provenance, get_subgraph
from .retrieval_schemas import (
    EdgeLabel,
    GraphProvenanceResponse,
    GraphSubgraphResponse,
    QaRequest,
    QaResponse,
    RetrieveRequest,
    RetrieveResponse,
    VerifyClaimsRequest,
    VerifyClaimsResponse,
    VertexLabel,
)


async def _require_reader(actor: Reader) -> None:
    pass


def retrieval_routers() -> tuple[APIRouter, APIRouter]:
    internal = APIRouter(
        prefix="/api/v1/kb", tags=["kb"], dependencies=[Depends(_require_reader)]
    )
    external = APIRouter(prefix="/open/v1/kb", tags=["open-kb"])

    @internal.post("/retrieve", operation_id="retrieveKb")
    @external.post(
        "/retrieve",
        operation_id="openRetrieveKb",
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:retrieve", audit_action="open_api.kb.retrieve"
                )
            )
        ],
    )
    async def retrieve(data: RetrieveRequest, request: Request) -> RetrieveResponse:
        state = request.app.state
        return await hybrid_retrieve(state.db.session_factory, state.model_hub, data)

    @internal.post("/qa", operation_id="askKbQuestion")
    @external.post(
        "/qa",
        operation_id="openAskKbQuestion",
        dependencies=[
            Depends(require_service_api_key("kb:qa", audit_action="open_api.kb.qa"))
        ],
    )
    async def question(data: QaRequest, request: Request) -> QaResponse:
        state = request.app.state
        return await answer_kb_question(state.db.session_factory, state.model_hub, data)

    @internal.post("/verify-claims", operation_id="verifyKbClaims")
    @external.post(
        "/verify-claims",
        operation_id="openVerifyKbClaims",
        dependencies=[
            Depends(
                require_service_api_key(
                    "kb:verify", audit_action="open_api.kb.verify_claims"
                )
            )
        ],
    )
    async def verify(
        data: VerifyClaimsRequest, request: Request
    ) -> VerifyClaimsResponse:
        state = request.app.state
        return await verify_kb_claims(state.db.session_factory, state.model_hub, data)

    @internal.get("/graph/subgraph", operation_id="getKbGraphSubgraph")
    async def subgraph(
        session: Session,
        entity_name: Annotated[str | None, Query(min_length=1, max_length=256)] = None,
        q: Annotated[str | None, Query(min_length=1, max_length=256)] = None,
        entity_types: Annotated[list[VertexLabel] | None, Query()] = None,
        predicates: Annotated[list[EdgeLabel] | None, Query()] = None,
        max_hops: Annotated[int, Query(ge=1, le=3)] = 2,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
    ) -> GraphSubgraphResponse:
        return await get_subgraph(
            session,
            entity_name=entity_name.strip() if entity_name else None,
            q=q.strip() if q else None,
            entity_types=entity_types or (),
            predicates=predicates or (),
            max_hops=max_hops,
            limit=limit,
        )

    @internal.get("/graph/provenance", operation_id="getKbGraphProvenance")
    async def provenance(
        session: Session,
        request: Request,
        entity_name: Annotated[str | None, Query(min_length=1, max_length=256)] = None,
        triple_id: UUID | None = None,
    ) -> GraphProvenanceResponse:
        name = entity_name.strip() if entity_name else None
        if not (name or triple_id):
            raise AuthError(
                422,
                "KB_PROVENANCE_SELECTOR_REQUIRED",
                "Provide entity_name or triple_id",
            )
        return await get_provenance(
            session,
            request.app.state.storage,
            entity_name=name or None,
            triple_id=triple_id,
        )

    return internal, external
