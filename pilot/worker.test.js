import { afterAll, beforeEach, expect, mock, test } from "bun:test";

mock.module("./assets.js", () => ({ default: { "apple-touch-icon.png": "", "sw.js": "" } }));
const { default: worker } = await import("./worker.js");
const { Database } = await import("bun:sqlite");
const sql = name => Bun.file(new URL(name, import.meta.url)).text();
const schema = [await sql("./schema.sql"), await sql("./migration.sql"), await sql("./notify.sql")].join("\n");

const realFetch = globalThis.fetch;
const label = "pane 7 <tab:3>";
let sqlite, env, ctx, pending, notices, hookStatus;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(schema);
  const files = new Map();
  const statement = (text, args = []) => ({
    bind: (...values) => statement(text, values),
    first: async () => sqlite.query(text).get(...args),
    all: async () => ({ results: sqlite.query(text).all(...args) }),
    run: async () => ({ meta: { changes: sqlite.query(text).run(...args).changes } }),
  });
  env = {
    LOCAL_PILOT: "1", ACCESS_AUDIENCE: "pilot",
    NOTIFY_URL: "https://hook.example.test/hooks/any", NOTIFY_TOKEN: "fixture-token",
    REVIEWS: { prepare: statement },
    FILES: {
      put: async (key, bytes) => { files.set(key, bytes); },
      get: async key => files.has(key) ? { body: files.get(key) } : null,
      delete: async () => {},
    },
  };
  pending = [];
  ctx = { access: { aud: "pilot" }, waitUntil: promise => pending.push(promise) };
  notices = [];
  hookStatus = 204;
  globalThis.fetch = async (url, init) => {
    notices.push({ url, authorization: init.headers.Authorization, body: JSON.parse(init.body) });
    if (hookStatus === "down") throw new TypeError("connection refused");
    return new Response(null, { status: hookStatus });
  };
});
afterAll(() => { globalThis.fetch = realFetch; });

const call = (method, path, body) => worker.fetch(
  new Request("https://cortex.example.test" + path, { method, body: body && JSON.stringify(body) }), env, ctx,
);
const settle = () => Promise.allSettled(pending.splice(0));
const page = { "index.html": btoa("<html><head></head><body><h1 data-item='a'>Q</h1></body></html>") };
async function publish(reply_to = label) {
  const response = await call("POST", "/api/reviews", { title: "T", files: page, reply_to });
  expect(response.status).toBe(201);
  return (await response.json()).id;
}
const show = async id => (await call("GET", "/api/reviews/" + id)).json();
async function finish(id) {
  const response = await call("PUT", "/api/reviews/" + id + "/state", { status: "done" });
  await settle();
  return response;
}
// The scheduled retry leaves the first minute to the send that the save started.
const age = (id, ms) => sqlite.query("UPDATE reviews SET state=json_set(state,'$.done_at',?) WHERE id=?")
  .run(new Date(Date.now() - ms).toISOString(), id);
const retry = () => worker.scheduled({}, env, ctx);

test("the reply-to label is stored and returned, never rendered", async () => {
  const id = await publish();
  expect((await show(id)).reply_to).toBe(label);
  for (const path of ["/r/" + id + "/", "/", "/list", "/feed"])
    expect(await (await call("GET", path)).text()).not.toContain("pane 7");
  expect((await call("POST", "/api/reviews", { files: page, reply_to: "x".repeat(601) })).status).toBe(400);
  expect((await call("POST", "/api/reviews", { files: page, reply_to: 7 })).status).toBe(400);
  expect((await show(await publish("x".repeat(600)))).reply_to).toHaveLength(600);
});

test("done sends one notice with the token and the label, and records delivery", async () => {
  const id = await publish();
  expect(notices).toEqual([]);
  expect((await finish(id)).status).toBe(200);
  expect(notices).toEqual([{
    url: env.NOTIFY_URL, authorization: "Bearer fixture-token", body: { key: id, to: label },
  }]);
  expect((await show(id)).notified_at).toBeString();
  await call("PUT", "/api/reviews/" + id + "/state", { general: "later note", status: "done" });
  await settle();
  age(id, 120000);
  await retry();
  expect(notices).toHaveLength(1);
});

test("no notice without a label or without a notify URL", async () => {
  await finish(await publish(null));
  env.NOTIFY_URL = "";
  const id = await publish();
  await finish(id);
  age(id, 120000);
  await retry();
  expect(notices).toEqual([]);
});

test("a failed notice never fails the save, and the schedule retries until it is delivered", async () => {
  const id = await publish();
  for (hookStatus of [500, "down"]) {
    const response = await finish(id);
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("done");
    expect((await show(id)).notified_at).toBeNull();
    await call("PUT", "/api/reviews/" + id + "/state", { status: "open" });
  }
  await finish(id);
  await call("PUT", "/api/reviews/" + id + "/state", { general: "a later autosave" });
  await settle();
  expect(notices).toHaveLength(3);
  await retry();
  expect(notices).toHaveLength(3);
  age(id, 120000);
  await retry();
  expect(notices).toHaveLength(4);
  hookStatus = 204;
  await retry();
  expect(notices).toHaveLength(5);
  expect((await show(id)).notified_at).toBeString();
  await retry();
  expect(notices).toHaveLength(5);
});

test("retries stop after 24 hours", async () => {
  hookStatus = 500;
  const id = await publish();
  await finish(id);
  age(id, 25 * 3600000);
  await retry();
  expect(notices).toHaveLength(1);
});

test("production retries record delivery under the write fence, and a fenced store sends nothing", async () => {
  hookStatus = 500;
  const id = await publish();
  await finish(id);
  age(id, 120000);
  hookStatus = 204;
  env.PRODUCTION = "1";
  await retry();
  expect(notices).toHaveLength(1);
  sqlite.exec("UPDATE migration SET mode='live',epoch=4");
  await retry();
  await retry();
  expect(notices).toHaveLength(2);
});

test("a review reopened and finished again notifies again, keeping its label unless a new one is sent", async () => {
  const id = await publish();
  await finish(id);
  await call("PUT", "/api/reviews/" + id + "/files", { files: page });
  expect(await show(id)).toMatchObject({ status: "open", reply_to: label, notified_at: null });
  await finish(id);
  expect(notices.map(notice => notice.body.to)).toEqual([label, label]);
  await call("PUT", "/api/reviews/" + id + "/files", { files: page, reply_to: "elsewhere" });
  await finish(id);
  expect(notices.at(-1).body).toEqual({ key: id, to: "elsewhere" });
  await call("PUT", "/api/reviews/" + id + "/state", { status: "open" });
  await finish(id);
  expect(notices).toHaveLength(4);
  expect((await call("PUT", "/api/reviews/" + id + "/files", { files: page, reply_to: "x".repeat(601) })).status).toBe(400);
});

test("done_after lists the reviews finished since a time", async () => {
  const before = new Date(Date.now() - 1000).toISOString();
  const id = await publish();
  await publish();
  await finish(id);
  const list = async value => (await call("GET", "/api/reviews?done_after=" + encodeURIComponent(value))).json();
  const { reviews } = await list(before);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toMatchObject({ id, status: "done", reply_to: label, done_at: (await show(id)).done_at });
  expect((await list(new Date(Date.now() + 1000).toISOString())).reviews).toEqual([]);
  expect((await call("GET", "/api/reviews?done_after=yesterday")).status).toBe(400);
  expect((await (await call("GET", "/api/reviews")).json()).reviews).toHaveLength(2);
});

test("a save merged into an older version is refused and changes nothing", async () => {
  const id = await publish();
  const put = body => call("PUT", "/api/reviews/" + id + "/state", body);
  expect((await put({ version: 1, general: "first" })).status).toBe(200);
  expect((await put({ version: 1, general: "second", status: "done" })).status).toBe(409);
  await settle();
  expect(await show(id)).toMatchObject({ version: 2, general: "first", status: "open" });
  expect(notices).toEqual([]);
  expect((await put({ general: "a client without versions" })).status).toBe(200);
});

test("clearing a pick also clears when it was picked", async () => {
  const id = await publish();
  const put = answers => call("PUT", "/api/reviews/" + id + "/state", { answers });
  await put({ a: { choice: "yes", picked_at: "2027-01-01T00:00:00.000Z", defaulted: false } });
  await put({ a: { choice: null } });
  expect((await show(id)).answers).toEqual({});
});

test("only the service worker may cover the whole site", async () => {
  const scope = async name => (await call("GET", "/_cortex/" + name)).headers.get("Service-Worker-Allowed");
  expect(await scope("sw.js")).toBe("/");
  expect(await scope("apple-touch-icon.png")).toBeNull();
});
