import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = await readFile(new URL("../content.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const queueUrl = "https://www.instagram.com/reel/a/#isr-queue";
const errorText = "Sorry, this page isn't available. The link you followed may be broken.";

// A small simulated DOM and virtual clock exercise the actual content script.
// They do not validate Instagram's live DOM, browser layout, or real timer throttling.
async function fixture(options = {}) {
  let now = 0;
  let timerId = 0;
  const timers = new Map();
  const messages = [];
  const debug = [];
  const errors = [];
  const positionWrites = [];
  const elements = new Map();
  const observers = new Set();
  let runtimeListener;
  let navigationReads = 0;
  let clicks = 0;
  class Element {
    constructor(name = "div", width = 500, height = 100) {
      this.localName = name;
      this.width = width;
      this.height = height;
      this.hidden = false;
      this.isConnected = false;
      this.style = {};
      this.dataset = {};
      this.textContent = "";
      this.attributes = new Map();
      this.events = new Map();
    }
    addEventListener(type, callback) {
      if (!this.events.has(type)) this.events.set(type, []);
      this.events.get(type).push(callback);
    }
    getBoundingClientRect() {
      const width = this.hidden ? 0 : this.width;
      const height = this.hidden ? 0 : this.height;
      const top = this.top ?? 100;
      const left = this.left ?? 200;
      return { top, left, bottom: top + height, right: left + width, width, height };
    }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    querySelector(selector) { return selector === '[role="status"]' ? element("status") : null; }
    querySelectorAll() { return []; }
    remove() { this.isConnected = false; }
    click() { clicks++; }
  }
  class Video extends Element {
    constructor() { super("video", 400, 500); this.muted = false; this.volume = 1; }
  }
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const actions = ["kept", "unsaved", "later"].map(action => {
    const button = new Element("button");
    button.dataset.action = action;
    return button;
  });
  const shadow = {
    innerHTML: "",
    querySelector(selector) {
      if (selector === "nav") return element("nav");
      if (selector === '[role="status"]') return element("status");
      return element(selector.slice(1));
    },
    querySelectorAll(selector) { return selector === "[data-action]" ? actions : []; }
  };
  const host = element("host");
  host.attachShadow = () => shadow;
  element("unavailable-notice").hidden = true;
  const document = new Element("document");
  document.readyState = options.loading ? "loading" : "complete";
  document.title = options.title ?? "Instagram";
  document.hidden = options.hidden ?? false;
  const media = options.media ? [new Video()] : [];
  // A small DOM tree for the real bookmarkScope()/bookmark() selectors.
  // Clicks change labels, as Instagram does, rather than stubbing bookmark().
  const bookmarkControls = [];
  const bookmarkArticles = [];
  class BookmarkElement extends Element {
    constructor(name, width = 40, height = 40) {
      super(name, width, height);
      this.children = [];
    }
    append(...children) {
      for (const child of children) {
        child.parentElement = this;
        this.children.push(child);
      }
    }
    matches(selector) {
      return selector.split(",").some(part => {
        part = part.trim();
        if (part === ":disabled") return Boolean(this.disabled);
        if (part === "svg title") return this.localName === "title" && this.parentElement?.localName === "svg";
        const match = /^(\w+)?(?:\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\])?$/.exec(part);
        return Boolean(match && (!match[1] || match[1] === this.localName) &&
          (!match[2] || (this.attributes.has(match[2]) &&
            (match[3] === undefined || this.getAttribute(match[2]) === match[3]))));
      });
    }
    closest(selector) {
      for (let node = this; node; node = node.parentElement) {
        if (node.matches(selector)) return node;
      }
      return null;
    }
    contains(node) {
      for (; node; node = node.parentElement) if (node === this) return true;
      return false;
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)
      ]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    click() { super.click(); this.onClick?.(); }
  }
  const bookmarkRoot = new BookmarkElement("main", 800, 600);
  document.body = new BookmarkElement("body", 1000, 800);
  document.body.append(bookmarkRoot);
  // Regression from the live error page on 2026-11-25: the message had no
  // heading role. Keep plain text as the default so heading-only detection fails.
  const errorHeading = new BookmarkElement(options.errorTag ?? "span", 600, 100);
  if (options.errorRole) errorHeading.setAttribute("role", options.errorRole);
  errorHeading.hidden = options.errorHidden ?? false;
  errorHeading.textContent = options.text ?? errorText;
  let errorParent = options.errorOutsideMain ? document.body : bookmarkRoot;
  if (options.errorContainer) {
    const container = new BookmarkElement(options.errorContainer);
    errorParent.append(container);
    errorParent = container;
  }
  errorParent.append(errorHeading);
  if (options.errorDetail) {
    const detail = new BookmarkElement("p", 600, 100);
    detail.textContent = options.errorDetail;
    errorParent.append(detail);
  }
  Object.defineProperty(document.body, "innerText", {
    get() { return [errorHeading.textContent, options.commentText, options.captionText].filter(Boolean).join(" "); },
    set(value) { errorHeading.textContent = value; }
  });
  if (options.bookmarks || options.articles) {
    for (const articleConfig of options.articles ?? [options]) {
      const article = new BookmarkElement(articleConfig.noArticle || articleConfig.reelPlayer ? "div" : "article", 600, 600);
      bookmarkArticles.push(article);
      for (const href of articleConfig.articleLinks ?? [articleConfig.articleUrl ?? options.url ?? "https://www.instagram.com/reel/a/"]) {
        const anchor = new BookmarkElement("a");
        const permalink = new URL(href);
        anchor.setAttribute("href", permalink.href);
        anchor.origin = permalink.origin;
        anchor.pathname = permalink.pathname;
        if (href === articleConfig.timestampUrl) anchor.append(new BookmarkElement("time"));
        article.append(anchor);
      }
      const image = new BookmarkElement(articleConfig.reelPlayer ? "video" : "img", 400, 500);
      bookmarkRoot.append(article);
      if (articleConfig.reelPlayer) {
        media.push(image);
        const player = new BookmarkElement("div", 400, 500);
        player.append(image);
        article.append(player);
      } else if (articleConfig.videoCarousel) {
        const slides = new BookmarkElement("div", 400, 500);
        for (const top of [100, 1000]) {
          const slide = new BookmarkElement("video", 400, 500);
          slide.top = top;
          slides.append(slide);
          media.push(slide);
        }
        article.append(slides);
      } else {
        media.push(image);
        article.append(image);
      }
      if (options.offscreen) image.top = 1000;
      if (options.commentText) {
        const comment = new BookmarkElement(options.commentHeading ? "h2" : "span");
        comment.textContent = options.commentText;
        article.append(comment);
      }
      if (options.captionText) {
        const caption = new BookmarkElement("p");
        caption.textContent = options.captionText;
        article.append(caption);
      }
      for (const config of articleConfig.bookmarks ?? []) {
        const button = new BookmarkElement(articleConfig.reelPlayer ? "div" : "button");
        if (articleConfig.reelPlayer) {
          button.setAttribute("role", "button");
          button.setAttribute("tabindex", "0");
        }
        if (options.offscreen) button.top = 1000;
        const label = config.icon ? new BookmarkElement("svg", 24, 24) : button;
        if (config.icon) button.append(label);
        let saved = config.saved ?? true;
        const title = articleConfig.reelPlayer && config.icon ? new BookmarkElement("title") : null;
        if (title) label.append(title);
        const render = () => {
          const text = saved ? articleConfig.reelPlayer ? "Remove" : "Unsave" : "Save";
          label.setAttribute("aria-label", text);
          if (title) title.textContent = text;
          if (!articleConfig.reelPlayer) button.setAttribute("aria-pressed", String(saved));
        };
        render();
        if (config.conflictingLabel) {
          const title = new BookmarkElement("title");
          title.textContent = "Save";
          label.append(title);
        }
        button.onClick = () => {
          if (config.changeOnClick === false) return;
          const change = () => { saved = !saved; render(); };
          if (config.transitionDelayMs) schedule(change, config.transitionDelayMs);
          else change();
        };
        if (articleConfig.reelPlayer) {
          const wrapper = new BookmarkElement("div");
          wrapper.setAttribute("role", "button");
          wrapper.setAttribute("tabindex", "0");
          wrapper.append(button);
          article.append(wrapper);
        } else {
          article.append(button);
        }
        bookmarkControls.push({ button, label, get saved() { return saved; } });
      }
      if (articleConfig.top !== undefined) {
        const position = node => { node.top = articleConfig.top; node.children.forEach(position); };
        position(article);
      }
    }
  }
  document.createElement = () => host;
  const root = { append(node) { node.isConnected = true; } };
  document.documentElement = options.loading ? null : root;
  document.querySelector = selector => document.body.querySelector(selector);
  document.querySelectorAll = selector => {
    if (selector === "video, img, canvas") return media;
    if (selector === "video") return media.filter(item => item.localName === "video");
    return document.body.querySelectorAll(selector);
  };
  const window = new Element("window");
  const location = new URL(options.url ?? "https://www.instagram.com/reel/a/");
  const state = {
    current: true, queued: true, detectUnavailable: true, muted: false,
    progress: { total: 3, decided: 0, later: 0 }, ...options.state
  };
  const schedule = (callback, delay, interval = false) => {
    const id = ++timerId;
    const period = options.throttle && document.hidden ? Math.max(delay, 1000) : delay;
    timers.set(id, { at: now + period, callback, interval: interval ? period : 0 });
    return id;
  };
  const fakeDate = class extends Date { static now() { return now; } };
  class RenderObserver {
    constructor(callback) { this.callback = callback; }
    observe() { observers.add(this); }
    disconnect() { observers.delete(this); }
  }
  runInNewContext(source, {
    document, window, location, URL, innerWidth: 1280, innerHeight: 800, HTMLVideoElement: Video,
    getComputedStyle: () => ({ visibility: "visible" }), Date: fakeDate,
    MutationObserver: RenderObserver,
    setTimeout: (callback, delay) => schedule(callback, delay),
    clearTimeout: id => timers.delete(id),
    setInterval: (callback, delay) => schedule(callback, delay, true),
    performance: { getEntriesByType() {
      navigationReads++;
      return [{ responseStatus: options.responseStatus, name: options.navigationName }];
    } },
    console: { debug(...args) { debug.push(args.join(" ")); }, error(error) { errors.push(error); } },
    chrome: {
      storage: {
        local: { async get() { return { reviewBarPosition: options.position }; },
          async set(values) { positionWrites.push(structuredClone(values)); } },
        onChanged: { addListener() {} }
      },
      runtime: {
        onMessage: { addListener(callback) { runtimeListener = callback; } },
        async sendMessage(message) {
          messages.push(structuredClone(message));
          if (message.type === "state") {
            if (options.waitForState) await options.waitForState;
            return structuredClone(state);
          }
          if (message.type === "decision") return options.decisionResult ?? { done: false };
          if (message.type === "restored") {
            Object.assign(state, { restoring: false, current: true, rereviewing: true, detectUnavailable: false });
            return { restored: true };
          }
          if (message.type === "unavailable") {
            if (options.loseQueueWhileReporting) {
              Object.assign(state, { current: false, queued: false, detectUnavailable: false });
              runtimeListener({ type: "refresh" });
              for (let i = 0; i < 8; i++) await Promise.resolve();
            }
            return options.unavailableResult ?? { done: false };
          }
          if (message.type === "noticeShown") {
            state.notice = Math.max(0, (state.notice ?? 0) - message.notice);
            return { notice: state.notice };
          }
          return {};
        }
      }
    }
  });
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
  async function tick(milliseconds) {
    const target = now + milliseconds;
    while (true) {
      let selected;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (!selected || timer.at < selected[1].at)) selected = [id, timer];
      }
      if (!selected) break;
      const [id, timer] = selected;
      now = timer.at;
      if (timer.interval) timer.at += timer.interval;
      else timers.delete(id);
      timer.callback();
      await flush();
    }
    now = target;
    await flush();
    assert.deepEqual(errors, []);
  }
  await flush();
  return {
    document, window, state, media, element, shadow, host, location, messages, debug, tick, bookmarkControls, bookmarkArticles, positionWrites,
    get navigationReads() { return navigationReads; }, get clicks() { return clicks; },
    get observerCount() { return observers.size; },
    count(type) { return messages.filter(message => message.type === type).length; },
    async action(decision) {
      const button = actions.find(button => button.dataset.action === decision);
      assert.ok(button, `Unknown action: ${decision}`);
      assert.notEqual(button.disabled, true, "Review actions must be enabled before clicking");
      for (const callback of button.events.get("click") ?? []) callback({ isTrusted: true });
      await flush();
    },
    async keydown(key, extra = {}) {
      const focusedGrip = shadow.activeElement === element("grip");
      const event = { key, isTrusted: true, target: focusedGrip ? host : { closest() { return null; } },
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        stopImmediatePropagation() { this.immediatePropagationStopped = this.propagationStopped = true; }, ...extra };
      // Window capture precedes the target listener. A closed shadow root
      // retargets the focused grip's event to the host outside that root.
      for (const callback of window.events.get("keydown") ?? []) {
        callback(event);
        if (event.immediatePropagationStopped) break;
      }
      if (focusedGrip && !event.propagationStopped) {
        event.target = element("grip");
        for (const callback of element("grip").events.get("keydown") ?? []) callback(event);
      }
      await flush();
      return event;
    },
    async retrySave() {
      for (const callback of element("restore").events.get("click") ?? []) callback({ isTrusted: true });
      await flush();
    },
    async refresh() { runtimeListener({ type: "refresh" }); await flush(); },
    async domReady() {
      document.documentElement = root;
      document.readyState = "interactive";
      for (const callback of document.events.get("DOMContentLoaded") ?? []) callback({});
      await flush();
    },
    async mutate() {
      for (const observer of [...observers]) observer.callback([{ type: "childList", target: document.body }]);
      await flush();
    },
    async visible() {
      document.hidden = false;
      for (const callback of document.events.get("visibilitychange") ?? []) callback({});
      await flush();
    },
    async mediaEvent(type, target) {
      for (const callback of document.events.get(type) ?? []) callback({ target });
      await flush();
    },
    async linkClick(destination, extra = {}) {
      const anchor = new URL(destination);
      anchor.target = extra.target ?? "";
      const event = { isTrusted: true, button: 0, target: { closest() { return anchor; } }, ...extra };
      for (const callback of document.events.get("click") ?? []) callback(event);
      await flush();
    },
    video() { const item = new Video(); media.push(item); return item; },
    image(width, height) { const item = new Element("img", width, height); media.push(item); return item; }
  };
}

async function assertArrowsLocked(f) {
  const decisions = f.count("decision");
  const clicks = f.clicks;
  for (const key of ["ArrowRight", "ArrowLeft"]) {
    const event = await f.keydown(key);
    assert.equal(event.defaultPrevented, true, key);
    assert.equal(event.immediatePropagationStopped, true, "Instagram window handlers must not receive " + key);
  }
  assert.equal(f.count("decision"), decisions);
  assert.equal(f.clicks, clicks);
}

test("Five-tab arrows are intercepted at document start, before DOM and worker readiness", async () => {
  assert.equal(manifest.content_scripts.find(script => script.js.includes("content.js")).run_at, "document_start");
  const gate = Promise.withResolvers();
  const f = await fixture({ url: queueUrl, loading: true, waitForState: gate.promise,
    state: { fiveTab: true }, bookmarks: [{ saved: true }] });
  let instagramKeys = 0;
  f.window.addEventListener("keydown", () => instagramKeys++);
  await assertArrowsLocked(f);
  await f.domReady();
  await assertArrowsLocked(f);
  gate.resolve();
  await f.tick(500);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.clicks, 0);
  await f.keydown("ArrowRight");
  assert.equal(f.count("decision"), 1);
  assert.equal(instagramKeys, 0);
});

test("Five-tab loading discards both arrows until media arrives, even after the polling deadline", async () => {
  const f = await fixture({ text: "", state: { fiveTab: true } });
  assert.match(f.element("status").textContent, /Loading reel/);
  await assertArrowsLocked(f);
  await f.tick(11000);
  await assertArrowsLocked(f);
  const video = f.video();
  video.readyState = 2;
  await f.mediaEvent("loadedmetadata", video);
  assert.equal(f.element("status").textContent, "");
  assert.equal(f.count("decision"), 0);
  assert.equal((await f.keydown("ArrowLeft", { repeat: true })).immediatePropagationStopped, true);
  await f.keydown("ArrowRight");
  assert.deepEqual(f.messages.filter(m => m.type === "decision").map(m => m.decision), ["kept"]);
});

test("A preload whose media disappears must be ready again after promotion", async () => {
  const f = await fixture({ text: "", hidden: true, media: true, state: { current: false, fiveTab: true } });
  assert.equal(f.count("pageAvailable"), 1);
  f.media.length = 0;
  f.state.current = true;
  await f.visible();
  await assertArrowsLocked(f);
  const video = f.video();
  video.readyState = 0;
  await f.mediaEvent("play", video);
  await assertArrowsLocked(f);
  assert.match(f.element("status").textContent, /Loading reel/);
  video.readyState = 2;
  await f.mediaEvent("loadeddata", video);
  assert.equal(f.element("status").textContent, "");
  await f.keydown("ArrowRight");
  assert.equal(f.count("decision"), 1);
});

test("Dropping the queue fragment keeps the same reel protected during resync", async () => {
  const options = { url: queueUrl, text: "", state: { fiveTab: true }, bookmarks: [{ saved: true }] };
  const f = await fixture(options);
  f.location.hash = "";
  await assertArrowsLocked(f);
  const gate = Promise.withResolvers();
  options.waitForState = gate.promise;
  await f.tick(500);
  await assertArrowsLocked(f);
  gate.resolve();
  await f.tick(0);
  assert.equal(f.clicks, 0);
  await f.keydown("ArrowRight");
  assert.equal(f.count("decision"), 1);
});

test("A visible preload blocks arrows through promotion and a pending Unsave", async () => {
  const options = { hidden: true, text: "", state: { current: false, fiveTab: true },
    bookmarks: [{ saved: true, transitionDelayMs: 300 }] };
  const f = await fixture(options);
  assert.equal(f.count("pageAvailable"), 1);
  const gate = Promise.withResolvers();
  options.waitForState = gate.promise;
  f.state.current = true;
  await f.visible();
  await assertArrowsLocked(f);
  gate.resolve();
  await f.tick(0);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.clicks, 0);
  await f.keydown("ArrowLeft");
  assert.equal(f.clicks, 1);
  await assertArrowsLocked(f);
  await f.tick(320);
  assert.deepEqual(f.messages.filter(m => m.type === "decision").map(m => m.decision), ["unsaved"]);
});

test("The five-tab guard respects editing, modifiers, the grip, browsing, and loss of ownership", async () => {
  const f = await fixture({ text: "", state: { fiveTab: true } });
  for (const extra of [{ ctrlKey: true }, { shiftKey: true }, { altKey: true }, { metaKey: true },
    { isTrusted: false }, { target: { closest() { return {}; } } }]) {
    assert.equal((await f.keydown("ArrowLeft", extra)).propagationStopped, undefined);
  }
  f.shadow.activeElement = f.element("grip");
  await f.keydown("ArrowRight");
  assert.equal(f.positionWrites.length, 1);
  f.shadow.activeElement = null;
  f.location.pathname = "/reel/elsewhere/";
  assert.equal((await f.keydown("ArrowRight")).propagationStopped, undefined);
  assert.equal(f.count("decision"), 0);
  for (const options of [{ loading: true }, { url: queueUrl }]) {
    const other = await fixture({ ...options, state: { current: false, detectUnavailable: false } });
    assert.equal((await other.keydown("ArrowLeft")).propagationStopped, undefined);
  }
  const single = await fixture({ text: "" });
  await single.keydown("ArrowRight");
  assert.equal(single.count("decision"), 1);
});

test("Right Arrow keeps the current post and Left Arrow verifies Unsave", async () => {
  for (const [key, decision, clicks] of [["ArrowRight", "kept", 0], ["ArrowLeft", "unsaved", 1]]) {
    const f = await fixture({ bookmarks: [{ saved: true, icon: true }] });
    const event = await f.keydown(key);
    await f.tick(160);
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(f.messages.filter(message => message.type === "decision").map(message => message.decision), [decision]);
    assert.equal(f.clicks, clicks);
    assert.equal(f.bookmarkControls[0].saved, decision === "kept");
  }
});

test("Focused grip moves horizontally before arrows resume normal review after blur", async () => {
  for (const [key, offset, decision] of [["ArrowLeft", -16, "unsaved"], ["ArrowRight", 16, "kept"]]) {
    const f = await fixture({ bookmarks: [{ saved: true, icon: true }] });
    f.document.activeElement = f.host;
    f.shadow.activeElement = f.element("grip");
    const event = await f.keydown(key);
    await f.tick(160);
    assert.equal(event.defaultPrevented, true);
    assert.equal(f.clicks, 0);
    assert.equal(f.count("decision"), 0);
    assert.deepEqual(f.positionWrites, [{ reviewBarPosition: { x: (200 + offset) / 780, y: 100 / 700 } }]);
    assert.equal(f.element("bar").style.left, `${(200 + offset) / 780 * 100}%`);

    f.shadow.activeElement = null;
    f.document.activeElement = null;
    await f.keydown(key);
    await f.tick(160);
    assert.deepEqual(f.messages.filter(message => message.type === "decision").map(message => message.decision), [decision]);
    assert.equal(f.clicks, decision === "unsaved" ? 1 : 0);
  }
});

test("J and Ctrl+Z retain their review actions and the old letter shortcuts are released", async () => {
  const f = await fixture({ state: { canUndo: true } });
  for (const key of ["k", "K", "d", "D"]) {
    assert.equal((await f.keydown(key)).defaultPrevented, undefined);
  }
  assert.equal(f.count("decision"), 0);
  await f.keydown("z", { ctrlKey: true });
  assert.equal(f.count("undo"), 1);
  await f.keydown("j");
  assert.equal(f.messages.find(message => message.type === "decision").decision, "later");
});

test("Arrow shortcuts preserve editing, modifier, repeat and review-ownership guards", async () => {
  for (const extra of [{ repeat: true }, { altKey: true }, { shiftKey: true }, { ctrlKey: true },
    { metaKey: true }, { isTrusted: false }, { defaultPrevented: true },
    { target: { closest() { return {}; } } }]) {
    const f = await fixture({ bookmarks: [{ saved: true }] });
    for (const key of ["ArrowLeft", "ArrowRight"]) await f.keydown(key, extra);
    assert.equal(f.count("decision"), 0);
    assert.equal(f.clicks, 0);
  }
  for (const options of [{ hidden: true }, { state: { current: false, detectUnavailable: false } }]) {
    const f = await fixture({ ...options, bookmarks: [{ saved: true }] });
    for (const key of ["ArrowLeft", "ArrowRight"]) await f.keydown(key);
    assert.equal(f.count("decision"), 0);
    assert.equal(f.clicks, 0);
  }
});

test("A hidden waiting reel warms the viewport player and resumes it at the beginning on promotion", async () => {
  const f = await fixture({ hidden: true, text: "", state: { current: false } });
  const video = f.video();
  let end = 0;
  let plays = 0;
  Object.assign(video, {
    src: "blob:https://www.instagram.com/reel-video", paused: true, currentTime: 0, duration: 10,
    buffered: { length: 1, start: () => 0, end: () => end }, readyState: 0,
    async play() { assert.ok(this.muted || f.state.current); this.paused = false; plays++; },
    pause() { this.paused = true; }
  });
  const recommendation = f.video();
  recommendation.top = 1500;
  await f.tick(500);
  assert.equal(plays, 1);
  assert.equal(video.preload, "auto");
  assert.equal(recommendation.preload, undefined);
  video.currentTime = 0.3;
  video.readyState = 3;
  end = 3;
  await f.tick(1500);
  assert.equal(plays, 1);
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 0);
  f.state.current = true;
  await f.visible();
  assert.equal(plays, 2);
  assert.equal(video.muted, false);
});

test("A hidden ordinary reel and an Undo tab never start media preparation", async () => {
  for (const state of [{ current: false, detectUnavailable: false }, { restoring: true }]) {
    const f = await fixture({ hidden: true, state });
    const video = f.video();
    video.src = "blob:https://www.instagram.com/video";
    await f.tick(1000);
    assert.equal(video.preload, undefined);
  }
});

test("A deferred player times out without counting a disjoint buffered range or retrying playback", async () => {
  const f = await fixture({ hidden: true, throttle: true, text: "", state: { current: false } });
  const video = f.video();
  let plays = 0;
  let pauses = 0;
  Object.assign(video, {
    src: "blob:https://www.instagram.com/deferred", paused: true, currentTime: 0, duration: 30,
    buffered: { length: 1, start: () => 10, end: () => 20 }, readyState: 0,
    async play() { plays++; return new Promise(() => {}); },
    pause() { pauses++; }
  });
  await f.tick(14000);
  assert.equal(plays, 1);
  assert.equal(pauses, 0);
  await f.tick(10000);
  assert.equal(plays, 1);
  assert.equal(pauses, 1);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.count("unavailable"), 0);
});

test("Unsave refuses the only visible article when its permalink belongs to a different post", async () => {
  const f = await fixture({ url: "https://www.instagram.com/reel/a/",
    articleUrl: "https://www.instagram.com/reel/b/", bookmarks: [{ saved: true, icon: true }] });
  await f.action("unsaved");
  await f.tick(3000);
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.bookmarkControls[0].saved, true);
  assert.equal(f.location.pathname, "/reel/a/");
  assert.equal(f.element("bar").hidden, false);
  assert.match(f.element("status").textContent, /Bookmark unavailable/);
});

test("Unsave refuses conflicting post permalinks without a primary timestamp link", async () => {
  const f = await fixture({ articleLinks: ["https://www.instagram.com/reel/a/", "https://www.instagram.com/p/b/"],
    bookmarks: [{ saved: true }] });
  await f.action("unsaved");
  await f.tick(3000);
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.element("bar").hidden, false);
});

for (const [name, layout] of [
  ["an article without a self-link", { articleLinks: [] }],
  ["a reel player without an article", { noArticle: true }],
  ["a reel player without an article or self-link", { noArticle: true, articleLinks: [] }]
]) {
  for (const saved of [true, false]) {
    test((saved ? "Unsave" : "Undo") + " supports " + name, async () => {
      const f = await fixture({ ...layout, bookmarks: [{ saved, icon: true, transitionDelayMs: 320 }],
        ...(saved ? {} : { state: { restoring: true } }) });
      if (saved) await f.action("unsaved");
      assert.equal(f.clicks, 1);
      assert.equal(f.count(saved ? "decision" : "restored"), 0);
      await f.tick(320);
      assert.equal(f.bookmarkControls[0].saved, !saved);
      assert.equal(f.count(saved ? "decision" : "restored"), 1);
    });
  }
}

test("A primary timestamp identifies a reel despite links to other posts in its caption", async () => {
  const self = "https://www.instagram.com/reel/a/";
  const f = await fixture({ articles: [{ timestampUrl: self,
    articleLinks: [self, "https://www.instagram.com/p/b/"], bookmarks: [{ saved: true }] }] });
  await f.action("unsaved");
  await f.tick(160);
  assert.equal(f.clicks, 1);
  assert.equal(f.count("decision"), 1);
});

for (const [name, articles] of [
  ["two unidentified reels", [{ articleLinks: [], bookmarks: [{ saved: true }] },
    { articleLinks: [], bookmarks: [{ saved: true }] }]],
  ["a mismatched player without an article", [{ noArticle: true,
    articleUrl: "https://www.instagram.com/reel/b/", bookmarks: [{ saved: true }] }]],
  ["a different post's timestamp and a matching link in its comments", [{
    timestampUrl: "https://www.instagram.com/reel/b/",
    articleLinks: ["https://www.instagram.com/reel/b/", "https://www.instagram.com/reel/a/"],
    bookmarks: [{ saved: true }] }]],
  ["multiple bookmarks in an unidentified player", [{ noArticle: true, articleLinks: [],
    bookmarks: [{ saved: true }, { saved: true }] }]]
]) {
  test("Unsave still refuses " + name, async () => {
    const f = await fixture({ articles });
    await f.action("unsaved");
    await f.tick(3000);
    assert.equal(f.clicks, 0);
    assert.equal(f.count("decision"), 0);
    assert.ok(f.bookmarkControls.every(control => control.saved));
  });
}

for (const type of ["p", "reel"]) {
  test("Unsave still verifies a matching " + type + " article", async () => {
    const f = await fixture({ url: "https://www.instagram.com/" + type + "/a/", bookmarks: [{ saved: true, icon: true }] });
    await f.action("unsaved");
    await f.tick(160);
    assert.equal(f.clicks, 1);
    assert.equal(f.bookmarkControls[0].saved, false);
    assert.deepEqual(f.messages.filter(message => message.type === "decision"),
      [{ type: "decision", page: f.location.href, decision: "unsaved" }]);
  });
}

test("Unsave selects only the matching post among several feed articles", async () => {
  const f = await fixture({ url: "https://www.instagram.com/p/a/", articles: [
    { articleUrl: "https://www.instagram.com/p/b/", bookmarks: [{ saved: true }] },
    { articleUrl: "https://www.instagram.com/p/a/", bookmarks: [{ saved: true, icon: true }] },
    { articleUrl: "https://www.instagram.com/reel/c/", bookmarks: [{ saved: true }] }
  ] });
  await f.action("unsaved");
  await f.tick(160);
  assert.equal(f.clicks, 1);
  assert.deepEqual(f.bookmarkControls.map(control => control.saved), [true, false, true]);
  assert.equal(f.count("decision"), 1);
});

test("A refused Unsave can be retried after the matching article loads", async () => {
  const f = await fixture({ articleUrl: "https://www.instagram.com/reel/b/", bookmarks: [{ saved: true }] });
  await f.action("unsaved");
  await f.tick(3000);
  assert.equal(f.clicks, 0);
  const anchor = f.bookmarkArticles[0].querySelector("a[href]");
  anchor.setAttribute("href", f.location.href);
  anchor.pathname = f.location.pathname;
  await f.action("unsaved");
  await f.tick(160);
  assert.equal(f.clicks, 1);
  assert.equal(f.count("decision"), 1);
});

test("Ambiguous bookmark buttons refuse Unsave without clicking or recording a decision", async () => {
  const f = await fixture({ bookmarks: [{ saved: true }, { saved: true, icon: true }] });
  await f.action("unsaved");
  await f.tick(3000);
  assert.equal(f.bookmarkControls.length, 2);
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.element("bar").hidden, false);
  assert.match(f.element("status").textContent, /Bookmark unavailable/);
});

test("Conflicting saved labels on one bookmark icon also refuse Unsave", async () => {
  const f = await fixture({ bookmarks: [{ saved: true, icon: true, conflictingLabel: true }] });
  await f.action("unsaved");
  await f.tick(3000);
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 0);
  assert.match(f.element("status").textContent, /Bookmark unavailable/);
});

test("Unsave records a decision only after the saved DOM control changes to unsaved", async () => {
  for (const icon of [false, true]) {
    const f = await fixture({ bookmarks: [{ saved: true, icon, transitionDelayMs: 320 }] });
    await f.action("unsaved");
    assert.equal(f.clicks, 1);
    assert.equal(f.bookmarkControls[0].saved, true);
    assert.equal(f.count("decision"), 0);
    await f.tick(160);
    assert.equal(f.count("decision"), 0);
    await f.tick(160);
    assert.equal(f.bookmarkControls[0].saved, false);
    assert.equal(f.bookmarkControls[0].label.getAttribute("aria-label"), "Save");
    assert.deepEqual(f.messages.filter(message => message.type === "decision"),
      [{ type: "decision", page: f.location.href, decision: "unsaved" }]);
    assert.equal(f.clicks, 1);
    assert.equal(f.element("bar").hidden, true);
  }
});

test("An already-unsaved DOM control is verified without toggling it back to saved", async () => {
  const f = await fixture({ bookmarks: [{ saved: false, icon: true }] });
  await f.action("unsaved");
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 1);
  assert.equal(f.bookmarkControls[0].saved, false);
});

// Live /reels/ layout observed on 2026-12-05: ten sibling DIV players in one
// main, one onscreen video, nested role=button controls with Remove/Save SVGs,
// and an offscreen "Watch full feature" link to a different post. Keep that
// conflicting permalink: main-wide identity checks must fail this regression.
function reelPlayers(bookmark = {}, active = {}) {
  return [
    { reelPlayer: true, articleLinks: [], bookmarks: [{ saved: true, icon: true, ...bookmark }], ...active },
    ...Array.from({ length: 9 }, (_, index) => ({
      reelPlayer: true, top: 1000 + index * 600,
      articleLinks: index === 3 ? ["https://www.instagram.com/p/fullFeature/"] : [],
      bookmarks: [{ saved: false, icon: true }]
    }))
  ];
}

test("Unsave finds the shared bookmark outside a post carousel's video slides", async () => {
  const f = await fixture({ url: "https://www.instagram.com/p/a/", noArticle: true,
    videoCarousel: true, bookmarks: [{ saved: true, icon: true }] });
  await f.action("unsaved");
  await f.tick(320);
  assert.equal(f.clicks, 1);
  assert.equal(f.bookmarkControls[0].saved, false);
  assert.equal(f.count("decision"), 1);
});

test("An adjacent reel's Save icon cannot confirm a failed click during a scroll", async () => {
  const f = await fixture({ articles: reelPlayers({ changeOnClick: false }) });
  await f.action("unsaved");
  assert.equal(f.clicks, 1);
  // The next player enters the viewport before Instagram updates the URL.
  for (const [player, top] of [[f.bookmarkArticles[0], -1000], [f.bookmarkArticles[1], 100]]) {
    const reposition = node => { node.top = top; node.children.forEach(reposition); };
    reposition(player);
  }
  await f.tick(4000);
  assert.equal(f.bookmarkControls[0].saved, true);
  assert.equal(f.count("decision"), 0);
  assert.match(f.element("status").textContent, /Couldn’t verify the bookmark changed/);
});

for (const saved of [true, false]) {
  test((saved ? "Unsave isolates" : "Manual unsave is verified in") + " the visible reel despite hidden preloads", async () => {
    const f = await fixture({ url: "https://www.instagram.com/reels/a/",
      articles: reelPlayers({ saved, transitionDelayMs: 320 }) });
    await f.action("unsaved");
    if (saved) {
      assert.equal(f.clicks, 1);
      assert.equal(f.count("decision"), 0);
      await f.tick(320);
    }
    assert.equal(f.clicks, saved ? 1 : 0);
    assert.equal(f.count("decision"), 1);
    assert.ok(f.bookmarkControls.every(control => !control.saved));
  });
}

test("A failed reel unsave can be completed manually and rechecked without another toggle", async () => {
  const control = { saved: true, changeOnClick: false };
  const articles = reelPlayers();
  Object.assign(articles[0].bookmarks[0], control);
  const f = await fixture({ articles });
  await f.action("unsaved");
  await f.tick(4000);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.clicks, 1);
  assert.match(f.element("status").textContent, /Couldn’t verify the bookmark changed/);
  articles[0].bookmarks[0].changeOnClick = true;
  f.bookmarkControls[0].button.click();
  await f.action("unsaved");
  assert.equal(f.clicks, 2, "Retry must not save the manually unsaved reel again");
  assert.equal(f.count("decision"), 1);
  assert.equal(f.bookmarkControls[0].saved, false);
});

test("Undo restores only the visible reel among hidden preloads", async () => {
  const f = await fixture({ articles: reelPlayers({ saved: false, transitionDelayMs: 320 }),
    state: { restoring: true } });
  assert.equal(f.clicks, 1);
  assert.equal(f.count("restored"), 0);
  await f.tick(320);
  assert.equal(f.count("restored"), 1);
  assert.deepEqual(f.bookmarkControls.map(control => control.saved), [true, ...Array(9).fill(false)]);
});

for (const [name, active, second] of [
  ["a different permalink in the visible player", { articleUrl: "https://www.instagram.com/reel/b/",
    articleLinks: ["https://www.instagram.com/reel/b/"] }, {}],
  ["two visible players", {}, { top: 100 }],
  ["no visible player", { top: 1000 }, {}],
  ["multiple bookmarks in the active player", { bookmarks: [{ saved: true, icon: true }, { saved: true, icon: true }] }, {}],
  ["conflicting labels in the active player", { bookmarks: [{ saved: true, icon: true, conflictingLabel: true }] }, {}]
]) {
  test("Reel isolation still refuses " + name, async () => {
    const articles = reelPlayers({}, active);
    Object.assign(articles[1], second);
    const f = await fixture({ articles });
    await f.action("unsaved");
    await f.tick(3000);
    assert.equal(f.clicks, 0);
    assert.equal(f.count("decision"), 0);
    assert.match(f.element("status").textContent, /Bookmark unavailable/);
  });
}

test("Failed unsave verification keeps the item open and sends no decision", async () => {
  const f = await fixture({ bookmarks: [{ saved: true, icon: true, changeOnClick: false }] });
  await f.action("unsaved");
  await f.tick(4000);
  assert.equal(f.clicks, 1);
  assert.equal(f.bookmarkControls[0].saved, true);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.element("bar").hidden, false);
  assert.match(f.element("status").textContent, /Couldn’t verify the bookmark changed/);
  await f.action("later");
  assert.equal(f.messages.find(message => message.type === "decision").decision, "later");
  assert.equal(f.clicks, 1);
});

test("Reopened Keep and Later show the decision controls without clicking a bookmark", async () => {
  const f = await fixture({ bookmarks: [{ saved: true, icon: true }],
    state: { current: true, rereviewing: true, canUndo: false, detectUnavailable: false } });
  assert.equal(f.element("undo").disabled, true);
  f.state.canUndo = true;
  await f.refresh();
  assert.equal(f.element("undo").disabled, false);
  await f.action("kept");
  assert.equal(f.count("decision"), 1);
  assert.equal(f.count("restored"), 0);
  assert.equal(f.clicks, 0);
});

test("A recovered handoff refreshes the review bar before another Unsave can click Instagram", async () => {
  const f = await fixture({ bookmarks: [{ saved: true, icon: true }] });
  Object.assign(f.state, { current: false, handoffComplete: true, finished: "complete", canUndo: true });
  await f.action("unsaved");
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.element("progress").textContent, "Review queue complete");
  assert.equal(f.element("undo").disabled, false);
});

test("Restore saves the DOM bookmark, confirms restoration, and allows a review decision", async () => {
  const f = await fixture({ bookmarks: [{ saved: false, icon: true }], state: { restoring: true } });
  assert.equal(f.clicks, 1);
  assert.equal(f.count("restored"), 0);
  assert.equal(f.element("progress").textContent, "Undo unsave");
  await f.tick(160);
  assert.equal(f.bookmarkControls[0].saved, true);
  assert.equal(f.count("restored"), 1);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.element("restore").hidden, true);
  assert.equal(f.element("bar").hidden, false);
  assert.equal(f.element("status").textContent, "Choose Keep, Unsave, or Review later.");
  await f.action("kept");
  assert.equal(f.messages.find(message => message.type === "decision").decision, "kept");
  assert.equal(f.clicks, 1);
});

test("Failed restore preserves the retry flow and confirms only after a successful save", async () => {
  const control = { saved: false, changeOnClick: false };
  const f = await fixture({ bookmarks: [control], state: { restoring: true } });
  await f.tick(4000);
  assert.equal(f.count("restored"), 0);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.bookmarkControls[0].saved, false);
  assert.equal(f.element("restore").hidden, false);
  assert.match(f.element("status").textContent, /Couldn’t verify the bookmark changed/);
  control.changeOnClick = true;
  await f.retrySave();
  await f.tick(160);
  assert.equal(f.clicks, 2);
  assert.equal(f.bookmarkControls[0].saved, true);
  assert.equal(f.count("restored"), 1);
  assert.equal(f.element("restore").hidden, true);
});

for (const kind of ["comment", "caption", "comment heading"]) {
  test("A loaded post's " + kind + " cannot mark offscreen media and bookmark unavailable", async () => {
    const f = await fixture({ text: "A loaded post", offscreen: true, bookmarks: [{ saved: true }],
      ...(kind === "caption" ? { captionText: errorText } : { commentText: errorText, commentHeading: kind === "comment heading" }) });
    assert.ok(f.document.body.innerText.includes("this page isn't available"));
    assert.ok(f.media[0].getBoundingClientRect().top > 800);
    assert.ok(f.bookmarkControls[0].button.getBoundingClientRect().top > 800);
    await f.tick(12000);
    await f.mutate();
    await f.tick(1500);
    assert.equal(f.count("unavailable"), 0);
    assert.equal(f.count("decision"), 0);
    assert.equal(f.clicks, 0);
    assert.equal(f.element("bar").hidden, false);
  });
}

for (const [name, options] of [
  ["ordinary page text quoting the phrase", { errorTag: "p", text: "Comments about this page isn't available" }],
  ["hidden error heading", { errorTag: "h2", errorHidden: true }],
  ["hidden plain error", { errorTag: "span", errorHidden: true }],
  ["heading outside main content", { errorTag: "h2", errorOutsideMain: true }],
  ["plain error outside main content", { errorTag: "span", errorOutsideMain: true }],
  ["quoted plain error", { errorTag: "span", errorContainer: "blockquote" }],
  ["quoted error heading", { errorTag: "h2", errorContainer: "blockquote" }],
  ["error inside a post", { errorTag: "span", errorContainer: "article" }],
  ["heading quoting the phrase", { errorTag: "h2", text: "Comments about this page isn't available" }]
]) {
  test("Unavailable text requires a page-level error area: " + name, async () => {
    const f = await fixture(options);
    await f.tick(12000);
    assert.equal(f.count("unavailable"), 0);
  });
}

for (const [name, options] of [
  ["h1", { errorTag: "h1" }],
  ["h2", { errorTag: "h2" }],
  ["ARIA heading", { errorTag: "div", errorRole: "heading" }],
  ["plain span (Instagram error layout)", { errorTag: "span", responseStatus: 200 }],
  ["plain paragraph", { errorTag: "p" }],
  ["plain div", { errorTag: "div" }]
]) {
  test("A visible page-level " + name + " error still requires two-check confirmation", async () => {
    const f = await fixture(options);
    await f.tick(1199);
    assert.equal(f.count("unavailable"), 0);
    await f.tick(1);
    assert.equal(f.count("unavailable"), 1);
    assert.equal(f.clicks, 0);
  });
}

test("Detection confirms the error phrase for 1200ms, logs its signal once, and never clicks", async () => {
  const f = await fixture();
  await f.tick(1199);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
  await f.tick(10000);
  assert.equal(f.count("unavailable"), 1);
  assert.equal(f.debug.length, 1);
  assert.match(f.debug[0], /text: this page isn't available/);
  assert.equal(f.clicks, 0);
  assert.equal(f.count("decision"), 0);
});

test("A late plain-text error in a hidden queue tab is confirmed and skipped once", async () => {
  const f = await fixture({ text: "Loading…", errorTag: "span", hidden: true, throttle: true,
    state: { current: false, queued: true } });
  await f.tick(12000);
  f.document.body.innerText = errorText;
  await f.mutate();
  await f.tick(2999);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
  await f.tick(5000);
  assert.equal(f.count("unavailable"), 1);
  assert.equal(f.count("decision"), 0);
  assert.equal(f.clicks, 0);
});

test("Detection normalizes curly apostrophes and case", async () => {
  const f = await fixture({ text: "Sorry, THIS PAGE ISN’T AVAILABLE." });
  await f.tick(1200);
  assert.equal(f.count("unavailable"), 1);
});

const loadError = { title: "Page couldn't load • Instagram", text: "Something went wrong",
  errorTag: "h2", errorDetail: "There's an issue and the page could not be loaded.", responseStatus: 200 };

for (const title of ["Instagram", loadError.title]) {
  test("Valid article-free reel keeps caption and comment out of load-error detection: " + title, async () => {
    const f = await fixture({ title, text: "A loaded reel", offscreen: true, reelPlayer: true,
      bookmarks: [{ saved: true }], captionText: loadError.errorDetail,
      commentText: loadError.text, commentHeading: true });
    assert.equal(f.bookmarkArticles[0].localName, "div");
    assert.ok(f.media[0].getBoundingClientRect().top > 800);
    await f.tick(12000);
    await f.mutate();
    await f.tick(1500);
    assert.equal(f.count("unavailable"), 0);
    assert.equal(f.clicks, 0);
    assert.equal(f.element("bar").hidden, false);
  });
}

for (const outsideMain of [false, true]) {
  test("Instagram load error is confirmed once on a queued post, outside main: " + outsideMain, async () => {
    const f = await fixture({ ...loadError, url: "https://www.instagram.com/p/example/", errorOutsideMain: outsideMain });
    await f.tick(1199);
    assert.equal(f.count("unavailable"), 0);
    await f.tick(1);
    assert.equal(f.count("unavailable"), 1);
    await f.tick(5000);
    assert.equal(f.count("unavailable"), 1);
    assert.equal(f.clicks, 0);
  });
}

for (const [label, changes] of [
  ["generic heading alone", { title: "Instagram", errorDetail: "" }],
  ["stale error title alone", { text: "Loading", errorDetail: "" }],
  ["quoted post text", { errorContainer: "article" }],
  ["visible reel", { media: true }],
  ["ordinary browsing", { state: { current: false, detectUnavailable: false } }],
  ["Undo tab", { state: { rereviewing: true, detectUnavailable: false } }]
]) {
  test("Instagram load error excludes " + label, async () => {
    const f = await fixture({ ...loadError, ...changes });
    await f.tick(12000);
    assert.equal(f.count("unavailable"), 0);
  });
}

test("A late load error in a waiting tab is detected even before Instagram updates the title", async () => {
  const f = await fixture({ ...loadError, title: "Instagram", text: "Loading", hidden: true,
    state: { current: false, detectUnavailable: true } });
  await f.tick(12000);
  assert.equal(f.count("unavailable"), 0);
  f.document.body.innerText = "Something went wrong";
  await f.mutate();
  await f.tick(1499);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
});

test("A navigation 404 is sufficient without error text and logs both signals when present", async () => {
  const f = await fixture({ text: "", responseStatus: 404 });
  await f.tick(1200);
  assert.equal(f.count("unavailable"), 1);
  assert.match(f.debug[0], /navigation: 404/);
  const g = await fixture({ responseStatus: 404 });
  await g.tick(1200);
  assert.match(g.debug[0], /text: this page isn't available, navigation: 404/);
});

test("A merely loading page with no error signal is never marked unavailable", async () => {
  const f = await fixture({ text: "Loading…" });
  await f.tick(11000);
  assert.equal(f.count("unavailable"), 0);
  assert.equal(f.debug.length, 0);
});

test("Transient error signals must persist through a second confirmation window", async () => {
  const f = await fixture();
  await f.tick(900);
  f.document.body.innerText = "Loading…";
  await f.tick(300);
  assert.equal(f.count("unavailable"), 0);
  f.document.body.innerText = errorText;
  await f.tick(1499);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
});

test("Visible video or a large image prevents unavailable detection even with error signals", async () => {
  for (const type of ["video", "image"]) {
    const f = await fixture({ responseStatus: 404 });
    await f.tick(900);
    if (type === "video") f.video();
    else f.image(200, 200);
    await f.tick(11000);
    assert.equal(f.count("unavailable"), 0);
    assert.equal(f.count("available"), 1);
  }
});

test("Small avatars do not count as large media for unavailable detection", async () => {
  const f = await fixture();
  f.image(50, 50);
  await f.tick(1200);
  assert.equal(f.count("unavailable"), 1);
});

test("Ordinary Instagram browsing never starts detection", async () => {
  const f = await fixture({ state: { current: false, queued: false, detectUnavailable: false } });
  await f.tick(11000);
  assert.equal(f.count("unavailable"), 0);
  assert.equal(f.navigationReads, 0);
});

test("Hidden waiting tabs detect errors with timers throttled to one-second intervals", async () => {
  const f = await fixture({ hidden: true, throttle: true, state: { current: false, queued: true } });
  await f.tick(1999);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
  assert.equal(f.count("available"), 0);
});

test("Restoring and re-reviewing Undo tabs ignore unavailable detection", async () => {
  for (const state of [{ restoring: true }, { rereviewing: true, detectUnavailable: false }]) {
    const f = await fixture({ hidden: true, state });
    await f.tick(11000);
    assert.equal(f.count("unavailable"), 0);
    assert.equal(f.navigationReads, 0);
  }
});

test("Detection stops after its ten-second window and checks only the first 3000 text characters", async () => {
  const f = await fixture({ text: "Loading…" });
  await f.tick(11000);
  const reads = f.navigationReads;
  f.document.body.innerText = errorText;
  await f.tick(3000);
  assert.equal(f.count("unavailable"), 0);
  assert.equal(f.navigationReads, reads);
  const g = await fixture({ text: " ".repeat(3001) + errorText });
  await g.tick(11000);
  assert.equal(g.count("unavailable"), 0);
});

test("A visible available item shows the side note for four seconds without moving the bar", async () => {
  const f = await fixture({ text: "A real reel", media: true, state: { notice: 2 }, position: { x: 0.2, y: 0.4 } });
  const note = f.element("unavailable-notice");
  const barStyle = structuredClone(f.element("bar").style);
  assert.equal(note.textContent, "2 saved items were unavailable and were skipped.");
  assert.equal(note.hidden, false);
  assert.equal(f.count("noticeShown"), 1);
  assert.equal(f.count("available"), 1);
  await f.refresh();
  assert.equal(f.count("available"), 1);
  assert.deepEqual(f.element("bar").style, barStyle);
  assert.equal(f.element("bar").hidden, false);
  await f.tick(3999);
  assert.equal(note.hidden, false);
  await f.tick(1);
  assert.equal(note.hidden, true);
  assert.match(f.shadow.innerHTML, /prefers-reduced-motion: reduce/);
  assert.match(f.shadow.innerHTML, /role="status" aria-live="polite"/);
});

test("A second side note replaces its text and restarts the lifetime", async () => {
  const f = await fixture({ media: true, state: { notice: 1 } });
  const note = f.element("unavailable-notice");
  assert.equal(note.textContent, "The previous saved item was unavailable and was skipped.");
  await f.tick(2000);
  f.state.notice = 3;
  await f.refresh();
  assert.equal(note.textContent, "3 saved items were unavailable and were skipped.");
  await f.tick(2000);
  assert.equal(note.hidden, false);
  await f.tick(2000);
  assert.equal(note.hidden, true);
});

test("A hidden available item keeps its notice until it becomes visible", async () => {
  const f = await fixture({ hidden: true, media: true, state: { notice: 1 } });
  assert.equal(f.count("noticeShown"), 0);
  assert.equal(f.count("available"), 0);
  await f.visible();
  assert.equal(f.count("noticeShown"), 1);
  assert.equal(f.count("available"), 1);
  assert.equal(f.element("unavailable-notice").hidden, false);
});

test("Waiting available tabs acknowledge successful display only after becoming current", async () => {
  const f = await fixture({ media: true, state: { current: false, queued: true, notice: 1 } });
  assert.equal(f.count("noticeShown"), 0);
  assert.equal(f.count("available"), 0);
  f.state.current = true;
  await f.refresh();
  assert.equal(f.count("noticeShown"), 1);
  assert.equal(f.count("available"), 1);
});

test("Unavailable pages do not consume notices intended for the next real item", async () => {
  const f = await fixture({ state: { notice: 2 } });
  await f.tick(1200);
  assert.equal(f.count("unavailable"), 1);
  assert.equal(f.count("noticeShown"), 0);
  assert.equal(f.element("unavailable-notice").hidden, true);
});

test("The last automatic skip displays its notice in the finished panel", async () => {
  const f = await fixture({ state: { notice: 1 }, unavailableResult: { done: true, canUndo: false, notice: 2 } });
  await f.tick(1200);
  assert.equal(f.element("progress").textContent, "Review queue complete");
  assert.equal(f.element("status").textContent, "2 saved items were unavailable and were skipped.");
  assert.equal(f.element("unavailable-notice").hidden, true);
  assert.equal(f.count("noticeShown"), 1);
});

test("Circuit-breaker responses display the pause explanation if the tab remains open", async () => {
  const message = "10 items in a row looked unavailable. You may be logged out or Instagram may be limiting this account. Check Instagram, then resume.";
  const f = await fixture({ unavailableResult: { paused: true, message } });
  await f.tick(1200);
  assert.equal(f.element("progress").textContent, "Review paused");
  assert.equal(f.element("status").textContent, message);
});

test("Navigating away invalidates a pending unavailable confirmation", async () => {
  const f = await fixture();
  await f.tick(900);
  f.location.pathname = "/reel/b/";
  f.state.detectUnavailable = false;
  f.state.current = false;
  await f.tick(1000);
  assert.equal(f.count("unavailable"), 0);
});

test("Media arriving after detection times out still counts as successfully shown and receives its notice", async () => {
  const f = await fixture({ text: "Loading…", state: { notice: 1 } });
  await f.tick(11000);
  assert.equal(f.count("unavailable"), 0);
  await f.mediaEvent("loadedmetadata", f.video());
  assert.equal(f.count("available"), 1);
  assert.equal(f.count("noticeShown"), 1);
  assert.equal(f.element("unavailable-notice").hidden, false);
});

test("A stale navigation 404 from another SPA route cannot flag a merely loading item", async () => {
  const f = await fixture({ text: "Loading…", responseStatus: 404, navigationName: "https://www.instagram.com/reel/previous/" });
  await f.tick(11000);
  assert.equal(f.count("unavailable"), 0);
  const g = await fixture({ text: "", responseStatus: 404, navigationName: "https://www.instagram.com/reel/a/" });
  await g.tick(1200);
  assert.equal(g.count("unavailable"), 1);
});

test("An error rendered after the initial ten-second window is still confirmed and skipped", async () => {
  const f = await fixture({ text: "Loading…" });
  await f.tick(11000);
  f.document.body.innerText = errorText;
  await f.mutate();
  await f.tick(1499);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
});

test("An error replacing briefly visible media at the same URL re-arms detection", async () => {
  const f = await fixture({ text: "Loading…", media: true });
  assert.equal(f.count("available"), 1);
  await f.tick(2000);
  f.media.length = 0;
  f.document.body.innerText = errorText;
  await f.mutate();
  await f.tick(1500);
  assert.equal(f.count("unavailable"), 1);
});

test("Line-wrapped error headings are recognized without widening the error phrases", async () => {
  const f = await fixture({ errorTag: "h2", text: "Sorry, this page\nisn’t\u00a0available." });
  await f.tick(1200);
  assert.equal(f.count("unavailable"), 1);
});

test("Render observers remain disabled on ordinary browsing and both Undo states", async () => {
  for (const state of [
    { current: false, queued: false, detectUnavailable: false },
    { restoring: true },
    { rereviewing: true, detectUnavailable: false }
  ]) {
    const f = await fixture({ state, hidden: true });
    assert.equal(f.observerCount, 0);
    await f.mutate();
    await f.tick(12000);
    assert.equal(f.count("unavailable"), 0);
  }
});

test("Render changes cannot override visible-media safeguards", async () => {
  const f = await fixture({ text: "A real reel", media: true });
  f.document.body.innerText = errorText;
  await f.mutate();
  await f.tick(1500);
  assert.equal(f.count("unavailable"), 0);
  assert.equal(f.count("available"), 1);
});

test("Late transient error renders still require persistent confirmation", async () => {
  const f = await fixture({ text: "Loading…" });
  await f.tick(11000);
  f.document.body.innerText = errorText;
  await f.mutate();
  await f.tick(900);
  f.document.body.innerText = "Loading…";
  await f.mutate();
  await f.tick(1500);
  assert.equal(f.count("unavailable"), 0);
});

test("Losing queue authorization disconnects the observer and cancels its pending check", async () => {
  const f = await fixture({ text: "Loading…" });
  await f.tick(11000);
  assert.equal(f.observerCount, 1);
  f.document.body.innerText = errorText;
  await f.mutate();
  f.state.current = false;
  f.state.detectUnavailable = false;
  await f.refresh();
  assert.equal(f.observerCount, 0);
  await f.tick(1500);
  assert.equal(f.count("unavailable"), 0);
});

test("Late-render detection works in hidden waiting tabs with throttled timers", async () => {
  const f = await fixture({ text: "Loading…", hidden: true, throttle: true, state: { current: false, queued: true } });
  await f.tick(12000);
  f.document.body.innerText = errorText;
  await f.mutate();
  await f.tick(3000);
  assert.equal(f.count("unavailable"), 1);
});

test("Evidence arriving near the polling deadline still receives its confirmation check", async () => {
  const f = await fixture({ text: "Loading…" });
  await f.tick(9600);
  f.document.body.innerText = errorText;
  await f.tick(1499);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
});

test("A failed unavailable handoff remains visible even when an intervening state refresh hid the bar", async () => {
  const f = await fixture({ loseQueueWhileReporting: true,
    unavailableResult: { error: "Simulated navigation failure" } });
  await f.tick(1200);
  assert.equal(f.element("bar").hidden, false);
  assert.equal(f.host.isConnected, true);
  assert.match(f.element("status").textContent, /Simulated navigation failure/);
});

test("Reloading a failed review page displays its persisted handoff error instead of hiding the bar", async () => {
  const f = await fixture({ state: { current: false, queued: true, detectUnavailable: false,
    reviewError: "Couldn’t open the next review item: Simulated navigation failure" } });
  assert.equal(f.element("bar").hidden, false);
  assert.equal(f.element("progress").textContent, "Review interrupted");
  assert.match(f.element("status").textContent, /Return to review/);
  await f.tick(2000);
  assert.equal(f.count("unavailable"), 0);
});

test("An authorized redirected profile error uses the same two-check detector without manual review actions", async () => {
  const f = await fixture({ url: "https://www.instagram.com/wholelottawindy/",
    state: { current: false, queued: true, detectUnavailable: true, redirected: true } });
  await f.tick(1199);
  assert.equal(f.count("unavailable"), 0);
  await f.tick(1);
  assert.equal(f.count("unavailable"), 1);
  assert.equal(f.element("bar").hidden, true);
  assert.equal(f.clicks, 0);
});

test("A normal profile page remains excluded without redirect authorization", async () => {
  const f = await fixture({ url: "https://www.instagram.com/wholelottawindy/",
    state: { current: false, queued: false, detectUnavailable: false } });
  await f.tick(3000);
  assert.equal(f.count("unavailable"), 0);
  assert.equal(f.observerCount, 0);
});

test("A queued redirect to a populated creator profile skips after confirmation despite profile media", async () => {
  for (const hidden of [false, true]) {
    const f = await fixture({ url: "https://www.instagram.com/azelefakhan/",
      text: "azelefakhan · Posts · Followers · Following", media: true, hidden,
      state: { current: false, detectUnavailable: true } });
    await f.tick(1199);
    assert.equal(f.count("unavailable"), 0);
    assert.equal(f.count("pageAvailable"), 0, "Profile media cannot confirm the queued post");
    await f.tick(1);
    assert.equal(f.count("unavailable"), 1);
    assert.equal(f.count("decision"), 0);
    assert.equal(f.clicks, 0);
  }
});

test("Profile redirect confirmation stops if queue authorization is revoked", async () => {
  const f = await fixture({ url: "https://www.instagram.com/azelefakhan/",
    text: "Posts · Followers · Following", state: { current: false, detectUnavailable: true } });
  await f.tick(600);
  f.state.detectUnavailable = false;
  await f.refresh();
  await f.tick(2000);
  assert.equal(f.count("unavailable"), 0);
});

test("Populated profiles in ordinary browsing or Undo never skip", async () => {
  for (const state of [{ current: false, detectUnavailable: false },
    { current: false, detectUnavailable: true, rereviewing: true }]) {
    const f = await fixture({ url: "https://www.instagram.com/azelefakhan/",
      text: "Posts · Followers · Following", media: true, state });
    await f.tick(3000);
    assert.equal(f.count("unavailable"), 0);
    assert.equal(f.count("pageAvailable"), 0);
  }
});

test("Visible media reports readiness for hidden preloads before they become the shown item", async () => {
  const f = await fixture({ media: true, hidden: true, state: { current: false, queued: true } });
  assert.equal(f.count("pageAvailable"), 1);
  assert.equal(f.count("available"), 0);
  f.state.current = true;
  await f.visible();
  assert.equal(f.count("pageAvailable"), 1);
  assert.equal(f.count("available"), 1);
});

test("Trusted same-tab profile clicks report a browsing detour, while untrusted and new-tab clicks do not", async () => {
  const destination = "https://www.instagram.com/wholelottawindy/";
  const f = await fixture({ text: "Loading…" });
  await f.linkClick(destination, { isTrusted: false });
  await f.linkClick(destination, { ctrlKey: true });
  await f.linkClick(destination, { target: "_blank" });
  await f.linkClick("https://www.instagram.com/p/another/");
  assert.equal(f.count("browse"), 0);
  await f.linkClick(destination);
  assert.equal(f.count("browse"), 1);
});
