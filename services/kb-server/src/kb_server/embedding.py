import math
from array import array
from dataclasses import dataclass

import httpx
from langchain_core.embeddings import Embeddings
from openai import OpenAIError
from shared_py.ai_hub import ModelHub
from shared_py.model_slots import StoredSlot

from .models import KB_EMBEDDING_DIM

EMBEDDING_ERRORS = (OpenAIError, httpx.HTTPError, TimeoutError, ValueError)


@dataclass(frozen=True)
class ResolvedEmbedding:
    client: Embeddings
    model_name: str
    slot: StoredSlot | None = None


async def resolve_embedding_model(hub: ModelHub) -> ResolvedEmbedding:
    resolve = getattr(hub, "resolve_embeddings", None)
    if resolve is not None:
        embeddings, slot = await resolve("embedding")
        return ResolvedEmbedding(embeddings, slot.model_name, slot)
    embeddings = await hub.get_embeddings("embedding")
    model_name = (
        getattr(embeddings, "model", None)
        or getattr(embeddings, "model_name", None)
        or ""
    )
    return ResolvedEmbedding(embeddings, model_name)


def validate_embedding_vector(vector: list[float]) -> None:
    message = (
        f"Embedding must be a finite, nonzero {KB_EMBEDDING_DIM}-dimensional vector"
    )
    try:
        stored = array("f", vector)
    except (OverflowError, TypeError) as exc:
        raise ValueError(message) from exc
    if (
        len(stored) != KB_EMBEDDING_DIM
        or not all(map(math.isfinite, stored))
        or not any(stored)
    ):
        raise ValueError(message)
