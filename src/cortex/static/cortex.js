/* Cortex client: turns a published page into a review form.
 *
 * Page contract (what the agent writes):
 *   [data-item="id"]                   something to answer or annotate
 *   [data-choices="a|b|c"]             pick one; data-default picks the recommendation (else the first)
 *   [data-choices][data-multiple]      pick any; data-default="a|c" recommends several
 *   [data-input]                       free text answer
 * Everything else is annotatable in comment mode (tap any element).
 * Done sends only what the reviewer touched; the accept buttons are the way to
 * take a recommendation. A page with nothing to answer gets "Got it" instead.
 *
 * Every edit goes to an outbox in localStorage first and leaves it when the
 * server has it, so edits survive reloads and time offline. `state` is always
 * merge(remote, outbox): the server's copy with the unsent edits on top.
 */
(() => {
  const id = location.pathname.split("/")[2];
  const api = `/api/reviews/${id}`;
  const feedFrame = window.frameElement?.classList.contains("vd-feed-frame") ? window.frameElement : null;
  if (feedFrame) document.body.classList.add("vd-feed-embedded");
  let state = null;
  let remote = null;
  let offline = false;
  let saveTimer = null;
  let commentMode = false;
  let finishing = false;
  let submitHeld = false;

  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.append(c);
    return node;
  };

  const confirmDialog = (title, details, label, action, cancelLabel = "Cancel", shortcut = false) => {
    const dialogDocument = feedFrame ? window.parent.document : document;
    dialogDocument.querySelectorAll(".vd-confirm").forEach((dialog) => { dialog.close(); dialog.remove(); });
    const dialog = el("dialog", { class: "vd-sheet vd-confirm", "aria-labelledby": "vd-confirm-title" });
    const dismiss = () => { dialog.close(); dialog.remove(); };
    dialog.addEventListener("close", () => dialog.remove());
    dialog.append(
      el("div", { class: "vd-sheet-head", id: "vd-confirm-title" }, title),
      ...details,
      el("div", { class: "vd-row" },
        el("button", { type: "button", onclick: dismiss, autofocus: "" }, cancelLabel),
        el("button", { type: "button", class: `vd-primary${shortcut ? " vd-send-shortcut" : ""}`, ...(shortcut ? { "aria-keyshortcuts": "Enter Meta+Enter", "aria-label": label } : {}), onclick: () => { dismiss(); action(); } }, label))
    );
    if (shortcut) { dialog.dataset.reviewSend = id; dialog.addEventListener("keydown", reviewKey); }
    dialogDocument.body.append(dialog);
    dialog.showModal();
  };

  // --- outbox: one localStorage entry per review, {"<kind>:<key>": edit} ------

  const outboxKey = (review) => `cortex:outbox:${review}`;
  const memory = {}; // holds the edits when the browser refuses storage
  const readBox = (review) => {
    if (memory[review]) return structuredClone(memory[review]);
    try { return JSON.parse(localStorage.getItem(outboxKey(review))) || {}; } catch { return {}; }
  };
  const writeBox = (review, box) => {
    try {
      if (Object.keys(box).length) localStorage.setItem(outboxKey(review), JSON.stringify(box));
      else localStorage.removeItem(outboxKey(review));
      delete memory[review];
    } catch { memory[review] = structuredClone(box); }
  };
  const unsentReviews = () => {
    try { return Object.keys(localStorage).filter((k) => k.startsWith(outboxKey(""))).map((k) => k.slice(outboxKey("").length)); } catch { return []; }
  };
  const unsent = (review) => Object.keys(readBox(review)).length > 0;

  // Three-way merge of a text, by paragraph: text changed on both sides keeps both versions.
  // `sent` is a value whose save got no reply, so the server may already hold it.
  const mergeText = (server, { base, value, sent }) => {
    const framed = `\n\n${server}\n\n`;
    const has = (text) => !!text && framed.includes(`\n\n${text}\n\n`);
    if (has(sent)) base = sent;
    if (server === base || value.startsWith(server)) return value;
    if (has(base) && !(value.includes(base) && has(value))) {
      const merged = framed.replace(`\n\n${base}\n\n`, () => `\n\n${value}\n\n`).slice(2, -2);
      return value ? merged : merged.trim();
    }
    return !value || has(value) ? server : `${server}\n\n${value}`;
  };

  const splitField = (field) => [field.slice(0, field.indexOf(":")), field.slice(field.indexOf(":") + 1)];
  const valueOf = (from, field) => {
    const [kind, key] = splitField(field);
    if (kind === "general") return from.general || "";
    if (kind === "note") return from.comments.find((c) => c.at === key)?.text || "";
    if (kind === "text") return from.answers[key]?.text || "";
    if (kind === "choices") return from.answers[key]?.choices || [];
    if (kind === "choice") return from.answers[key]?.choice ?? null;
    return from.status;
  };
  const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  const contentDiffers = (a, b) => ["answers", "comments", "general"].some((k) => differs(a[k], b[k]));

  const merge = (from, box) => {
    const next = structuredClone(from);
    for (const [field, edit] of Object.entries(box)) {
      const [kind, key] = splitField(field);
      if (kind === "general") next.general = mergeText(next.general || "", edit);
      else if (kind === "note") {
        // a note is identified by its creation time; a deleted note is one with no text
        const i = next.comments.findIndex((c) => c.at === key);
        const text = mergeText(next.comments[i]?.text || "", edit);
        if (i < 0) { if (text) next.comments.push({ ...edit.note, text }); }
        else if (text) next.comments[i] = { ...next.comments[i], text };
        else next.comments.splice(i, 1);
      } else if (kind !== "status") {
        const answer = { ...next.answers[key], defaulted: edit.defaulted ?? false };
        if (kind === "text") answer.text = mergeText(answer.text || "", edit);
        else if (kind === "choices") {
          // my picks and unpicks, on top of theirs
          const theirs = answer.choices || [];
          answer.choices = edit.order.filter((c) =>
            (edit.value.includes(c) === edit.base.includes(c) ? theirs : edit.value).includes(c));
        } else {
          // one pick only: when both sides changed it, the later click stands
          if ((answer.choice ?? null) !== edit.base && answer.picked_at > edit.at) continue;
          if (edit.value === null) for (const k of ["choice", "picked_at", "defaulted"]) delete answer[k];
          else Object.assign(answer, { choice: edit.value, picked_at: edit.at });
        }
        if (Object.keys(answer).length) next.answers[key] = answer;
        else delete next.answers[key];
      }
    }
    const finish = box["status:"];
    const edited = contentDiffers(from, next);
    // Done on a page the agent has since replaced does not count for the new page.
    if (finish && finish.revision === from.revision) {
      if (finish.value === "open" || from.status !== "closed" || edited) next.status = finish.value;
    } else if (edited) next.status = "open"; // the agent has not seen these edits
    return next;
  };

  // Notes are told apart by creation time; give one to any that lacks it.
  const dated = (review) => {
    review.comments?.forEach((c, i) => { c.at ??= `note-${i}`; });
    return review;
  };
  const request = async (url, options) => {
    let r;
    // a dead connection that still looks connected counts as offline too
    try { r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000), ...options }); }
    catch { throw Object.assign(new Error("offline"), { offline: true }); }
    if (r.status === 409) return null;
    if (!r.ok) throw Object.assign(new Error(`request failed: ${r.status}`), { signedOut: r.type === "opaqueredirect" });
    return dated(await r.json());
  };

  // Send a review's outbox. Every save names the version it was merged into; the
  // server refuses (409) if another device saved since, and the merge runs again.
  const sync = async (review, known = null) => {
    const url = `/api/reviews/${review}`;
    // an earlier save got no reply: see whether it landed before sending again
    if (Object.values(readBox(review)).some((edit) => "sent" in edit)) known = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const from = known || await request(url);
      known = null;
      if (!from) continue;
      const box = readBox(review);
      const next = merge(from, box);
      const edited = contentDiffers(from, next);
      let saved = from;
      if (edited || next.status !== from.status) {
        if (from.status !== "open") {
          known = await request(`${url}/reopen`, { method: "POST" });
          continue;
        }
        for (const edit of Object.values(box)) edit.sent = edit.value;
        writeBox(review, box);
        const patch = { version: from.version };
        if (next.status !== from.status) patch.status = next.status;
        if (differs(from.comments, next.comments)) patch.comments = next.comments;
        if (differs(from.general, next.general)) patch.general = next.general;
        for (const key of Object.keys({ ...from.answers, ...next.answers })) {
          const before = from.answers[key], after = next.answers[key];
          if (differs(before, after)) (patch.answers ||= {})[key] =
            { ...after, ...(before?.choice && !after?.choice ? { choice: null } : {}) };
        }
        saved = await request(`${url}/state`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
        });
        if (!saved) continue;
      }
      const latest = readBox(review);
      for (const [field, edit] of Object.entries(box)) {
        if (!differs(latest[field], edit)) delete latest[field];
        else if (latest[field]) { latest[field].base = edit.value; delete latest[field].sent; }
      }
      writeBox(review, latest);
      return saved;
    }
    throw new Error("the review keeps changing");
  };

  // --- index ---------------------------------------------------------------

  const bootIndex = () => {
    const index = document.querySelector(".vd-index");
    const list = document.querySelector("#vd-list"), feed = document.querySelector("#vd-feed");
    document.body.classList.add("vd-index-page");
    let feedReady = false, feedFocus = null, activePost = null;
    const clearFoldSpace = () => { feed.style.paddingBottom = ""; };
    // Keep the clicked header still only until the reader next navigates.
    addEventListener("wheel", clearFoldSpace, { passive: true });
    addEventListener("touchmove", clearFoldSpace, { passive: true });
    addEventListener("keydown", (event) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
          && !event.target.closest("textarea,input,select,[contenteditable]")) clearFoldSpace();
    });
    const bulk = el("div", { class: "vd-feed-actions", role: "group", "aria-label": "Fold feed reviews" },
      ...["Collapse", "Expand"].map((label) => el("button", {
        type: "button", "data-feed-fold": label.toLowerCase(), "aria-controls": "vd-feed",
        onclick: () => {
          const expanded = label === "Expand";
          feed.querySelectorAll(".vd-post-toggle").forEach((button) => {
            if ((button.getAttribute("aria-expanded") === "true") !== expanded) button.click();
          });
        }
      }, `${label} all`)));
    feed.prepend(bulk);
    const sidebar = el("aside", { class: "vd-feed-sidebar", "aria-label": "Current review", hidden: "" });
    const jump = el("select", { "aria-label": "Jump to review", class: "vd-feed-jump" });
    sidebar.append(jump); document.body.append(sidebar);
    const widthToggle = el("button", { type: "button", class: "vd-width-toggle", onclick: () => applyWidth(!index.classList.contains("vd-full-width")) });
    index.querySelector(".vd-view-switch").append(widthToggle);
    const applyWidth = (wide) => {
      index.classList.toggle("vd-full-width", wide);
      widthToggle.textContent = wide ? "Centered view" : "Full width";
      widthToggle.setAttribute("aria-label", wide ? "Use centered layout" : "Use full width layout");
      widthToggle.setAttribute("aria-pressed", String(wide));
      try { localStorage.setItem("cortex:full-width", String(wide)); } catch {}
      feed.querySelectorAll("iframe").forEach((f) => f.cortexSetWidth?.(wide));
    };
    let initialWide = true;
    try { initialWide = localStorage.getItem("cortex:full-width") !== "false"; } catch {}
    applyWidth(initialWide);
    const syncRail = () => {
      const collapsed = !!sidebar.querySelector(".vd-bar.vd-collapsed");
      sidebar.classList.toggle("vd-collapsed", collapsed);
      document.body.classList.toggle("vd-pane-collapsed", collapsed);
    };
    const activate = (post) => {
      const previous = activePost?.querySelector("iframe");
      if (previous && previous !== post?.querySelector("iframe") && previous.cortexControls) previous.contentDocument.body.append(previous.cortexControls);
      activePost = post;
      if (post && innerWidth < 1024) post.append(sidebar);
      else if (sidebar.parentNode !== document.body) document.body.append(sidebar);
      const frame = post?.querySelector("iframe"), controls = frame?.cortexControls;
      sidebar.querySelectorAll(".vd-bar").forEach((node) => { if (node !== controls) node.remove(); });
      if (controls && controls.parentNode !== sidebar) sidebar.append(controls);
      sidebar.hidden = !controls || feed.hidden;
      jump.value = post?.dataset.review || "";
      feed.querySelectorAll(".vd-feed-post").forEach((p) => p.classList.toggle("vd-active-post", p === post));
      syncRail();
    };
    const visiblePost = () => {
      if (feed.hidden || (sidebar.contains(document.activeElement) && document.activeElement.matches("textarea"))) return;
      const posts = [...feed.querySelectorAll(".vd-feed-post")].filter((p) => !p.querySelector("iframe").hidden);
      const line = Math.min(160, innerHeight / 3);
      activate(posts.find((p) => p.getBoundingClientRect().bottom > line) || posts.at(-1));
    };
    jump.addEventListener("change", () => {
      const post = [...feed.querySelectorAll(".vd-feed-post")].find((p) => p.dataset.review === jump.value);
      if (!post) return;
      post.querySelector("iframe").hidden = false;
      clearFoldSpace();
      post.querySelector(".vd-post-toggle").setAttribute("aria-expanded", "true");
      post.querySelector(".vd-post-toggle").textContent = "Collapse";
      post.querySelector(".vd-post-toggle").setAttribute("aria-label", `Collapse ${post.querySelector("h2 a").textContent}`);
      activate(post); post.scrollIntoView({ block: "start" });
    });
    addEventListener("scroll", visiblePost, { passive: true });
    addEventListener("resize", () => activate(activePost));
    sidebar.addEventListener("focusout", () => requestAnimationFrame(visiblePost));
    document.addEventListener("focusin", (event) => { if (sidebar.contains(event.target)) feedFocus = event.target; });
    document.addEventListener("keydown", (e) => {
      if (feed.hidden || document.querySelector(".vd-confirm[open]")) return;
      activePost?.querySelector("iframe").cortexKey?.(e);
    });
    document.addEventListener("keyup", (e) => {
      feed.querySelectorAll("iframe").forEach((frame) => frame.cortexKeyUp?.(e));
    });
    const emptyFeed = () => {
      const hasPosts = !!feed.querySelector(".vd-feed-post");
      feed.querySelector(".vd-feed-empty").hidden = hasPosts;
      bulk.querySelectorAll("button").forEach((button) => { button.disabled = !hasPosts; });
    };
    const mountPost = (row) => {
      if (feed.querySelector(`[data-review="${row.dataset.review}"]`)) return;
      const link = row.querySelector("a");
      const post = el("article", { class: "vd-feed-post", "data-review": row.dataset.review });
      const frame = el("iframe", { class: "vd-feed-frame", src: link.getAttribute("href"), title: link.textContent, hidden: "" });
      const title = el("a", { href: link.getAttribute("href"), target: "_blank", rel: "noopener" }, link.textContent);
      const fold = el("button", { type: "button", class: "vd-post-toggle", "aria-label": `Expand ${link.textContent}`, "aria-expanded": "false", "aria-controls": `vd-post-${row.dataset.review}`,
        onclick: () => {
          const top = fold.getBoundingClientRect().top;
          if (!frame.hidden) {
            feed.style.paddingBottom = `${parseFloat(feed.style.paddingBottom || 0) + post.getBoundingClientRect().height}px`;
          }
          frame.hidden = !frame.hidden;
          // The pane belongs to the folded post, even with its notes still focused (Safari).
          if (frame.hidden && activePost === post) { activate(null); visiblePost(); }
          // An open review above may have taken the pane and moved this header.
          const scroll = Math.max(0, scrollY + fold.getBoundingClientRect().top - top);
          const padding = parseFloat(feed.style.paddingBottom || 0);
          const naturalHeight = document.documentElement.scrollHeight - padding;
          feed.style.paddingBottom = `${Math.max(0, scroll + innerHeight - naturalHeight)}px`;
          // Hiding the frame can clamp scroll before the final padding is applied.
          if (scrollY !== scroll) scrollTo(0, scroll);
          fold.setAttribute("aria-expanded", String(!frame.hidden));
          fold.textContent = frame.hidden ? "Expand" : "Collapse";
          fold.setAttribute("aria-label", `${frame.hidden ? "Expand" : "Collapse"} ${link.textContent}`);
          if (!frame.hidden && !activePost) activate(post);
        }
      }, "Expand");
      frame.id = `vd-post-${row.dataset.review}`;
      post.append(el("h2", {}, title, fold), frame);
      frame.addEventListener("cortex:controls", () => {
        frame.cortexSetWidth?.(index.classList.contains("vd-full-width"));
        if (!frame.hidden && (!activePost || activePost === post)) activate(post);
      });
      frame.addEventListener("cortex:controls-change", syncRail);
      frame.addEventListener("cortex:width", (event) => applyWidth(event.detail.wide));
      frame.addEventListener("load", () => {
        const body = frame.contentDocument?.body;
        if (!body) return;
        frame.contentWindow.addEventListener("wheel", clearFoldSpace, { passive: true });
        frame.contentWindow.addEventListener("touchmove", clearFoldSpace, { passive: true });
        frame.contentDocument.addEventListener("focusin", (e) => { feedFocus = e.target; activate(post); });
        frame.contentDocument.addEventListener("pointerdown", () => activate(post));
        const resize = () => {
          const height = Math.ceil(body.getBoundingClientRect().height);
          // Hidden frames report zero; retain their reading height until shown again.
          if (height > 0) frame.style.height = `${height}px`;
        };
        const observer = new ResizeObserver(resize);
        observer.observe(body);
        frame.addEventListener("load", () => observer.disconnect(), { once: true });
        resize();
      });
      frame.addEventListener("cortex:completed", (event) => {
        const wasActive = post === activePost;
        if (wasActive) activate(null);
        post.remove();
        jump.querySelector(`option[value="${row.dataset.review}"]`)?.remove();
        visiblePost();
        showUnsent();
        sendUnsent();
        row.dataset.status = event.detail.status;
        row.classList.add("vd-finished");
        row.querySelector("small").textContent = event.detail.status;
        const button = row.querySelector("button");
        button.dataset.action = event.detail.status === "closed" ? "reopen" : "close";
        button.textContent = event.detail.status === "closed" ? "Reopen" : "Close";
        button.setAttribute("aria-label", `${button.textContent} review`);
        emptyFeed();
        if (wasActive) (feed.querySelector(".vd-feed-post h2 a") || index.querySelector('[data-view="feed"]')).focus();
      });
      feed.append(post);
      jump.append(el("option", { value: row.dataset.review }, link.textContent));
    };
    // Reviews finished or edited offline send from here once their own page is gone.
    const unsentNote = el("p", { class: "vd-unsent", role: "status", hidden: "" });
    index.querySelector(".vd-view-switch").after(unsentNote);
    const waiting = () => unsentReviews().filter((review) => !feed.querySelector(`[data-review="${review}"]`));
    const showUnsent = () => {
      const count = waiting().length;
      unsentNote.hidden = !count;
      unsentNote.textContent = `${count === 1 ? "1 review is" : `${count} reviews are`} saved on this device, not sent yet. Cortex sends ${count === 1 ? "it" : "them"} when you are back online; if this stays, reload to sign in.`;
    };
    let sending = false, sendTimer;
    const sendUnsent = async () => {
      if (sending) return;
      sending = true;
      for (const review of waiting()) {
        try {
          const { status } = await sync(review);
          const row = list.querySelector(`[data-review="${review}"]`);
          if (status !== "open" || !row || row.dataset.status === "open") continue;
          // the edits reopened it, or the agent replaced the page before Done arrived
          row.dataset.status = "open";
          row.classList.remove("vd-finished");
          row.querySelector("small").textContent = "open";
          const button = row.querySelector("button");
          button.dataset.action = "close"; button.textContent = "Close"; button.setAttribute("aria-label", "Close review");
          if (feedReady) { mountPost(row); emptyFeed(); }
        } catch (error) { if (error.offline) break; }
      }
      sending = false;
      showUnsent();
      clearTimeout(sendTimer);
      if (waiting().length) sendTimer = setTimeout(sendUnsent, navigator.onLine ? 5000 : 30000);
    };
    addEventListener("online", () => {
      // pages that could not load offline
      feed.querySelectorAll("iframe").forEach((frame) => { if (!frame.cortexControls) frame.src = frame.getAttribute("src"); });
      sendUnsent();
    });
    // Offline copies are kept for open reviews only.
    const dropOldCopies = async () => {
      const cache = await window.caches?.open("cortex");
      for (const { url } of await cache?.keys() || []) {
        const review = new URL(url).pathname.match(/^\/(?:r|api\/reviews)\/([^/]+)/)?.[1];
        const row = review && list.querySelector(`[data-review="${review}"]`);
        if (row && row.dataset.status !== "open" && !unsent(review)) await cache.delete(url);
      }
    };
    let latestNumber = 0;
    for (const row of list.querySelectorAll("[data-number]")) {
      latestNumber = Math.max(latestNumber, Number(row.dataset.number));
    }
    let refreshTimer, refreshing = false, copiesChecked = false;
    const refreshFeed = async () => {
      clearTimeout(refreshTimer);
      if (document.hidden || feed.hidden || refreshing) return;
      refreshing = true;
      try {
        const response = await fetch(`/api/reviews?after=${latestNumber}`);
        if (!response.ok || feed.hidden || document.hidden) return;
        const { reviews } = await response.json();
        if (!copiesChecked) { copiesChecked = true; dropOldCopies().catch(() => {}); }
        if (feed.hidden || document.hidden || !reviews.length) return;
        for (const { id, title, status, created, number } of reviews.reverse()) {
          const action = status === "closed" ? "Reopen" : "Close";
          const row = el("li", {
            "data-review": id, "data-status": status, class: status === "open" ? "vd-open" : "vd-finished",
          }, el("a", { href: `/r/${id}/` }, `#${number} ${title}`),
          " ", el("small", {}, `${status} · ${created.slice(0, 10)}`), " ",
          el("button", {
            type: "button", "data-action": action.toLowerCase(), "aria-label": `${action} review #${number}`,
          }, action));
          list.querySelector("li:not([data-review])")?.remove();
          if (status === "open") {
            list.insertBefore(row, list.querySelector("li[data-status]:not([data-status=open])"));
            mountPost(row);
          } else {
            list.append(row);
          }
          latestNumber = Math.max(latestNumber, number);
        }
        emptyFeed();
      } catch {
        // Keep the current feed visible through a failed refresh and retry on the next check.
      } finally {
        refreshing = false;
        if (!document.hidden && !feed.hidden) refreshTimer = setTimeout(refreshFeed, 5000);
      }
    };
    document.addEventListener("visibilitychange", refreshFeed);
    const setView = (view) => {
      const showFeed = view === "feed";
      if (showFeed) {
        feedReady = true;
        list.querySelectorAll('[data-status="open"]').forEach(mountPost);
      }
      clearFoldSpace();
      list.hidden = showFeed; feed.hidden = !showFeed;
      index.classList.toggle("vd-feed-view", showFeed);
      document.body.classList.toggle("vd-feed-active", showFeed);
      sidebar.hidden = !showFeed || !activePost;
      if (showFeed && !activePost) visiblePost();
      index.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
      emptyFeed();
      if (showFeed && feedFocus?.isConnected) feedFocus.focus();
      refreshFeed();
    };
    index.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => {
      const view = button.dataset.view;
      if (location.pathname !== `/${view}`) history.pushState(null, "", `/${view}`);
      setView(view);
    }));
    const routeView = () => setView(location.pathname === "/list" ? "list" : "feed");
    addEventListener("popstate", routeView);
    routeView();
    showUnsent();
    sendUnsent();
    list.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const row = button.closest("[data-review]");
      const action = button.dataset.action;
      const verb = action === "close" ? "Close" : "Reopen";
      confirmDialog(`${verb} ${row.querySelector("a").textContent}?`,
        [el("div", {}, action === "close"
          ? "It stays in this list and can be reopened. Answers and notes are kept."
          : "The review becomes open again. Existing answers and notes are kept.")],
        `${verb} review`, async () => {
          button.disabled = true;
          row.querySelector(".vd-index-error")?.remove();
          try {
            const post = feed.querySelector(`[data-review="${row.dataset.review}"]`);
            const frame = post?.querySelector("iframe");
            if (frame && action === "close") await frame.cortexClose();
            else {
              const r = await fetch(`/api/reviews/${row.dataset.review}/${action}`, { method: "POST" });
              if (!r.ok) throw new Error(`request failed: ${r.status}`);
            }
            if (!feedReady) return location.reload();
            row.dataset.status = action === "close" ? "closed" : "open";
            row.classList.toggle("vd-finished", action === "close");
            row.querySelector("small").textContent = row.dataset.status;
            button.dataset.action = action === "close" ? "reopen" : "close";
            button.textContent = action === "close" ? "Reopen" : "Close";
            button.setAttribute("aria-label", `${button.textContent} review`);
            button.disabled = false;
            post?.remove(); emptyFeed();
          } catch {
            button.disabled = false;
            row.append(el("div", { class: "vd-index-error", role: "alert" }, `Could not ${action} this review. Try again.`));
          }
        });
    });
  };

  // Swap a container's children around `keep` without detaching it: re-rendering
  // after every autosave must not blur the text box the reviewer is typing in.
  const rebuild = (parent, keep, before, after) => {
    for (const c of [...parent.children]) if (c !== keep) c.remove();
    if (keep && keep.parentNode !== parent) parent.append(keep);
    if (keep) keep.before(...before);
    else parent.append(...before);
    parent.append(...after);
  };
  const typing = (box) => box === box.ownerDocument.activeElement;
  // The box being typed in keeps its text; `shown` is what the reviewer last saw there.
  const show = (box, text) => { if (!typing(box)) box.value = box.shown = text; };
  const submitKey = (e) => e.key === "Enter" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.isComposing;

  const items = () => [...document.querySelectorAll("[data-item]")];
  const answerable = () => items().filter((i) => i.dataset.choices || "input" in i.dataset);
  const requiredItems = () => answerable().filter((item) => !("optional" in item.dataset));
  const hasChoices = (scope) => !!scope.querySelector("[data-item][data-choices]");
  let loadedRevision = null;
  // `cortex update` replaced the page: show the new one (answers are kept server-side)
  const replaced = (s) => loadedRevision !== null && s.revision !== loadedRevision;
  const multiple = (item) => "multiple" in item.dataset;
  const defaultFor = (item) => {
    const choices = (item.dataset.choices || "").split("|").filter(Boolean);
    return item.dataset.default || choices[0] || null;
  };
  // Multi-select recommendations: data-default lists several with "|"; none named = none recommended.
  const defaultsFor = (item) => (item.dataset.default || "").split("|").filter(Boolean);
  const answer = (key) => state.answers[key] || {};

  const isAnswered = (item) => {
    const key = item.dataset.item;
    const current = answer(key);
    return !!(current.choice || current.choices?.length || current.text?.trim() ||
      state.comments.some((c) => c.item === key && c.text?.trim()));
  };

  // --- persistence -------------------------------------------------------

  const refresh = () => { state = merge(remote, readBox(id)); };
  const adopt = (latest) => {
    if (remote && latest.version < remote.version) return;
    remote = dated(latest);
    refresh();
    // what an offline reload starts from
    window.caches?.open("cortex").then((cache) => cache.put(api, new Response(JSON.stringify(remote)))).catch(() => {});
  };

  const record = (field, value, extra = {}) => {
    const box = readBox(id), base = valueOf(remote, field), old = box[field];
    box[field] = { value, base, at: new Date().toISOString(), ...extra };
    if (old && !differs(old.base, box[field].base)) box[field].sent = old.sent;
    writeBox(id, box);
    refresh();
  };
  const edit = (field, value, extra) => {
    record(field, value, extra);
    status("saving…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 400);
  };

  const editText = (field, box) => {
    // another device changed this text while it was being typed here: merge with what was on screen
    const behind = box.shown !== valueOf(state, field);
    edit(field, box.value, behind ? { base: readBox(id)[field]?.base ?? box.shown } : {});
    box.shown = box.value;
  };

  let saving = null;
  const flush = async () => {
    clearTimeout(saveTimer);
    // Done must wait for the autosave already on the wire, including its failure.
    while (saving) if (!await saving) return false;
    if (!unsent(id)) return true;
    saving = (async () => {
      try {
        const saved = await sync(id, remote);
        offline = false;
        adopt(saved);
        if (replaced(saved)) location.reload();
        else render();
        if (state.status === "open") status("saved");
        return true;
      } catch (e) {
        offline = !!e.offline;
        if (offline) render();
        else {
          if (paneBody) collapsePane(false);
          status(e.signedOut ? "signed out - reload to sign in; your answers are saved on this device"
            : "not saved - retrying; answers have not been sent");
        }
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flush, navigator.onLine ? 2000 : 30000);
        return false;
      } finally {
        saving = null;
      }
    })();
    if (!await saving) return false;
    return flush();
  };

  // --- item slots ----------------------------------------------------------

  const slotFor = (item) => {
    const key = item.dataset.item;
    let slot = item.nextElementSibling;
    if (!slot || !slot.classList.contains("vd-slot") || slot.dataset.for !== key) {
      slot = el("div", { class: "vd-slot", "data-for": key });
      item.after(slot);
    }
    const current = answer(key);
    const before = [];
    const choices = (item.dataset.choices || "").split("|").filter(Boolean);
    if (choices.length) {
      const multi = multiple(item);
      const defs = multi ? defaultsFor(item) : [defaultFor(item)];
      const group = el("div", multi ? { class: "vd-choices vd-multi", role: "group", "aria-label": "pick any" } : { class: "vd-choices" });
      if (multi) group.append(el("span", { class: "vd-hint" }, "pick any"));
      for (const choice of choices) {
        const picked = multi ? !!current.choices?.includes(choice) : current.choice === choice;
        const btn = el(
          "button",
          {
            type: "button",
            class: `vd-choice${picked ? " vd-picked" : ""}${defs.includes(choice) ? " vd-default" : ""}`,
            "aria-pressed": String(picked),
            onclick: () => {
              if (multi) {
                const now = answer(key).choices || [];
                const next = now.includes(choice) ? now.filter((c) => c !== choice) : choices.filter((c) => c === choice || now.includes(c));
                edit(`choices:${key}`, next, { order: choices });
                btn.classList.toggle("vd-picked", next.includes(choice));
                btn.setAttribute("aria-pressed", String(next.includes(choice)));
                slot.querySelector(".vd-tag")?.remove();
                return;
              }
              const nextChoice = answer(key).choice === choice ? null : choice;
              edit(`choice:${key}`, nextChoice);
              for (const button of group.children) {
                const selected = button.textContent === nextChoice;
                button.classList.toggle("vd-picked", selected);
                button.setAttribute("aria-pressed", String(selected));
              }
              slot.querySelector(".vd-tag")?.remove();
            },
          },
          choice
        );
        group.append(btn);
      }
      before.push(group);
    }
    let box = null;
    if ("input" in item.dataset) {
      box =
        slot.querySelector(":scope > textarea") ||
        el("textarea", {
          class: "vd-text",
          placeholder: item.dataset.input || "your answer",
          oninput: (e) => editText(`text:${key}`, e.target),
        });
      show(box, current.text || "");
    }
    const mine = state.comments.filter((c) => c.item === key);
    const noteBtn = el(
      "button",
      { type: "button", class: "vd-note", onclick: () => {
          // reopen the item's latest note instead of stacking a new one
          compose(item, key, state.comments.findLast((c) => c.item === key));
        } },
      mine.length ? `notes (${mine.length})` : "note"
    );
    const after = [noteBtn];
    if (current.defaulted) after.push(el("span", { class: "vd-tag" }, "accepted recommendation"));
    rebuild(slot, box, before, after);
  };

  const acceptAll = (scope) => {
    for (const item of scope.querySelectorAll("[data-item][data-choices]")) {
      const key = item.dataset.item;
      if (multiple(item)) {
        if (answer(key).choices?.length || !defaultsFor(item).length) continue;
        edit(`choices:${key}`, defaultsFor(item), { order: item.dataset.choices.split("|").filter(Boolean), defaulted: true });
      } else if (!answer(key).choice) edit(`choice:${key}`, defaultFor(item), { defaulted: true });
    }
    render();
  };

  // --- comments ------------------------------------------------------------

  const cssPath = (node) => {
    const parts = [];
    while (node && node.nodeType === 1 && node !== document.body) {
      let part = node.tagName.toLowerCase();
      if (node.id) {
        parts.unshift(`#${node.id}`);
        break;
      }
      const siblings = [...node.parentNode.children].filter((n) => n.tagName === node.tagName);
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      parts.unshift(part);
      node = node.parentNode;
    }
    return parts.join(" > ");
  };

  const compose = (target, itemKey = null, existing = null) => {
    if (finishing) return;
    const sheetDocument = feedFrame ? window.parent.document : document;
    // one sheet at a time: re-clicking note must not stack sheets that each add a note
    sheetDocument.querySelectorAll(".vd-sheet").forEach((s) => s.remove());
    const snippet = (target.innerText || target.alt || target.tagName).trim().slice(0, 120);
    const sheet = el("div", { class: "vd-sheet" });
    const box = el("textarea", { class: "vd-text", placeholder: "what should change here?" });
    box.value = existing ? existing.text : "";
    const save = () => {
      const text = box.value.trim();
      if (existing) {
        // a note that changed while this sheet was open is merged with what the sheet showed
        const moved = valueOf(state, `note:${existing.at}`) !== existing.text;
        edit(`note:${existing.at}`, text, { note: existing, ...(moved ? { base: existing.text } : {}) });
      } else if (text) {
        const at = new Date().toISOString();
        edit(`note:${at}`, text, { note: {
          item: itemKey || (target.closest("[data-item]") || {}).dataset?.item || null, selector: cssPath(target), snippet, text, at,
        } });
      }
      sheet.remove();
      render();
    };
    box.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        box.value = "";
        save();
        return;
      }
      if (submitKey(e)) {
        e.preventDefault();
        if (e.repeat || submitHeld) return;
        submitHeld = true;
        save();
      }
    });
    box.addEventListener("keyup", releaseSubmitKey);
    sheet.append(
      el("div", { class: "vd-sheet-head" }, `Note on: ${snippet || target.tagName}`),
      box,
      el(
        "div",
        { class: "vd-row" },
        el("button", { type: "button", class: "vd-primary", onclick: save }, existing ? "Update" : "Add note"),
        el("button", { type: "button", onclick: () => sheet.remove() }, "Cancel"),
        existing ? el("button", { type: "button", class: "vd-danger", onclick: () => { box.value = ""; save(); } }, "Delete") : ""
      )
    );
    sheetDocument.body.append(sheet);
    box.focus();
  };

  const renderPins = () => {
    document.querySelectorAll(".vd-pin").forEach((p) => p.remove());
    document.querySelectorAll(".vd-annotated").forEach((target) => target.classList.remove("vd-annotated"));
    state.comments.forEach((c, i) => {
      let target = null;
      try { target = c.selector ? document.querySelector(c.selector) : null; } catch { target = null; }
      if (!target && c.item) target = document.querySelector(`[data-item="${CSS.escape(c.item)}"]`);
      if (!target) return;
      target.classList.add("vd-annotated");
      const pin = el("button", { type: "button", class: "vd-pin", title: c.text, onclick: (e) => { e.stopPropagation(); compose(target, c.item, c); } }, String(i + 1));
      target.append(pin);
    });
  };

  const onPageClick = (e) => {
    if (finishing || !commentMode) return;
    if (e.target.closest(".vd-bar, .vd-sheet, .vd-slot, .vd-pin")) return;
    e.preventDefault();
    e.stopPropagation();
    compose(e.target);
  };

  // --- toolbar -------------------------------------------------------------

  let bar, statusEl, general, paneBody, paneToggle, widthToggle;
  let fullWidth = true;
  try { fullWidth = localStorage.getItem("cortex:full-width") !== "false"; } catch {}
  const setWidth = (wide) => {
    fullWidth = wide;
    document.body.classList.toggle("vd-full-width", wide);
    if (widthToggle) {
      widthToggle.textContent = wide ? "Centered view" : "Full width";
      widthToggle.setAttribute("aria-label", wide ? "Use centered layout" : "Use full width layout");
      widthToggle.setAttribute("aria-pressed", String(wide));
    }
  };
  let paneCollapsed = false;
  const collapsePane = (collapsed) => {
    paneCollapsed = collapsed;
    general.hidden = collapsed;
    bar.classList.toggle("vd-collapsed", collapsed);
    document.body.classList.toggle("vd-pane-collapsed", collapsed);
    paneToggle.setAttribute("aria-expanded", String(!collapsed));
    paneToggle.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} review controls`);
    feedFrame?.dispatchEvent(new CustomEvent("cortex:controls-change"));
  };
  const status = (text) => { if (statusEl) statusEl.textContent = text; };
  // An agent waiting on this review heartbeats as a waiter (`cortex wait`).
  const listening = () => (state.waiters || []).some((w) => Date.now() - Date.parse(w.seen) < 120000);
  const confirmDone = () => {
    const left = requiredItems().filter((i) => !isAnswered(i)).length;
    const details = [];
    if (left) details.push(el("div", {}, `${left} left unanswered; the agent will ask about ${left === 1 ? "it" : "them"}.`));
    details.push(el("div", {}, offline || !navigator.onLine
      ? "You are offline. They are saved on this device and send when you are back online."
      : listening()
      ? "The agent is listening and gets them right away."
      : "No agent is listening right now; it reads them the next time it checks."));
    confirmDialog("Send your answers to the agent?", details, "Send", finish, "Keep editing", true);
  };
  const finish = async () => {
    if (finishing) return;
    finishing = true;
    let sent = false, queued = false;
    render();
    try {
      if (!await flush() && !offline) return;
      record("status:", "done", { revision: remote.revision });
      if (await flush()) sent = state.status === "done";
      else if (offline) queued = true;
      else {
        const { "status:": _, ...box } = readBox(id);
        writeBox(id, box);
        refresh();
        collapsePane(false);
        status("not sent - try Done again");
      }
    } finally {
      const feedback = statusEl?.textContent;
      finishing = false;
      render();
      if (state.status === "open" && feedback) status(feedback);
    }
    if (sent || queued) collapsePane(false);
    if ((sent || queued) && feedFrame) feedFrame.dispatchEvent(new CustomEvent("cortex:completed", { detail: { status: state.status } }));
    // Only a locally acknowledged submission may close its own top-level tab.
    if (sent && window.top === window.self) {
      try { window.close(); } catch {}
    }
  };
  const toggleCommentMode = () => {
    if (finishing) return;
    commentMode = !commentMode;
    document.body.classList.toggle("vd-comment-mode", commentMode);
    renderBar();
  };

  const renderBar = () => {
    if (!bar) {
      bar = el("aside", { class: "vd-bar", "aria-label": "Review controls" });
      general = el("textarea", {
        class: "vd-text vd-general",
        placeholder: "general notes for the agent",
        "aria-label": "General notes for the agent",
        oninput: (e) => editText("general:", e.target),
      });
      paneBody = el("div", { class: "vd-pane-body", id: "vd-pane-body" }, general);
      paneToggle = el("button", {
        type: "button", id: "vd-pane-toggle", "data-action": "toggle-review-controls", class: "vd-pane-toggle", "aria-expanded": "true", "aria-controls": "vd-pane-body",
        "aria-label": "Collapse review controls", onclick: () => collapsePane(!paneCollapsed),
      }, el("span", { class: "vd-pane-arrow", "aria-hidden": "true" }));
      statusEl = el("span", { class: "vd-status" });
      widthToggle = el("button", { type: "button", class: "vd-width-toggle", onclick: () => {
        if (feedFrame) feedFrame.dispatchEvent(new CustomEvent("cortex:width", { detail: { wide: !fullWidth } }));
        else { setWidth(!fullWidth); try { localStorage.setItem("cortex:full-width", String(fullWidth)); } catch {} }
      } });
      setWidth(fullWidth);
      bar.append(el("div", { class: "vd-pane-head" },
        el("div", { class: "vd-pane-heading" }, el("strong", { class: "vd-title" }, state.title), statusEl, widthToggle), paneToggle), paneBody);
      document.body.classList.add("vd-review");
      document.body.append(bar);
      if (feedFrame) {
        feedFrame.cortexControls = bar;
        feedFrame.cortexSetWidth = setWidth;
        feedFrame.dispatchEvent(new CustomEvent("cortex:controls"));
      }
    }
    const done = state.status === "done";
    const closed = state.status === "closed";
    show(general, state.general || "");
    const held = unsent(id) && offline;
    const questions = answerable();
    const required = requiredItems();
    const total = required.length;
    const answered = required.filter(isAnswered).length;
    const progress = total ? `${answered}/${total} answered` : questions.length ? "no required answers" : "nothing to answer";
    statusEl.textContent = closed ? "closed" : done ? (held ? "saved on this device, not sent yet" : "sent to the agent")
      : `${progress} · ${state.comments.length} notes${held ? " · offline, saved on this device" : ""}`;
    rebuild(
      paneBody,
      general,
      [],
      [el("div", { class: "vd-row" },
        el("button", { type: "button", class: `vd-toggle${commentMode ? " vd-on" : ""}`, onclick: toggleCommentMode, "aria-label": "Comment mode", "aria-pressed": String(commentMode), title: "Comment mode (Ctrl+Option+C)" }, commentMode ? "tap to add a note…" : "comment mode"),
        hasChoices(document) ? el("button", { type: "button", class: "vd-accept-action", "aria-label": "Accept all recommendations", title: "Accept all recommendations", onclick: () => acceptAll(document) }, "accept all") : "",
        closed ? "" : done
          ? el("button", { type: "button", class: "vd-reopen-action", "aria-label": "Reopen", title: "Reopen review", onclick: () => { record("status:", "open", { revision: remote.revision }); render(); flush(); } }, "reopen")
          : questions.length
            ? el("button", { type: "button", class: "vd-primary vd-submit-action vd-send-shortcut", "aria-keyshortcuts": "Enter Meta+Enter", "aria-label": "Done", title: "Send answers", onclick: confirmDone }, "Done")
            : el("button", { type: "button", class: "vd-primary vd-submit-action vd-send-shortcut", "aria-keyshortcuts": "Enter Meta+Enter", "aria-label": "Got it", title: "Mark report read", onclick: finish }, "Got it"),
        done ? el("button", { type: "button", class: "vd-close-tab", "aria-label": "Close tab", title: "Close tab", onclick: () => window.close() }, "Close tab") : ""
      ), ...(done ? [el("div", { class: "vd-sent-help", role: "status" }, held ? "You are offline. This sends when you are back online and Cortex is open." : "Sent. You can close this tab if your browser keeps it open.")] : [])]
    );
  };

  const render = () => {
    items().forEach(slotFor);
    renderPins();
    renderBar();
    document.body.classList.toggle("vd-done", state.status !== "open");
    if (feedFrame && state.status !== "open" && !finishing && !saving) {
      feedFrame.dispatchEvent(new CustomEvent("cortex:completed", { detail: { status: state.status } }));
    }
    [...document.querySelectorAll(".vd-slot button, .vd-slot textarea, .vd-pin"), ...bar.querySelectorAll("button, textarea")].forEach((control) => { control.disabled = finishing; });
  };

  const releaseSubmitKey = (e) => { if (e.key === "Enter") submitHeld = false; };
  const reviewKey = (e) => {
    if (e.defaultPrevented || e.target.closest?.(".vd-sheet:not(.vd-confirm)")) return;
    if (submitKey(e) && state?.status === "open" && !finishing) {
      e.preventDefault();
      if (e.repeat || submitHeld) return;
      submitHeld = true;
      const host = feedFrame ? window.parent.document : document;
      const confirmation = host.querySelector(".vd-confirm[open]");
      if (confirmation) {
        if (confirmation.dataset.reviewSend === id) confirmation.querySelector(".vd-primary").click();
      } else if (!document.querySelector(".vd-sheet")) {
        if (e.metaKey) finish();
        else confirmDone();
      }
    }
    if (e.ctrlKey && e.altKey && !e.metaKey && e.code === "KeyC") {
      e.preventDefault();
      toggleCommentMode();
    }
  };

  const boot = async () => {
    let r;
    try { r = await fetch(api); }
    catch { r = await window.caches?.match(api); offline = true; }
    if (!r) {
      document.body.prepend(el("div", { class: "vd-bar" }, "You are offline and this review is not saved on this device yet."));
      addEventListener("online", () => location.reload());
      return;
    }
    if (!r.ok) {
      document.body.prepend(el("div", { class: "vd-bar" }, "This review no longer exists."));
      return;
    }
    adopt(await r.json());
    loadedRevision = remote.revision;
    if (feedFrame) feedFrame.cortexClose = async () => {
      if (finishing) throw new Error("submission in progress");
      finishing = true; render();
      try {
        if (!await flush()) throw new Error("unsaved edits");
        const r = await fetch(`${api}/close`, { method: "POST" });
        if (!r.ok) throw new Error(`close failed: ${r.status}`);
        adopt(await r.json());
      } finally { finishing = false; render(); }
    };
    document.addEventListener("click", onPageClick, true);
    // Ctrl+Option+C toggles comment mode; e.code, since Option changes e.key
    document.addEventListener("keydown", reviewKey);
    document.addEventListener("keyup", releaseSubmitKey);
    render();
    if (feedFrame) {
      bar.addEventListener("keydown", reviewKey);
      feedFrame.cortexKey = reviewKey;
      feedFrame.cortexKeyUp = releaseSubmitKey;
    }
    // keep in sync when the agent closes it or another device edits. Only a
    // visible tab long-polls: browsers open six connections per host, so polls
    // parked in background tabs would stall every save and page load.
    let polling = null;
    const poll = async () => {
      if (document.hidden || polling) return;
      polling = new AbortController();
      try {
        const s = await (await fetch(`${api}?wait=${feedFrame ? 0 : 30}&version=${remote.version}`, { signal: polling.signal })).json();
        if (replaced(s)) return location.reload();
        if (s.version > remote.version) { adopt(s); render(); }
      } catch {}
      polling = null;
      setTimeout(poll, feedFrame ? 5000 : 1000);
    };
    document.addEventListener("visibilitychange", () => (document.hidden ? polling?.abort() : poll()));
    poll();
    // another tab on this device has unsent edits for this review
    addEventListener("storage", (e) => { if (e.key === outboxKey(id) && e.newValue) { refresh(); render(); } });
    addEventListener("online", flush);
    flush();
    if (!feedFrame) {
      const others = async () => {
        for (const review of unsentReviews()) if (review !== id) await sync(review).catch(() => {});
      };
      addEventListener("online", others);
      others();
    }
  };

  // Keeps pages readable offline; needs HTTPS or localhost.
  navigator.serviceWorker?.register("/_cortex/sw.js", { scope: "/" }).catch(() => {});
  // The first visit loads before the worker runs, so it stores its own files.
  if (navigator.serviceWorker && !navigator.serviceWorker.controller) addEventListener("load", async () => {
    const files = performance.getEntriesByType("resource").map((entry) => new URL(entry.name))
      .filter((url) => url.origin === location.origin && /^\/(r|_cortex)\//.test(url.pathname)).map((url) => url.pathname);
    const page = ["/feed", "/list"].includes(location.pathname) ? "/" : location.pathname;
    const cache = await window.caches?.open("cortex").catch(() => null);
    for (const file of new Set([page, ...files])) cache?.add(file).catch(() => {});
  });
  const start = () => ["/", "/feed", "/list"].includes(location.pathname) ? bootIndex() : boot();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
