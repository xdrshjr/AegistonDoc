from fastapi import HTTPException
from kb_server.models import KB_EMBEDDING_DIM
from kb_server.review_schemas import Box, TripleFields
from pydantic import BaseModel

BGE_M3_MODEL = "bge-m3"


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


async def embed_chunks(chunks, model_hub):
    if not chunks:
        return []
    model = await model_hub.get_embeddings("embedding")
    vectors = await model.aembed_documents([chunk.content for chunk in chunks])
    if len(vectors) != len(chunks):
        raise ValueError(
            f"Embedding count mismatch: expected {len(chunks)}, got {len(vectors)}"
        )
    for vector in vectors:
        if len(vector) != KB_EMBEDDING_DIM:
            raise ValueError(
                f"Embedding dimension mismatch: expected {KB_EMBEDDING_DIM}, got {len(vector)}"
            )
    name = getattr(model, "model", None)
    if isinstance(name, str) and name.rsplit("/", 1)[-1].casefold() != BGE_M3_MODEL:
        raise ValueError(
            f"Embedding model mismatch: expected {BGE_M3_MODEL}, got {name}"
        )
    return vectors
