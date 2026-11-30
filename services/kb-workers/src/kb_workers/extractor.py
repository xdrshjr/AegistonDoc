import math

from fastapi import HTTPException
from kb_server.models import KB_EMBEDDING_DIM
from kb_server.review_schemas import Box, TripleFields
from pydantic import BaseModel


class ExtractedTriple(TripleFields):
    pass


class TripleExtractionResult(BaseModel):
    triples: list[ExtractedTriple]


class SourcedTriple(ExtractedTriple):
    chunk_index: int
    page_no: int
    bbox: Box | None


async def extract_triples_for_chunks(chunks, model_hub, normalizer):
    try:
        model = await model_hub.get_chat_model("kg_extract")
    except HTTPException as exc:
        if exc.status_code in (404, 409):
            for chunk in chunks:
                chunk.structured_data["kg_status"] = "unconfigured"
            return []
        raise
    extractor = model.with_structured_output(TripleExtractionResult)
    triples = []
    for chunk in chunks:
        result = await extractor.ainvoke(
            [
                {
                    "role": "system",
                    "content": "Extract only signal-processing relationships explicitly supported by the supplied passage. Preserve units and measurement conditions. Return an empty list when unsupported.",
                },
                {"role": "user", "content": chunk.content},
            ]
        )
        for triple in TripleExtractionResult.model_validate(result).triples:
            fields = triple.model_dump()
            for key in ("subject_name", "object_name"):
                fields[key] = normalizer.normalize_term(fields[key])
            triples.append(
                SourcedTriple(
                    **fields,
                    chunk_index=chunk.chunk_index,
                    page_no=chunk.page_no,
                    bbox=chunk.bbox,
                )
            )
    return triples


async def resolve_embedding_model(model_hub):
    resolve = getattr(model_hub, "resolve_embeddings", None)
    if resolve is not None:
        embeddings, slot = await resolve("embedding")
        return embeddings, slot.model_name
    embeddings = await model_hub.get_embeddings("embedding")
    model_name = (
        getattr(embeddings, "model", None)
        or getattr(embeddings, "model_name", None)
        or ""
    )
    return embeddings, model_name


async def embed_chunks(
    chunks, model_hub, *, embedding_model=None
) -> list[list[float] | None]:
    result: list[list[float] | None] = [None] * len(chunks)
    non_empty = [index for index, chunk in enumerate(chunks) if chunk.content.strip()]
    if not non_empty:
        return result
    if embedding_model is None:
        embedding_model = await resolve_embedding_model(model_hub)
    embeddings, _ = embedding_model
    vectors = await embeddings.aembed_documents(
        [chunks[index].content for index in non_empty]
    )
    if len(vectors) != len(non_empty):
        raise ValueError(
            f"Embedding count mismatch: expected {len(non_empty)}, got {len(vectors)}"
        )
    for index, vector in zip(non_empty, vectors, strict=True):
        if len(vector) != KB_EMBEDDING_DIM:
            raise ValueError(
                f"Embedding dimension mismatch: expected {KB_EMBEDDING_DIM}, got {len(vector)}"
            )
        if not all(map(math.isfinite, vector)) or not any(vector):
            raise ValueError("Embedding vector must be finite and nonzero")
        result[index] = vector
    return result
