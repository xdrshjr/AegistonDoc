from collections import deque
from collections.abc import Iterable
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from .models import KbGlossaryTerm


@dataclass(frozen=True)
class Term:
    canonical_name: str
    aliases: tuple[str, ...]
    category: str
    unit: str = ""


DEFAULT_SIGNAL_PROCESSING_TERMS = (
    Term("信噪比", ("SNR", "Signal-to-Noise Ratio"), "metric", "dB"),
    Term("误码率", ("BER", "Bit Error Rate"), "metric"),
    Term("噪声系数", ("NF", "Noise Figure"), "metric", "dB"),
    Term("无杂散动态范围", ("SFDR",), "metric", "dBc"),
    Term("误差矢量幅度", ("EVM",), "metric", "%"),
    Term("正交频分复用", ("OFDM",), "algorithm"),
    Term("快速傅里叶变换", ("FFT",), "algorithm"),
    Term("有限冲激响应滤波", ("FIR",), "algorithm"),
    Term("最小均方算法", ("LMS",), "algorithm"),
    Term("多重信号分类算法", ("MUSIC",), "algorithm"),
    Term("恒虚警率检测", ("CFAR",), "algorithm"),
    Term("自动增益控制", ("AGC",), "algorithm"),
    Term("模数转换器", ("ADC",), "device"),
    Term("AD9361", (), "device"),
    Term("USRP", (), "device"),
    Term("IEEE 802.11", (), "standard"),
)


def _key(value):
    return " ".join(value.strip().split()).lower()


def _word(char):
    return char.isascii() and (char.isalnum() or char == "_")


@dataclass(eq=False)
class _Node:
    children: dict[str, "_Node"] = field(default_factory=dict)
    fallback: "_Node | None" = None
    terminal: tuple[int, str] | None = None
    output: "_Node | None" = None


class KeywordTrie:
    def __init__(self, aliases: dict[str, str]):
        self.root = _Node()
        for alias, canonical in aliases.items():
            node = self.root
            for char in alias:
                node = node.children.setdefault(char, _Node())
            node.terminal = (len(alias), canonical)

        queue = deque(self.root.children.values())
        for node in queue:
            node.fallback = self.root
        while queue:
            node = queue.popleft()
            for char, child in node.children.items():
                fallback = node.fallback or self.root
                while fallback.fallback is not None and char not in fallback.children:
                    fallback = fallback.fallback
                child.fallback = fallback.children.get(char, self.root)
                child.output = (
                    child.fallback if child.fallback.terminal else child.fallback.output
                )
                queue.append(child)

    def longest_matches(self, text: str) -> dict[int, tuple[int, str]]:
        """Scan once, retaining the longest whole-keyword match at each start."""
        matches = {}
        node = self.root
        for index, raw in enumerate(text):
            char = raw.lower()
            while node.fallback is not None and char not in node.children:
                node = node.fallback
            node = node.children.get(char, self.root)
            end = index + 1
            if end < len(text) and _word(raw) and _word(text[end]):
                continue
            candidate = node if node.terminal else node.output
            while candidate is not None:
                assert candidate.terminal is not None
                size, canonical = candidate.terminal
                start = end - size
                if not (start and _word(text[start - 1]) and _word(text[start])):
                    matches[start] = (end, canonical)
                candidate = candidate.output
        return matches


class GlossaryNormalizer:
    def __init__(self, terms: Iterable[Term] = DEFAULT_SIGNAL_PROCESSING_TERMS):
        self.aliases = {
            _key(alias): term.canonical_name
            for term in terms
            for alias in (term.canonical_name, *term.aliases)
            if alias.strip()
        }
        self.trie = KeywordTrie(self.aliases)

    def normalize_term(self, name: str) -> str:
        return self.aliases.get(_key(name), name.strip())

    def normalize_text(self, text: str) -> tuple[str, list[str]]:
        matches = self.trie.longest_matches(text)
        parts = []
        terms = {}
        start = 0
        while start < len(text):
            match = matches.get(start)
            if match:
                start, canonical = match
                terms[canonical] = None
                parts.append(canonical)
            else:
                parts.append(text[start])
                start += 1
        return "".join(parts), list(terms)

    def canonical_metric_key(
        self, subject_name: str, predicate: str, object_name: str
    ) -> str:
        return "::".join(
            _key(self.normalize_term(name)).upper()
            for name in (subject_name, predicate, object_name)
        )


async def seed_default_glossary(session: AsyncSession) -> None:
    await session.execute(
        insert(KbGlossaryTerm)
        .values(
            [
                {
                    "canonical_name": t.canonical_name,
                    "aliases": list(t.aliases),
                    "category": t.category,
                    "unit": t.unit,
                }
                for t in DEFAULT_SIGNAL_PROCESSING_TERMS
            ]
        )
        .on_conflict_do_nothing(index_elements=[KbGlossaryTerm.canonical_name])
    )


async def load_glossary_normalizer(session: AsyncSession) -> GlossaryNormalizer:
    terms = {t.canonical_name: t for t in DEFAULT_SIGNAL_PROCESSING_TERMS}
    for row in await session.scalars(
        select(KbGlossaryTerm).order_by(KbGlossaryTerm.canonical_name)
    ):
        terms.pop(row.canonical_name, None)
        if row.review_status != "rejected":
            terms[row.canonical_name] = Term(
                row.canonical_name, tuple(row.aliases), row.category, row.unit
            )
    return GlossaryNormalizer(terms.values())
