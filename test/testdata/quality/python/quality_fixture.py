"""Python side of the cross-language quality conformance corpus.

Category labels name what each declaration exercises.
"""

from __future__ import annotations

from math import floor as whole
from dataclasses import dataclass
from typing import Protocol, overload

from qualitypkg import helper as _helper
from qualitypkg.support import boost  # noqa: F401  # re-exported via __all__

__all__ = ["TrivialAdd", "Classify", "SuppressedExample"]


# trivial: cyclomatic complexity 1.
def TrivialAdd(a: int, b: int) -> int:
    return a + b


# high complexity: if / elif / for with boolean chain.
def Classify(a: int, b: int, c: int, tags: list[str]) -> str:
    if a > 0 and b > 0 and c > 0:
        return "all-positive"
    elif a > 0 or b > 0:
        return "some-positive"
    elif a < 0:
        return "a-negative"
    count = 0
    for tag in tags:
        if tag == "x" or tag == "y":
            count += 1
        elif tag == "z" and count > 2:
            count += 2
    while count > 10:
        count -= 3
    if count > 3:
        return "many"
    return "few"


# UseWrapScore gives the private wrapper exactly one caller.
def UseWrapScore(a: int) -> int:
    return _wrap_score(a)


# one-call wrapper: forwards to _helper_score.
def _wrap_score(a: int) -> int:
    return _helper_score(a)


# UseDoubleWrapScore gives the two-call wrapper exactly one caller.
def UseDoubleWrapScore(a: int) -> int:
    return _double_wrap_score(a)


# two-call wrapper: calls its helper twice, so it is not a pass-through.
def _double_wrap_score(a: int) -> int:
    return _helper_score(a) + _helper_score(a + 1)


def _helper_score(a: int) -> int:
    return a * 2


# dead: never referenced anywhere.
def _dead_unreferenced() -> int:
    return 42


# referenced from a lambda, so it must not be reported dead.
def _callback_referenced() -> int:
    return 7


def UseCallbacks(values: list[int]) -> int:
    fn = lambda: _callback_referenced()
    return sum(v + fn() for v in values)


# single-use field-only parameter bag (no methods, one signature occurrence).
class _Bag:
    base: int
    delta: int


def ApplyBag(bag: _Bag) -> int:
    return bag.base + bag.delta


# ordinary record with a method, so it must not be flagged as a parameter bag.
class ScoreLedger:
    def __init__(self) -> None:
        self.total = 0

    def add(self, v: int) -> None:
        self.total += v


def UseLedger() -> int:
    ledger = ScoreLedger()
    ledger.add(whole(3.7))
    ledger.add(_helper.boost(2))
    return ledger.total


# suppression directive for the conformance corpus.
def SuppressedExample(a: int) -> int:  # type: ignore[override]
    return a + 1


# nested lambda and boolean short-circuits.
def NestedClosureScore(values: list[int]) -> int:
    return sum(v for v in values if (v % 2 == 0 or v > 3) and v != 1)


# plain ternary expression handling.
def TernaryGate(a: int, b: int) -> str:
    return "positive" if a > 0 else ("both" if b > 0 else "neither")


# try/except/finally, including a caught and a re-raised error.
def TryBranchScore(value: object) -> int:
    try:
        if not isinstance(value, int):
            raise ValueError("expected an integer")
        return value
    except ValueError:
        return 0
    finally:
        pass


@dataclass(frozen=True)
class _BoundaryBag:
    base: int
    delta: int


class _ProtocolBag(Protocol):
    base: int
    delta: int


def UseBoundaryBag(bag: _BoundaryBag) -> int:
    return bag.base + bag.delta


def UseProtocolBag(bag: _ProtocolBag) -> int:
    return bag.base + bag.delta


@overload
def OverloadedTotal(first: int) -> int: ...


@overload
def OverloadedTotal(first: int, second: int) -> int: ...


def OverloadedTotal(first: int, second: int | None = None) -> int:
    if second is None:
        return first
    return first + second


class NestedOuter:
    class NestedInner:
        @staticmethod
        def boost(value: int) -> int:
            return value * 3


def UseNestedClass() -> int:
    return NestedOuter.NestedInner.boost(2)


class LedgerDescriptor:
    @classmethod
    def identity(cls, value: int) -> int:
        return value


def UseDecoratedBoundaries(value: int) -> int:
    return LedgerDescriptor.identity(value)
