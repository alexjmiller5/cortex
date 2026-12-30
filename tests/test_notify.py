"""Finished reviews notify a hook: the reply-to label, delivery, retries and catch-up."""

import base64
import json
import threading
import time
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from cortex.main import cli
from cortex.server import make_server, send_notices
from cortex.store import Store, now, stamp

PAGE = b"<html><body><h1 data-item='a' data-choices='yes|no'>Q</h1></body></html>"
LABEL = "pane 7 <tab:3>"
TOKEN = "fixture-token"
TOLD = "the page's agent is told when it is finished"


@pytest.fixture
def hook():
    """A receiver that records each notice and answers with `status`."""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            srv.seen.append((self.path, self.headers["Authorization"], body))
            self.send_response(srv.status)
            self.send_header("Content-Length", "0")
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    srv.seen, srv.status = [], 204
    srv.url = f"http://127.0.0.1:{srv.server_address[1]}/hooks/any"
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.shutdown()


def start(store, *notify):
    srv = make_server(store, "127.0.0.1", 0, *notify)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


@pytest.fixture
def server(tmp_path, hook):
    store = Store(tmp_path / "state")
    srv, base = start(store, hook.url, TOKEN)
    yield base, store
    srv.shutdown()


def publish(base, reply_to=LABEL, **extra):
    body = {"title": "T", "files": {"index.html": base64.b64encode(PAGE).decode()}, **extra}
    if reply_to is not None:
        body["reply_to"] = reply_to
    return httpx.post(f"{base}/api/reviews", json=body)


def put(base, rid, **patch):
    return httpx.put(f"{base}/api/reviews/{rid}/state", json=patch)


def until(condition, seconds=3.0):
    deadline = time.monotonic() + seconds
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert condition()


def test_the_reply_to_label_is_stored_and_returned_never_rendered(server):
    base, _ = server
    rid = publish(base).json()["id"]
    assert httpx.get(f"{base}/api/reviews/{rid}").json()["reply_to"] == LABEL
    for path in (f"/r/{rid}/", "/", "/list", "/feed"):
        assert "pane 7" not in httpx.get(base + path).text
    assert publish(base, "x" * 601).status_code == 400
    assert publish(base, 7).status_code == 400
    assert publish(base, "x" * 600).status_code == 201


def test_done_sends_one_notice_with_the_token_and_label_and_records_delivery(server, hook):
    base, store = server
    rid = publish(base).json()["id"]
    assert put(base, rid, status="done").status_code == 200
    until(lambda: store.get(rid)["notified_at"])
    assert hook.seen == [("/hooks/any", f"Bearer {TOKEN}", {"key": rid, "to": LABEL})]
    put(base, rid, general="later note", status="done")
    send_notices(store, hook.url, TOKEN)
    assert len(hook.seen) == 1


def test_no_notice_without_a_label_or_a_notify_url(tmp_path, server, hook):
    base, store = server
    put(base, publish(base, None).json()["id"], status="done")
    send_notices(store, hook.url, TOKEN)
    quiet, quiet_base = start(Store(tmp_path / "quiet"))
    assert put(quiet_base, publish(quiet_base).json()["id"], status="done").status_code == 200
    time.sleep(0.2)
    quiet.shutdown()
    assert hook.seen == []


def test_a_failed_notice_never_fails_the_save_and_is_retried_until_delivered(server, hook):
    base, store = server
    hook.status = 500
    rid = publish(base).json()["id"]
    saved = put(base, rid, status="done")
    assert saved.status_code == 200 and saved.json()["status"] == "done"
    until(lambda: len(hook.seen) == 1)
    send_notices(store, hook.url, TOKEN)
    assert len(hook.seen) == 2 and store.get(rid)["notified_at"] is None
    hook.status = 204
    send_notices(store, hook.url, TOKEN)
    assert len(hook.seen) == 3 and store.get(rid)["notified_at"]
    send_notices(store, hook.url, TOKEN)
    assert len(hook.seen) == 3


def test_an_unreachable_hook_never_fails_the_save(tmp_path):
    store = Store(tmp_path)
    srv, base = start(store, "http://127.0.0.1:9/hooks/any", TOKEN)
    rid = publish(base).json()["id"]
    assert put(base, rid, status="done").json()["status"] == "done"
    send_notices(store, "http://127.0.0.1:9/hooks/any", TOKEN)
    assert store.get(rid)["notified_at"] is None
    srv.shutdown()


def test_retries_stop_after_24_hours(tmp_path, hook):
    store = Store(tmp_path)
    rid = store.create("T", None, {"index.html": PAGE}, LABEL)
    store.update(rid, {"status": "done"})
    store.states[rid]["done_at"] = stamp(now() - timedelta(hours=25))
    send_notices(store, hook.url, TOKEN)
    assert hook.seen == []
    store.states[rid]["done_at"] = stamp(now() - timedelta(hours=23))
    send_notices(store, hook.url, TOKEN)
    assert len(hook.seen) == 1


def test_reopened_and_finished_again_notifies_again_keeping_its_label(server, hook):
    base, store = server
    rid = publish(base).json()["id"]
    put(base, rid, status="done")
    until(lambda: store.get(rid)["notified_at"])
    files = {"index.html": base64.b64encode(PAGE).decode()}
    assert httpx.put(f"{base}/api/reviews/{rid}/files", json={"files": files}).json()["reopened"]
    state = store.get(rid)
    assert (state["status"], state["reply_to"], state["notified_at"]) == ("open", LABEL, None)
    put(base, rid, status="done")
    until(lambda: len(hook.seen) == 2)
    assert [body["to"] for _, _, body in hook.seen] == [LABEL, LABEL]
    renamed = {"files": files, "reply_to": "elsewhere"}
    httpx.put(f"{base}/api/reviews/{rid}/files", json=renamed)
    put(base, rid, status="done")
    until(lambda: len(hook.seen) == 3)
    assert hook.seen[-1][2] == {"key": rid, "to": "elsewhere"}
    until(lambda: store.get(rid)["notified_at"])
    put(base, rid, status="open")
    put(base, rid, status="done")
    until(lambda: len(hook.seen) == 4)
    too_long = {"files": files, "reply_to": "x" * 601}
    assert httpx.put(f"{base}/api/reviews/{rid}/files", json=too_long).status_code == 400
    assert store.get(rid)["reply_to"] == "elsewhere"


def test_the_label_and_delivery_record_survive_a_restart(tmp_path, hook):
    store = Store(tmp_path)
    rid = store.create("T", None, {"index.html": PAGE}, LABEL)
    store.update(rid, {"status": "done"})
    send_notices(store, hook.url, TOKEN)
    send_notices(Store(tmp_path), hook.url, TOKEN)
    assert len(hook.seen) == 1 and Store(tmp_path).get(rid)["reply_to"] == LABEL


def test_done_after_lists_the_reviews_finished_since_a_time(server):
    base, store = server
    before = stamp(now() - timedelta(seconds=1))
    rid = publish(base).json()["id"]
    publish(base)
    put(base, rid, status="done")
    listed = httpx.get(f"{base}/api/reviews", params={"done_after": before}).json()["reviews"]
    assert len(listed) == 1
    expected = {"id": rid, "status": "done", "reply_to": LABEL}
    assert expected.items() <= listed[0].items()
    assert listed[0]["done_at"] == store.get(rid)["done_at"]
    later = stamp(now() + timedelta(seconds=1))
    assert httpx.get(f"{base}/api/reviews", params={"done_after": later}).json()["reviews"] == []
    assert httpx.get(f"{base}/api/reviews", params={"done_after": "yesterday"}).status_code == 400
    assert len(httpx.get(f"{base}/api/reviews").json()["reviews"]) == 2


@pytest.fixture
def review(server, tmp_path, monkeypatch):
    base, store = server
    monkeypatch.setenv("CORTEX_URL", base)
    page = tmp_path / "index.html"
    page.write_bytes(PAGE)
    return str(page), store


def run(capsys, *argv):
    code = cli(list(argv))
    out = capsys.readouterr()
    return code, out.out, out.err


def test_publish_sends_the_reply_to_label_and_says_the_agent_is_told(review, capsys, monkeypatch):
    page, store = review
    monkeypatch.setenv("CORTEX_REPLY_TO", LABEL)
    code, out, err = run(capsys, "publish", page)
    rid = out.strip().rstrip("/").rsplit("/", 1)[1]
    assert code == 0 and TOLD in err.splitlines()
    assert json.loads(run(capsys, "show", rid)[1])["reply_to"] == LABEL
    store.update(rid, {"status": "done"})
    monkeypatch.delenv("CORTEX_REPLY_TO")
    assert run(capsys, "update", rid, page)[0] == 0
    assert store.get(rid)["reply_to"] == LABEL
    monkeypatch.setenv("CORTEX_REPLY_TO", "elsewhere")
    assert run(capsys, "update", rid, page)[0] == 0
    assert store.get(rid)["reply_to"] == "elsewhere"


def test_publish_stays_quiet_without_a_label_or_with_a_hook(review, capsys, monkeypatch):
    page, store = review
    code, out, err = run(capsys, "publish", page)
    assert code == 0 and TOLD not in err
    assert store.get(out.strip().rstrip("/").rsplit("/", 1)[1])["reply_to"] is None
    monkeypatch.setenv("CORTEX_REPLY_TO", LABEL)
    monkeypatch.setenv("CORTEX_PUBLISH_HOOK", "echo armed")
    code, _, err = run(capsys, "publish", page)
    assert code == 0 and "armed" in err and TOLD not in err
