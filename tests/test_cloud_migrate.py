import json
import runpy
from pathlib import Path

import httpx

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "cloud-migrate.py"


def test_retries_only_a_bounded_ambiguous_operator_request():
    tool = runpy.run_path(str(SCRIPT))
    requests = []

    def reply(request):
        requests.append((request.method, request.url.path, json.loads(request.content)))
        if len(requests) == 1:
            raise httpx.ReadTimeout("ambiguous acknowledgement")
        return httpx.Response(200, json={"mode": "importing"})

    with httpx.Client(base_url="https://example.test", transport=httpx.MockTransport(reply)) as api:
        assert tool["call"](api, "POST", "/begin", json={"digest": "synthetic"}).json() == {
            "mode": "importing"
        }
    assert requests == [("POST", "/_migration/begin", {"digest": "synthetic"})] * 2


def test_an_attachment_may_exceed_the_manifest_limit_but_not_the_file_limit():
    import base64

    import pytest

    tool = runpy.run_path(str(SCRIPT))

    def snapshot(size):
        blob = base64.b64encode(b"x" * size).decode()
        entry = {"base64": blob, "sha256": "0" * 64, "bytes": size}
        return {"reviews": [{"state": {"id": "a", "number": 1}, "files": {"big.png": entry}}]}

    tool["checked_size"](snapshot(2 * 1024**2))
    with pytest.raises(ValueError, match="attachment exceeds"):
        tool["checked_size"](snapshot(tool["MAX_FILE"] + 1))
