"""Offline edits: kept on the device, merged with other devices' edits when they send."""

import json
import queue
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from cortex.server import make_server
from cortex.store import Store
from test_server import CHROME, browser_result, publish, server  # noqa: F401

pytestmark = pytest.mark.skipif(not CHROME, reason="needs Chrome or Chromium")

# `offline` lives in sessionStorage so it survives a reload; `server` is another device.
PAGE = r"""<html><body>
<p data-item="pick" data-choices="yes|no|maybe">Pick</p>
<p data-item="many" data-choices="a|b|c" data-multiple>Many</p>
<p data-item="why" data-input="why?">Why</p>
<script>
const real = window.fetch;
const net = (v) => sessionStorage.setItem("net", v);
window.fetch = async (url, o) => {
  const mode = sessionStorage.getItem("net");
  if (mode === "offline" || (mode === "no-saves" && o?.method)) throw new TypeError("Failed to fetch");
  if (mode === "no-polls" && String(url).includes("wait=")) throw new TypeError("Failed to fetch");
  const r = await real(String(url).replace(/wait=\d+/, "wait=0"), o);
  if (mode === "lost-reply" && o?.method === "PUT") throw new TypeError("Failed to fetch");
  return r;
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const api = location.pathname.replace("/r/", "/api/reviews/").replace(/\/$/, "");
const server = {
  read: async () => (await real(api)).json(),
  put: (patch) => real(`${api}/state`, { method: "PUT", body: JSON.stringify(patch) }),
  post: (action) => real(`${api}/${action}`, { method: "POST" }),
  replace: () => real(`${api}/files`, { method: "PUT", body: JSON.stringify({ files: { "index.html": btoa(document.documentElement.outerHTML) } }) }),
};
const button = (text, scope = document) => [...scope.querySelectorAll("button")].find((b) => b.textContent.trim() === text);
const slot = (item) => document.querySelector(`[data-for="${item}"]`);
const type = (box, text) => { box.focus(); box.value = text; box.dispatchEvent(new Event("input")); };
const general = () => document.querySelector(".vd-general");
const note = (item, text) => {
  slot(item).querySelector(".vd-note").click();
  document.querySelector(".vd-sheet textarea").value = text;
  document.querySelector(".vd-sheet .vd-primary").click();
};
const online = async () => { net("online"); dispatchEvent(new Event("online")); await pause(1500); };
const done = () => { button("Done").click(); button("Send").click(); };
const bar = () => document.querySelector(".vd-status").textContent;
const finish = async (extra = {}) => {
  document.body.dataset.result = JSON.stringify({ state: await server.read(), general: general().value, bar: bar(),
    outbox: Object.keys(localStorage).filter((k) => k.includes("outbox")), ...extra });
};
(async () => {
  while (!document.querySelector(".vd-bar .vd-general")) await pause(20);
  const step = Number(sessionStorage.getItem("step") || 0);
  sessionStorage.setItem("step", step + 1);
  const reload = () => location.reload();
  SCRIPT
})().catch((e) => { document.body.dataset.result = JSON.stringify({ error: String(e) }); });
</script></body></html>"""


def run(server, tmp_path, script, initial=None):  # noqa: F811
    base, store = server
    review = publish(base, files={"index.html": PAGE.replace("SCRIPT", script).encode()})
    if initial:
        store.update(review["id"], initial)
    result = browser_result(review["url"], tmp_path, 12000)
    assert "error" not in result, result
    return result


def texts(result):
    return sorted(c["text"] for c in result["state"]["comments"])


def test_offline_edits_survive_a_reload_and_send_on_reconnect(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  if (step === 0) {
    net("offline");
    button("no", slot("pick")).click(); button("b", slot("many")).click();
    type(slot("why").querySelector("textarea"), "because");
    note("pick", "a note"); type(general(), "overall");
    await pause(900);
    sessionStorage.setItem("seen", JSON.stringify([bar(), (await server.read()).version]));
    const before = localStorage.getItem(`cortex:outbox:${api.split("/").at(-1)}`);
    sessionStorage.setItem("kept", before); net("no-saves"); return reload();
  }
  const shown = [slot("pick").querySelector(".vd-picked")?.textContent, slot("why").querySelector("textarea").value,
                 general().value, document.querySelectorAll(".vd-pin").length];
  await online();
  await finish({ shown, seen: JSON.parse(sessionStorage.getItem("seen")), kept: JSON.parse(sessionStorage.getItem("kept")) });
""",
    )
    bar, version = result["seen"]
    assert "offline, saved on this device" in bar and version == 1
    assert len(result["kept"]) == 5
    assert result["shown"] == ["no", "because", "overall", 1]
    state = result["state"]
    assert state["answers"]["pick"]["choice"] == "no"
    assert state["answers"]["many"]["choices"] == ["b"]
    assert state["answers"]["why"]["text"] == "because"
    assert state["general"] == "overall" and texts(result) == ["a note"]
    assert state["status"] == "open" and result["outbox"] == []


def test_done_offline_is_kept_and_sends_on_reconnect(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  net("offline"); note("pick", "offline note"); done(); await pause(600);
  const held = [bar(), (await server.read()).status, document.querySelector(".vd-sent-help").textContent];
  await online(); await finish({ held });
""",
    )
    assert result["held"][:2] == ["saved on this device, not sent yet", "open"]
    assert "back online" in result["held"][2]
    assert result["state"]["status"] == "done" and result["bar"] == "sent to the agent"
    assert texts(result) == ["offline note"] and result["outbox"] == []


def test_both_devices_edits_are_kept(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  net("offline");
  note("why", "mine"); note("pick", "shared, my version");
  type(general(), "start\\n\\nmy part"); button("b", slot("many")).click(); button("a", slot("many")).click();
  await pause(600);
  await server.put({ general: "start\\n\\ntheir part", answers: { many: { choices: ["a", "c"] }, why: { text: "their reason" } },
    comments: [{ item: "pick", text: "shared, their version", at: "t1" }, { item: "pick", text: "theirs", at: "t0" }] });
  await online(); const box = general().value;
  type(general(), box + " and more"); await pause(900); await finish({ box });
""",
        {
            "general": "start",
            "answers": {"many": {"choices": ["a"]}},
            "comments": [{"item": "pick", "text": "shared", "at": "t1"}],
        },
    )
    assert texts(result) == ["mine", "shared, their version\n\nshared, my version", "theirs"]
    state = result["state"]
    # the box being typed in is left alone, and typing on does not drop the other device's text
    assert result["box"] == "start\n\nmy part"
    assert state["general"] == "start\n\nmy part and more\n\ntheir part"
    assert state["answers"]["many"]["choices"] == ["b", "c"]
    assert state["answers"]["why"]["text"] == "their reason"


@pytest.mark.parametrize(
    "theirs, expected", [("2000-01-01T00:00:00Z", "no"), ("2999-01-01T00:00:00Z", "maybe")]
)
def test_the_later_pick_wins(server, tmp_path, theirs, expected):  # noqa: F811
    result = run(
        server,
        tmp_path,
        f"""
  net("offline"); button("no", slot("pick")).click(); await pause(600);
  await server.put({{ answers: {{ pick: {{ choice: "maybe", picked_at: "{theirs}" }} }} }});
  await online(); await finish();
""",
    )
    assert result["state"]["answers"]["pick"]["choice"] == expected


@pytest.mark.parametrize("finished", ["server.post('close')", "server.put({status:'done'})"])
@pytest.mark.parametrize(
    "mine, status",
    [("note('pick', 'late')", "open"), ("note('pick', 'late'); done()", "done"), ("done()", None)],
)
def test_edits_reopen_a_finished_review(server, tmp_path, finished, mine, status):  # noqa: F811
    result = run(
        server,
        tmp_path,
        f"""
  net("offline"); {mine}; await pause(600);
  await {finished}; const before = await server.read();
  await online(); await finish({{ before }});
""",
    )
    state, before = result["state"], result["before"]
    assert result["outbox"] == []
    if status is None:  # nothing new to tell the agent
        assert state["version"] == before["version"] and state["status"] == before["status"]
    else:
        assert state["status"] == status and texts(result) == ["late"]
        assert status == "open" or state["done_at"] != before["done_at"]


def test_offline_done_does_not_finish_a_page_the_agent_replaced(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  if (step === 0) {
    net("offline"); note("pick", "about round one"); done(); await pause(600);
    await server.replace(); return online();
  }
  await pause(500); await finish();
""",
    )
    assert result["state"]["status"] == "open" and result["state"]["revision"] == 2
    assert texts(result) == ["about round one"] and result["outbox"] == []


def test_a_save_whose_reply_was_lost_is_not_applied_twice(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  net("lost-reply"); type(general(), "first"); note("pick", "once"); await pause(600);
  net("offline"); type(general(), "the first one"); await pause(600);
  await online(); await finish();
""",
    )
    assert result["state"]["general"] == "the first one" and texts(result) == ["once"]


def test_a_note_deleted_here_stays_when_it_was_edited_elsewhere(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  net("offline");
  for (const item of ["pick", "why"]) { slot(item).querySelector(".vd-note").click(); document.querySelector(".vd-danger").click(); }
  await pause(600);
  await server.put({ comments: [{ item: "pick", text: "edited", at: "t1" }, { item: "why", text: "old", at: "t2" }] });
  await online(); await finish();
""",
        {
            "comments": [
                {"item": "pick", "text": "old", "at": "t1"},
                {"item": "why", "text": "old", "at": "t2"},
            ]
        },
    )
    assert texts(result) == ["edited"]


def test_two_online_devices_saving_at_once_keep_both_notes(server, tmp_path):  # noqa: F811
    result = run(
        server,
        tmp_path,
        """
  net("no-polls");
  await server.put({ comments: [{ item: "pick", text: "theirs", at: "t1" }], general: "theirs" });
  note("pick", "mine"); await pause(900); await finish();
""",
    )
    assert texts(result) == ["mine", "theirs"] and result["state"]["general"] == "theirs"


def test_a_stale_version_is_refused(server):  # noqa: F811
    base, store = server
    rid = publish(base)["id"]
    url = f"{base}/api/reviews/{rid}/state"
    assert httpx.put(url, json={"version": 1, "general": "a"}).status_code == 200
    assert httpx.put(url, json={"version": 1, "general": "b"}).status_code == 409
    assert store.get(rid)["general"] == "a"
    assert httpx.put(url, json={"general": "c"}).status_code == 200


FEED_PAGE = b"""<html><body><h1>Report</h1><script>
const real = window.fetch;
window.fetch = (u, o) => real(String(u).replace(/wait=\\d+/, "wait=0"), o);
</script></body></html>"""
DRIVER = r"""<html><body><iframe src="/feed" width="1200" height="900"></iframe><script>
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const real = window.fetch; window.fetch = (u, o) => real(String(u).replace(/wait=\d+/, "wait=0"), o);
(async () => {
  const outer = document.querySelector("iframe");
  const doc = () => outer.contentDocument;
  while (!doc()?.querySelector(".vd-feed-frame")?.cortexControls?.querySelector(".vd-primary")) await pause(20);
  const frame = doc().querySelector(".vd-feed-frame");
  const online = outer.contentWindow.fetch;
  const cut = async () => { throw new TypeError("Failed to fetch"); };
  outer.contentWindow.fetch = cut; frame.contentWindow.fetch = cut;
  frame.cortexControls.querySelector(".vd-primary").click();
  await pause(400);
  const banner = doc().querySelector(".vd-unsent");
  const held = { posts: doc().querySelectorAll(".vd-feed-post").length, banner: banner.hidden ? null : banner.textContent };
  outer.contentWindow.fetch = online;
  outer.contentWindow.dispatchEvent(new Event("online"));
  await pause(1000);
  document.body.dataset.result = JSON.stringify({ held, cleared: banner.hidden });
})();
</script></body></html>"""


def test_got_it_offline_in_the_feed_leaves_the_feed_and_sends_later(server, tmp_path):  # noqa: F811
    base, store = server
    report = publish(base, files={"index.html": FEED_PAGE})
    driver = publish(base, files={"index.html": DRIVER.encode()})
    store.close(driver["id"])
    result = browser_result(driver["url"], tmp_path, 8000)
    assert result["held"]["posts"] == 0
    assert result["held"]["banner"].startswith("1 review is saved on this device")
    assert result["cleared"] and store.get(report["id"])["status"] == "done"


# Real time and a real outage: each visit is a new Chrome on the same profile, and
# reports to a second server because Cortex itself is down for one of them.
OUTAGE_PAGE = r"""<html><body><h1>Report</h1><script>
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const button = () => document.querySelector(".vd-submit-action");
(async () => {
  // the first visit alone has to be enough
  const kept = async () => (await caches.match(location.pathname)) && (await caches.match("/_cortex/cortex.js"));
  if (!navigator.serviceWorker.controller) { await navigator.serviceWorker.ready; while (!await kept()) await pause(50); }
  while (!document.querySelector(".vd-bar .vd-general")) await pause(20);
  const general = document.querySelector(".vd-general"), shown = general.value;
  const up = await fetch("/api/reviews").then(() => true, () => false);
  if (!up) {
    general.value = shown + ", then offline"; general.dispatchEvent(new Event("input"));
    button().click();
  }
  for (let i = 0; i < 100 && !(up ? !localStorage.length || !Object.keys(localStorage).some((k) => k.includes("outbox"))
    : document.querySelector(".vd-status").textContent.includes("not sent yet")); i++) await pause(50);
  await pause(300);
  navigator.sendBeacon("REPORT", JSON.stringify({ up, shown, bar: document.querySelector(".vd-status").textContent }));
})();
</script></body></html>"""


@pytest.fixture
def visit(tmp_path):
    """Open a URL in Chrome and return what its page reports."""
    reports = queue.Queue()

    class Collector(BaseHTTPRequestHandler):
        def do_POST(self):
            reports.put(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    collector = ThreadingHTTPServer(("127.0.0.1", 0), Collector)
    threading.Thread(target=collector.serve_forever, daemon=True).start()

    def open_page(url):
        # an extension installed by policy can open its own tab over the tested one
        args = ["--headless", "--no-first-run", "--disable-extensions"]
        args += [f"--user-data-dir={tmp_path}/chrome", url]
        chrome = subprocess.Popen(
            [CHROME, "--remote-debugging-port=0", *args], stderr=subprocess.DEVNULL
        )
        try:
            return reports.get(timeout=30)
        finally:
            chrome.terminate()  # lets Chrome write its profile
            chrome.wait(10)

    yield open_page, f"http://127.0.0.1:{collector.server_address[1]}/"
    collector.shutdown()


def test_got_it_during_an_outage_survives_closing_the_browser(tmp_path, visit):
    open_page, report_url = visit
    store = Store(tmp_path / "store")

    def start(port=0):
        srv = make_server(store, "127.0.0.1", port)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv

    srv = start()
    port = srv.server_address[1]
    base = f"http://127.0.0.1:{port}"
    assert httpx.get(f"{base}/_cortex/sw.js").headers["Service-Worker-Allowed"] == "/"
    page = OUTAGE_PAGE.replace("REPORT", report_url).encode()
    review = publish(base, files={"index.html": page})
    store.update(review["id"], {"general": "saved online"})
    assert open_page(review["url"])["shown"] == "saved online"

    srv.shutdown()
    srv.server_close()
    offline = open_page(review["url"])
    assert offline == {
        "up": False,
        "shown": "saved online",
        "bar": "saved on this device, not sent yet",
    }
    assert store.get(review["id"])["status"] == "open"

    srv = start(port)
    try:
        assert open_page(review["url"])["bar"] == "sent to the agent"
        state = store.get(review["id"])
        assert state["status"] == "done" and state["general"] == "saved online, then offline"
    finally:
        srv.shutdown()
