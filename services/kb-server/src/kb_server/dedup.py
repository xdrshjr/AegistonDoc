import hashlib
import random
import re
import unicodedata
from collections.abc import Sequence
from functools import lru_cache
from urllib.parse import urlsplit, urlunsplit

PRIME = 2**61 - 1
CJK = r"[\u3400-\u9fff\uf900-\ufaff]+"
TOKEN = re.compile(CJK + r"|[a-z0-9]+|[^\W_]|[+=×÷±≤≥∑√]")


def compute_sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def compute_metadata_fingerprint(
    title: str, doi: str | None, external_id: str | None, source_url: str
) -> str:
    canonical = re.sub(
        r"^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)", "", (doi or "").strip().casefold()
    )
    if canonical:
        key = "doi:" + canonical
    elif external_id and external_id.strip():
        key = "id:" + external_id.strip()
    else:
        parts = urlsplit(source_url.strip())
        url = urlunsplit(
            (
                parts.scheme.lower(),
                parts.netloc.lower(),
                parts.path.rstrip("/"),
                parts.query,
                "",
            )
        )
        key = "title:" + " ".join(title.casefold().split()) + "\n" + url
    return compute_sha256(key.encode())


def extract_shingles(text: str, k: int = 3) -> set[str]:
    if k < 1:
        raise ValueError("k must be positive")
    shingles = set()
    previous = ""
    for token in TOKEN.findall(unicodedata.normalize("NFKC", text).casefold()):
        if re.fullmatch(CJK, token):
            shingles.update(token[i : i + k] for i in range(max(1, len(token) - k + 1)))
            previous = ""
        else:
            shingles.add(token)
            if previous:
                shingles.add(previous + " " + token)
            previous = token
    return shingles


@lru_cache(maxsize=8)
def _permutations(count: int):
    rng = random.Random(9361)
    return [(rng.randrange(1, PRIME), rng.randrange(PRIME)) for _ in range(count)]


def compute_minhash(text: str, num_perm: int = 64) -> list[int]:
    hashes = [
        int.from_bytes(hashlib.blake2b(s.encode(), digest_size=8).digest())
        for s in extract_shingles(text)
    ]
    if not hashes:
        return []
    return [
        min((a * h + b) % PRIME for h in hashes) for a, b in _permutations(num_perm)
    ]


def jaccard_similarity(sig_a: Sequence[int], sig_b: Sequence[int]) -> float:
    if not sig_a or len(sig_a) != len(sig_b):
        return 0.0
    return sum(a == b for a, b in zip(sig_a, sig_b)) / len(sig_a)


def is_near_duplicate(
    sig_a: Sequence[int], sig_b: Sequence[int], threshold: float = 0.85
) -> bool:
    return bool(
        sig_a
        and len(sig_a) == len(sig_b)
        and jaccard_similarity(sig_a, sig_b) >= threshold
    )
