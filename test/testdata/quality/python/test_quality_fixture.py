"""Test-side fixture: spaced parametrize ids and a skipped test."""

import pytest


@pytest.mark.parametrize(
    ("a", "b", "want"),
    [pytest.param(1, 2, 3, id="named-first"), pytest.param(4, 5, 9, id="named-second")],
    ids=["list id one", "list id two"],
)
def test_trivial_add(a: int, b: int, want: int) -> None:
    assert a + b == want


@pytest.mark.skipif(True, reason="skipif exercises static skip detection")
@pytest.mark.xfail(reason="xfail exercises static skip detection")
def test_marked_case() -> None:
    assert False


@pytest.mark.skip(reason="skipped to exercise skip detection")
def test_skipped_case() -> None:
    assert False


def test_importorskip_case() -> None:
    pytest.importorskip("shape_fixture_module", reason="exercises static importorskip detection")
