import argparse
import asyncio
import sys
from collections.abc import Sequence
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
from pydantic import ValidationError
from redis.asyncio import Redis
from shared_py import KbSettings, get_kb_settings
from shared_py.ai_hub import ModelHub
from shared_py.auth.security import AuthError
from shared_py.db.session import DatabaseManager
from sqlalchemy import select

from .eval_schemas import TriggerEvalRunRequest
from .evaluation import (
    DEFAULT_GOLDEN_DATASET_NAME,
    build_eval_report,
    run_eval_dataset,
    seed_default_eval_dataset,
)
from .models import KbEvalDataset
from .retrieval_schemas import CHANNELS


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="kb-eval-benchmark",
        description="Run a knowledge base evaluation and export its report.",
    )
    parser.add_argument("--dataset-name", default=DEFAULT_GOLDEN_DATASET_NAME)
    parser.add_argument(
        "--seed",
        action="store_true",
        help="Initialize and use the built-in dataset if the requested dataset is missing.",
    )
    parser.add_argument("--top-k", type=int, default=6)
    parser.add_argument(
        "--channels",
        default=",".join(CHANNELS),
        help="Comma-separated retrieval channels.",
    )
    parser.add_argument("--no-rerank", action="store_true")
    parser.add_argument("--approved-only", action="store_true")
    parser.add_argument("--no-ragas", action="store_true")
    parser.add_argument("--format", choices=("markdown", "json"), default="markdown")
    parser.add_argument(
        "--output", type=Path, help="Write a UTF-8 report to this path."
    )
    return parser


async def run_benchmark_cli(
    argv: Sequence[str],
    *,
    settings: KbSettings | None = None,
    model_hub: ModelHub | None = None,
) -> str:
    parser = _parser()
    args = parser.parse_args(argv)
    try:
        config = TriggerEvalRunRequest.model_validate(
            {
                "top_k": args.top_k,
                "channels": [channel.strip() for channel in args.channels.split(",")],
                "use_rerank": not args.no_rerank,
                "approved_only": args.approved_only,
                "prefer_ragas": not args.no_ragas,
            }
        )
    except ValidationError as exc:
        parser.error(str(exc))

    settings = settings if settings is not None else get_kb_settings()
    async with AsyncExitStack() as resources:
        db = DatabaseManager(settings.database_url)
        resources.push_async_callback(db.dispose)
        async with db.session_factory.begin() as session:
            dataset = await session.scalar(
                select(KbEvalDataset).where(KbEvalDataset.name == args.dataset_name)
            )
            if dataset is None and args.seed:
                dataset = await seed_default_eval_dataset(session)
            if dataset is None:
                raise AuthError(
                    404, "KB_EVAL_DATASET_NOT_FOUND", "Evaluation dataset not found"
                )

        if model_hub is None:
            cache = await resources.enter_async_context(
                Redis.from_url(settings.redis_url)
            )
            upstream = await resources.enter_async_context(httpx.AsyncClient())
            model_hub = ModelHub(settings, db.session_factory, cache, upstream)
        run = await run_eval_dataset(db.session_factory, model_hub, dataset.id, config)
        report = build_eval_report(dataset, run)

    content = (
        report.markdown
        if args.format == "markdown"
        else report.model_dump_json(indent=2) + "\n"
    )
    if args.output is not None:
        args.output.write_text(content, encoding="utf-8", newline="\n")
    else:
        sys.stdout.write(content)
    return content


def main() -> None:
    try:
        asyncio.run(run_benchmark_cli(sys.argv[1:]))
    except AuthError as exc:
        raise SystemExit(f"{exc.code}: {exc.detail}") from exc
