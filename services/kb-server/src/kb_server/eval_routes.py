from collections.abc import Sequence
from uuid import UUID

from fastapi import APIRouter, Request
from shared_py.auth.accounts import audit
from shared_py.auth.admin import Paging
from shared_py.auth.dependencies import Session
from shared_py.auth.schemas import Page
from shared_py.auth.security import AuthError
from sqlalchemy import func, select, true
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError

from .crawl_routes import Editor, Reader
from .eval_schemas import (
    CreateEvalDatasetRequest,
    CreateEvalItemRequest,
    EvalDatasetInfo,
    EvalItemInfo,
    EvalReportExport,
    EvalRunInfo,
    TriggerEvalRunRequest,
    UpdateEvalDatasetRequest,
    UpdateEvalItemRequest,
)
from .evaluation import build_eval_report, run_eval_dataset, seed_default_eval_dataset
from .models import KbEvalDataset, KbEvalItem, KbEvalRun


async def _get[T](
    session: Session, model: type[T], ident: UUID, resource: str, *, lock: bool = False
) -> T:
    row = await session.get(model, ident, with_for_update=lock)
    if row is None:
        raise AuthError(
            404,
            f"KB_EVAL_{resource.upper()}_NOT_FOUND",
            f"Evaluation {resource} not found",
        )
    return row


async def _dataset_infos(
    session: Session, datasets: Sequence[KbEvalDataset]
) -> list[EvalDatasetInfo]:
    if not datasets:
        return []
    item_count = (
        select(func.count(KbEvalItem.id))
        .where(KbEvalItem.dataset_id == KbEvalDataset.id)
        .scalar_subquery()
    )
    latest = (
        select(KbEvalRun.id, KbEvalRun.status)
        .where(KbEvalRun.dataset_id == KbEvalDataset.id)
        .order_by(KbEvalRun.created_at.desc(), KbEvalRun.id.desc())
        .limit(1)
        .lateral()
    )
    stats = {
        ident: (count, run_id, status)
        for ident, count, run_id, status in await session.execute(
            select(KbEvalDataset.id, item_count, latest.c.id, latest.c.status)
            .select_from(KbEvalDataset)
            .outerjoin(latest, true())
            .where(KbEvalDataset.id.in_([dataset.id for dataset in datasets]))
        )
    }
    infos = []
    for dataset in datasets:
        count, run_id, status = stats.get(dataset.id, (0, None, None))
        infos.append(
            EvalDatasetInfo(
                id=dataset.id,
                name=dataset.name,
                description=dataset.description,
                domain=dataset.domain,
                created_by_id=dataset.created_by_id,
                created_at=dataset.created_at,
                updated_at=dataset.updated_at,
                item_count=count,
                latest_run_id=run_id,
                latest_run_status=status,
            )
        )
    return infos


def _dataset_exists() -> AuthError:
    return AuthError(
        409,
        "KB_EVAL_DATASET_EXISTS",
        "An evaluation dataset with this name already exists",
    )


def eval_router() -> APIRouter:
    router = APIRouter(prefix="/api/v1/kb/eval", tags=["kb-eval"])

    @router.get(
        "/datasets",
        operation_id="listKbEvalDatasets",
        response_model=Page[EvalDatasetInfo],
    )
    async def list_datasets(session: Session, paging: Paging, actor: Reader):
        page = await paging.fetch(session, select(KbEvalDataset), KbEvalDataset)
        return {**page, "items": await _dataset_infos(session, page["items"])}

    @router.get(
        "/datasets/{dataset_id}/items",
        operation_id="listKbEvalItems",
        response_model=Page[EvalItemInfo],
    )
    async def list_items(
        dataset_id: UUID, session: Session, paging: Paging, actor: Reader
    ):
        await _get(session, KbEvalDataset, dataset_id, "dataset")
        query = select(KbEvalItem).where(KbEvalItem.dataset_id == dataset_id)
        return await paging.fetch(session, query, KbEvalItem)

    @router.get(
        "/runs", operation_id="listKbEvalRuns", response_model=Page[EvalRunInfo]
    )
    async def list_runs(
        session: Session,
        paging: Paging,
        actor: Reader,
        dataset_id: UUID | None = None,
        status: str | None = None,
    ):
        query = select(KbEvalRun)
        if dataset_id is not None:
            query = query.where(KbEvalRun.dataset_id == dataset_id)
        if status is not None:
            query = query.where(KbEvalRun.status == status)
        return await paging.fetch(session, query, KbEvalRun)

    @router.get(
        "/runs/{run_id}", operation_id="getKbEvalRun", response_model=EvalRunInfo
    )
    async def get_run(run_id: UUID, session: Session, actor: Reader):
        return await _get(session, KbEvalRun, run_id, "run")

    @router.get(
        "/runs/{run_id}/report",
        operation_id="exportKbEvalReport",
        response_model=EvalReportExport,
    )
    async def export_report(run_id: UUID, session: Session, actor: Reader):
        run = await _get(session, KbEvalRun, run_id, "run")
        dataset = await _get(session, KbEvalDataset, run.dataset_id, "dataset")
        return build_eval_report(dataset, run)

    @router.post(
        "/datasets/seed-default",
        operation_id="seedDefaultKbEvalDataset",
        status_code=201,
        response_model=EvalDatasetInfo,
    )
    async def seed_default(request: Request, session: Session, actor: Editor):
        dataset = await seed_default_eval_dataset(session, created_by_id=actor.id)
        audit(
            session,
            request,
            actor.id,
            "kb.eval_dataset.seed_default",
            "eval_dataset",
            dataset.id,
        )
        return (await _dataset_infos(session, [dataset]))[0]

    @router.post(
        "/datasets",
        operation_id="createKbEvalDataset",
        status_code=201,
        response_model=EvalDatasetInfo,
    )
    async def create_dataset(
        data: CreateEvalDatasetRequest,
        request: Request,
        session: Session,
        actor: Editor,
    ):
        dataset = await session.scalar(
            insert(KbEvalDataset)
            .values(**data.model_dump(), created_by_id=actor.id)
            .on_conflict_do_nothing(index_elements=[KbEvalDataset.name])
            .returning(KbEvalDataset)
        )
        if dataset is None:
            raise _dataset_exists()
        audit(
            session,
            request,
            actor.id,
            "kb.eval_dataset.create",
            "eval_dataset",
            dataset.id,
        )
        return (await _dataset_infos(session, [dataset]))[0]

    @router.patch(
        "/datasets/{dataset_id}",
        operation_id="updateKbEvalDataset",
        response_model=EvalDatasetInfo,
    )
    async def update_dataset(
        dataset_id: UUID,
        data: UpdateEvalDatasetRequest,
        request: Request,
        session: Session,
        actor: Editor,
    ):
        dataset = await _get(session, KbEvalDataset, dataset_id, "dataset", lock=True)
        for name, value in data.model_dump(exclude_unset=True).items():
            setattr(dataset, name, value)
        try:
            await session.flush()
        except IntegrityError as exc:
            if getattr(exc.orig, "sqlstate", None) == "23505":
                raise _dataset_exists() from exc
            raise
        await session.refresh(dataset)
        audit(
            session,
            request,
            actor.id,
            "kb.eval_dataset.update",
            "eval_dataset",
            dataset_id,
        )
        return (await _dataset_infos(session, [dataset]))[0]

    @router.delete(
        "/datasets/{dataset_id}", operation_id="deleteKbEvalDataset", status_code=204
    )
    async def delete_dataset(
        dataset_id: UUID, request: Request, session: Session, actor: Editor
    ):
        dataset = await _get(session, KbEvalDataset, dataset_id, "dataset", lock=True)
        await session.delete(dataset)
        audit(
            session,
            request,
            actor.id,
            "kb.eval_dataset.delete",
            "eval_dataset",
            dataset_id,
        )

    @router.post(
        "/datasets/{dataset_id}/items",
        operation_id="createKbEvalItem",
        status_code=201,
        response_model=EvalItemInfo,
    )
    async def create_item(
        dataset_id: UUID,
        data: CreateEvalItemRequest,
        request: Request,
        session: Session,
        actor: Editor,
    ):
        await _get(session, KbEvalDataset, dataset_id, "dataset", lock=True)
        item = KbEvalItem(dataset_id=dataset_id, **data.model_dump())
        session.add(item)
        await session.flush()
        audit(
            session,
            request,
            actor.id,
            "kb.eval_item.create",
            "eval_item",
            item.id,
            dataset_id=str(dataset_id),
        )
        return item

    @router.patch(
        "/items/{item_id}", operation_id="updateKbEvalItem", response_model=EvalItemInfo
    )
    async def update_item(
        item_id: UUID,
        data: UpdateEvalItemRequest,
        request: Request,
        session: Session,
        actor: Editor,
    ):
        item = await _get(session, KbEvalItem, item_id, "item", lock=True)
        for name, value in data.model_dump(exclude_unset=True).items():
            setattr(item, name, value)
        audit(
            session,
            request,
            actor.id,
            "kb.eval_item.update",
            "eval_item",
            item_id,
            dataset_id=str(item.dataset_id),
        )
        return item

    @router.delete("/items/{item_id}", operation_id="deleteKbEvalItem", status_code=204)
    async def delete_item(
        item_id: UUID, request: Request, session: Session, actor: Editor
    ):
        item = await _get(session, KbEvalItem, item_id, "item", lock=True)
        await session.delete(item)
        audit(
            session,
            request,
            actor.id,
            "kb.eval_item.delete",
            "eval_item",
            item_id,
            dataset_id=str(item.dataset_id),
        )

    @router.post(
        "/datasets/{dataset_id}/runs",
        operation_id="runKbEvaluation",
        status_code=201,
        response_model=EvalRunInfo,
    )
    async def run_evaluation(
        dataset_id: UUID,
        data: TriggerEvalRunRequest,
        request: Request,
        actor: Editor,
    ):
        def audit_start(session: Session, run: KbEvalRun) -> None:
            audit(
                session,
                request,
                actor.id,
                "kb.eval_run.trigger",
                "eval_run",
                run.id,
                dataset_id=str(dataset_id),
            )

        return await run_eval_dataset(
            request.app.state.db.session_factory,
            request.app.state.model_hub,
            dataset_id,
            data,
            triggered_by_id=actor.id,
            on_started=audit_start,
        )

    return router
