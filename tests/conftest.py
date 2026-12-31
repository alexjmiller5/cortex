import pytest


@pytest.fixture(autouse=True)
def no_publish_hook_from_the_caller(monkeypatch):
    """The developer's own CORTEX_PUBLISH_HOOK must never run for a test review."""
    monkeypatch.delenv("CORTEX_PUBLISH_HOOK", raising=False)
    monkeypatch.delenv("CORTEX_CLOSE_HOOK", raising=False)
    monkeypatch.delenv("CORTEX_REPLY_TO_COMMAND", raising=False)
    monkeypatch.delenv("CORTEX_REPLY_TO", raising=False)
