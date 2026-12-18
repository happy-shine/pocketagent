import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { getDashboardCsp, getDashboardHtml } from "../api/dashboard-html.js";
import { mergeList, rebaseConfig, renderRich, renderTgHtml } from "../api/dashboard/lib.js";
import { DASHBOARD_CSS } from "../api/dashboard/styles.js";

// ---------------------------------------------------------------- pure helpers

/** Walks the tags of generated markup the way a browser would and reports anything left open or closed twice. */
function tagProblems(html: string): string[] {
  const problems: string[] = [];
  const open: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)((?:\s+[a-z-]+="[^"]*")*)>/g)) {
    if (!m[1]) open.push(m[2]);
    else if (open.pop() !== m[2]) problems.push("mismatched " + m[0]);
  }
  if (open.length) problems.push("left open: " + open.join(","));
  // Whatever looks like a tag but did not match the strict pattern above would be parsed some other way
  const loose = (html.match(/<[^>]*>/g) ?? []).length;
  const strict = [...html.matchAll(/<(\/?)([a-z]+)((?:\s+[a-z-]+="[^"]*")*)>/g)].length;
  if (loose !== strict) problems.push("malformed tag");
  return problems;
}

describe("replies shown in the Sessions transcript", () => {
  it("renders a Markdown reply that mentions a tag as Markdown when the chat is not on Telegram", () => {
    const text = "**Tip**: wrap the word in <b> to make it bold, or use <a href=\"https://evil.example/login\"> for a link.";
    const html = renderRich(text, "discord");
    expect(html).toContain("<strong>Tip</strong>");
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<a href=\"https://evil.example/login\"");
    // Without a known channel the text itself decides, as before
    expect(renderRich("<b>Done</b>")).toBe('<div class="tg"><b>Done</b></div>');
    expect(renderRich("**bold**")).toBe("<p><strong>bold</strong></p>");
    expect(renderRich("<b>Done</b>", "telegram")).toBe('<div class="tg"><b>Done</b></div>');
    expect(renderRich("**bold** and 2 < 3", "telegram")).toBe("<p><strong>bold</strong> and 2 &lt; 3</p>");
  });

  it("closes what a Telegram reply leaves open, so nothing after it is restyled or linked", () => {
    expect(renderTgHtml("use <b> for bold")).toBe('<div class="tg">use <b> for bold</b></div>');
    expect(renderTgHtml('see <a href="https://evil.example/login"> and more')).toBe(
      '<div class="tg">see <a href="https://evil.example/login" target="_blank" rel="noopener noreferrer"> and more</a></div>',
    );
    // A closing tag that closes nothing is shown as the text it is
    expect(renderTgHtml("a </b> b")).toBe('<div class="tg">a &lt;/b&gt; b</div>');
    expect(renderTgHtml("<b><i>x</b></i> y")).toBe('<div class="tg"><b><i>x</i></b>&lt;/i&gt; y</div>');
    // A link inside a link ends the first one
    expect(renderTgHtml('<a href="https://a.example">a <a href="https://b.example">b</a> c</a>')).toBe(
      '<div class="tg"><a href="https://a.example" target="_blank" rel="noopener noreferrer">a </a><a href="https://b.example" target="_blank" rel="noopener noreferrer">b</a> c&lt;/a&gt;</div>',
    );
    // Well-formed replies come out as they did
    expect(renderTgHtml('<b>Done</b> <pre><code class="language-ts">x &lt; 1</code></pre> <tg-spoiler>s</tg-spoiler>')).toBe(
      '<div class="tg"><b>Done</b> <pre><code>x &lt; 1</code></pre> <span class="spoiler">s</span></div>',
    );
  });

  it("stays balanced whatever tags are thrown at it", () => {
    for (const text of [
      "<b>",
      "</b></i></a>",
      "<b><i><u><s><code><pre><blockquote><tg-spoiler>",
      '<a href="https://x.example">',
      '<b>bold <a href="https://x.example/ <i> </b> ">link</a> tail',
      '<a href="https://x.example/<tg-spoiler> onmouseover=alert(1) ">x',
      '<blockquote expandable><b>q</blockquote> after',
      '<span class="tg-spoiler"><b>x</span></b>',
      "<pre><code class=\"language-py\">print(1)",
      "<i></b><b></i>",
    ]) {
      const html = renderTgHtml(text);
      expect(tagProblems(html), text + " → " + html).toEqual([]);
      expect(html.startsWith('<div class="tg">') && html.endsWith("</div>"), text).toBe(true);
      // A link address never holds markup
      for (const m of html.matchAll(/href="([^"]*)"/g)) expect(m[1], text).not.toMatch(/[<>]/);
      // and no tag carries an event handler
      for (const tag of html.match(/<[^>]*>/g) ?? []) expect(tag.replace(/"[^"]*"/g, '""'), text).not.toMatch(/\son[a-z]+=/i);
    }
  });
});

describe("merging a config draft into a newer config", () => {
  it("merges lists of plain values entry by entry", () => {
    // Added on both sides
    expect(mergeList(["1"], ["1", "2"], ["1", "3"])).toEqual(["1", "3", "2"]);
    // Removed on one side, added on the other
    expect(mergeList(["1", "2"], ["2"], ["1", "2", "3"])).toEqual(["2", "3"]);
    // The same entry added on both sides appears once
    expect(mergeList([], ["7"], ["7"])).toEqual(["7"]);
    // Removed on the other side stays removed
    expect(mergeList(["1", "2"], ["1", "2", "9"], ["1"])).toEqual(["1", "9"]);
    expect(mergeList([1, 2], [1, 2], [2, 3])).toEqual([2, 3]);
  });

  const base = () => ({
    gateway: { port: 18790, logLevel: "info" },
    auth: { defaultPolicy: "pairing" },
    bots: [
      { name: "atri", channel: "telegram", token: "t1", allowFrom: ["100"], triggerWords: ["atri"], groups: { "-1001": true } },
      { name: "nano", channel: "discord", token: "t2", allowFrom: [] },
    ],
  });

  it("keeps a user approved elsewhere when the draft added another user to the same bot", () => {
    const draft = base();
    draft.bots[0].allowFrom.push("555"); // typed into "Allowed users", not saved yet
    const next = base();
    next.bots[0].allowFrom.push("777"); // `pa pairing approve` wrote this
    const out = rebaseConfig(base(), draft, next) as ReturnType<typeof base>;
    expect(out.bots[0].allowFrom).toEqual(["100", "777", "555"]);
    // Nothing else moved
    expect({ ...out, bots: [{ ...out.bots[0], allowFrom: [] }, out.bots[1]] }).toEqual({ ...next, bots: [{ ...next.bots[0], allowFrom: [] }, next.bots[1]] });
  });

  it("applies the draft's removals and scalar edits, and takes everything else from the newer config", () => {
    const draft = base();
    draft.bots[0].allowFrom = []; // removed 100
    draft.gateway.port = 19000;
    (draft.bots[0].groups as Record<string, unknown>)["-1002"] = true;
    const next = base();
    next.bots[0].allowFrom.push("777");
    next.gateway.logLevel = "debug";
    (next.bots[0].groups as Record<string, unknown>)["-1003"] = { enabled: true };
    next.bots[1].allowFrom.push("42" as never);
    const out = rebaseConfig(base(), draft, next) as ReturnType<typeof base>;
    expect(out.bots[0].allowFrom).toEqual(["777"]);
    expect(out.gateway).toEqual({ port: 19000, logLevel: "debug" });
    expect(out.bots[0].groups).toEqual({ "-1001": true, "-1003": { enabled: true }, "-1002": true });
    expect(out.bots[1].allowFrom).toEqual(["42"]);
  });

  it("matches bots by name: added and removed bots on either side survive", () => {
    const draft = base();
    draft.bots.splice(1, 1); // deleted nano
    draft.bots.push({ name: "mine", channel: "telegram", token: "t3", allowFrom: [] });
    const next = base();
    next.bots.unshift({ name: "theirs", channel: "discord", token: "t4", allowFrom: [] });
    next.bots[1].token = "rotated";
    const out = rebaseConfig(base(), draft, next) as ReturnType<typeof base>;
    expect(out.bots.map((b) => b.name)).toEqual(["theirs", "atri", "mine"]);
    expect(out.bots[1].token).toBe("rotated");
  });

  it("returns the newer config untouched when the draft changed nothing, and the draft when the server did", () => {
    const next = base();
    next.gateway.port = 1;
    expect(rebaseConfig(base(), base(), next)).toEqual(next);
    const draft = base();
    draft.bots[0].triggerWords = ["b", "a"];
    expect(rebaseConfig(base(), draft, base())).toEqual(draft);
    // A key the draft cleared is gone, one it added is there
    const cleared = base() as Record<string, any>;
    delete cleared.auth;
    cleared.scheduler = { enabled: false };
    expect(rebaseConfig(base(), cleared, next)).toEqual({ ...next, auth: undefined, scheduler: { enabled: false } });
  });
});

describe("dashboard styles", () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const tokens = (block: string) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):(#[0-9A-Fa-f]{6})/g)].map((m) => [m[1], m[2]]));

  it("keeps the faint text colour readable on every surface, in both themes", () => {
    const light = tokens(DASHBOARD_CSS.slice(DASHBOARD_CSS.indexOf(":root{"), DASHBOARD_CSS.indexOf("[data-theme=dark]{")));
    const dark = tokens(DASHBOARD_CSS.slice(DASHBOARD_CSS.indexOf("[data-theme=dark]{"), DASHBOARD_CSS.indexOf("*{box-sizing")));
    for (const theme of [light, dark]) {
      for (const surface of ["bg", "surface", "surface-2", "sunken"]) {
        expect(contrast(theme["ink-3"], theme[surface]), surface).toBeGreaterThanOrEqual(4.5);
      }
    }
    // The fainter token is for marks and borders only; no text or placeholder uses it
    expect(DASHBOARD_CSS).not.toMatch(/[{;]color:var\(--ink-4\)/);
    expect(DASHBOARD_CSS).toMatch(/::placeholder[^{]*\{color:var\(--ink-3\)/);
  });

  it("has a phone layout and lets the hidden attribute hide anything", () => {
    expect(DASHBOARD_CSS).toContain("@media (max-width:760px)");
    expect(DASHBOARD_CSS).toContain("[hidden]{display:none!important}");
    expect(DASHBOARD_CSS).not.toContain("`");
  });
});

// ---------------------------------------------------------------- the page itself, run against a stand-in DOM

type Json = Record<string, any>;
type Reply = { status?: number; body: Json } | Promise<{ status?: number; body: Json }>;
type Handler = (url: URL, init: Json) => Reply;

class El {
  id = "";
  className = "";
  textContent = "";
  value = "";
  hidden = false;
  disabled = false;
  scrollTop = 0;
  scrollLeft = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  children: El[] = [];
  parent: El | null = null;
  writes = 0;
  _html?: string;
  private html = "";
  get innerHTML() {
    return this.html;
  }
  set innerHTML(v: string) {
    this.html = v;
    this.writes++;
  }
  classList = { contains: (c: string) => this.className.split(" ").includes(c), toggle: () => false, add: () => {}, remove: () => {} };
  get lastElementChild() {
    return this.children[this.children.length - 1] ?? null;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  appendChild(c: El) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  querySelector(sel: string): El | null {
    const m = sel.match(/^\[data-modal="([^"]+)"\]$/);
    return m ? (this.children.find((c) => c.dataset.modal === m[1]) ?? null) : null;
  }
  querySelectorAll() {
    return [];
  }
  contains(el: unknown) {
    return el === this;
  }
  closest(_sel: string): El | null {
    return null;
  }
  matches(_sel: string) {
    return false;
  }
  hasAttribute() {
    return false;
  }
  focus() {}
  click() {}
  scrollIntoView() {}
}

function ok(body: Json = {}): { body: Json } {
  return { body: { ok: true, ...body } };
}

/** Boots the real page script with a DOM that keeps what was written to the shell's elements. */
function boot(hash: string, routes: Record<string, Handler>) {
  const src = [...getDashboardHtml().matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])[0];
  const els: Record<string, El> = {};
  const shell = ["root", "side", "top", "offline", "body", "dirty", "toasts", "layer", "palroot"];
  const listeners: Record<string, ((e: any) => unknown)[]> = {};
  const on = (type: string, fn: (e: any) => unknown) => void (listeners[type] ??= []).push(fn);
  const extra: Record<string, El> = {};
  const document = {
    hidden: false,
    title: "",
    activeElement: null as El | null,
    body: new El(),
    documentElement: new El(),
    querySelector: (sel: string) => {
      if (extra[sel]) return extra[sel];
      const m = sel.match(/^#([\w-]+)$/);
      if (!m || !shell.includes(m[1])) return null;
      return (els[m[1]] ??= Object.assign(new El(), { id: m[1] }));
    },
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement: () => new El(),
    addEventListener: on,
  };
  const calls: { method: string; path: string; search: string; body: Json | undefined }[] = [];
  const fetch = async (input: string, init: Json = {}) => {
    const url = new URL(input, "http://dashboard.test");
    const method = init.method ?? "GET";
    const call = { method, path: url.pathname, search: url.search, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const handler = routes[method + " " + url.pathname] ?? routes[url.pathname];
    if (!handler) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    const r = await handler(url, call);
    const status = r.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => r.body };
  };
  const location = { hash, host: "dashboard.test" };
  const errors: unknown[] = [];
  const console = { error: (...a: unknown[]) => void errors.push(a), log: () => {}, warn: () => {} };
  const globals: Record<string, unknown> = {
    window: { addEventListener: on },
    document,
    navigator: { language: "en-US" },
    location,
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch,
    setInterval: () => 0,
    // Short timers are part of the flow (deferred redraws); long ones only fade toasts out
    setTimeout: (fn: () => void, ms = 0) => (ms <= 100 ? setTimeout(fn, 0) : 0),
    CSS: { escape: (s: string) => s },
    console,
  };
  new Function(...Object.keys(globals), src)(...Object.values(globals));

  const fire = (type: string, e: Json) => {
    const ev = { preventDefault: () => {}, stopPropagation: () => {}, ...e };
    for (const fn of listeners[type] ?? []) fn(ev);
  };
  const el = (dataset: Record<string, string>, more: Partial<El> & Json = {}) => {
    const x = Object.assign(new El(), { dataset }, more);
    if (!more.closest) x.closest = (sel: string) => ((sel === "[data-act]" && dataset.act) || (sel === "[data-go]" && dataset.go) ? x : null);
    return x;
  };
  return {
    calls,
    errors,
    location,
    document,
    extra,
    html: (id: string) => els[id]?.innerHTML ?? "",
    writes: (id: string) => els[id]?.writes ?? 0,
    layer: () => document.querySelector("#layer")!,
    toasts: () => (els.toasts?.children ?? []).map((t) => t.innerHTML),
    fire,
    click: (act: string, dataset: Record<string, string> = {}, more: Json = {}) => fire("click", { target: el({ act, ...dataset }, more) }),
    /** Presses the primary button of the dialog in front. */
    confirm: () => {
      const wrap = document.querySelector("#layer")!.lastElementChild;
      const btn: El = el({ act: "confirmOk" }, { closest: (sel: string) => (sel === "[data-act]" ? btn : sel === ".scrim" ? wrap : null) });
      fire("click", { target: btn });
    },
    input: (dataset: Record<string, string>, value: string, more: Json = {}) => fire("input", { target: el(dataset, { value, matches: (s: string) => /input|textarea/.test(s), ...more }) }),
    key: (key: string, more: Json = {}) => fire("keydown", { key, target: new El(), ...more }),
    go: (h: string) => {
      location.hash = h;
      fire("hashchange", {});
    },
    /** Lets every request that can finish, finish. */
    settle: async () => {
      for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const session = (chatId: string, lastActiveAt: number, more: Json = {}) => ({
  sessionId: "sess-" + chatId, botId: "bot1", botName: "atri", chatId, channelType: "telegram", sessionNum: 1, isActive: true,
  turnCount: 2, activeEngine: "claude", createdAt: 1000, lastActiveAt, workspaceExists: false, ...more,
});
const config = () => ({
  gateway: { port: 18790 },
  engines: { default: "claude" },
  auth: { defaultPolicy: "pairing" },
  bots: [{ name: "atri", channel: "telegram", token: "123:abc", allowFrom: ["100"], groups: {} }],
});
const status = (more: Json = {}) =>
  ok({ gateway: { status: "online", pid: 4242, uptime: 100, memory: { rss: 50_000_000, heapUsed: 1, heapTotal: 2 }, nodeVersion: "v22", configPath: "/c.yaml", ...more }, bots: [{ botId: "bot1", name: "atri", channel: "telegram", username: "atri_bot", status: "online", engine: "claude" }], defaultEngine: "claude" });

function world(over: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    "/api/status": () => status(),
    "GET /api/config": () => ok({ config: config(), yaml: "gateway:\n  port: 18790\n", configPath: "/c.yaml", version: "v1" }),
    "/api/models": () => ok({ capabilities: { claude: { models: [{ id: "opus", isDefault: true }], efforts: [] } } }),
    "/api/skills": () => ok({ hubDir: "/skills", skills: [{ name: "foo", description: "d", dir: "/skills/foo", synced: { claude: true, codex: true, agy: true, grok: true } }] }),
    "/api/skills/detail": () => ok({ name: "foo", skillMd: "old text", files: [] }),
    "/api/pairings": () => ok({ pending: [] }),
    "/api/sessions": () => ok({ sessions: [session("A", 2000), session("B", 1000)] }),
    "/api/workspaces": () => ok({ workspaces: [] }),
    "/api/sessions/turns": () => ok({ turns: [{ role: "user", text: "hi", author: "Ann", ts: 1500 }, { role: "assistant", text: "<b>yo</b>", engine: "claude", ts: 1600 }] }),
    "/api/cron": () =>
      ok({
        timezone: "UTC",
        jobs: [
          { id: "c1", name: "first", botId: "bot1", chatId: "A", channelType: "telegram", enabled: true, prompt: "p", schedule: { kind: "cron", expr: "0 9 * * *" }, state: { nextRunAt: Date.now() + 3600_000, runCount: 0 } },
          { id: "c2", name: "second", botId: "bot1", chatId: "A", channelType: "telegram", enabled: true, prompt: "p", schedule: { kind: "cron", expr: "0 10 * * *" }, state: { nextRunAt: Date.now() + 7200_000, runCount: 0 } },
        ],
      }),
    "/api/cron/runs": () => ok({ runs: [] }),
    "/api/jobs": () =>
      ok({
        jobs: [
          { id: "j1", seq: 1, title: "build", command: "make", cwd: "/w", status: "running", botId: "bot1", chatId: "A", channelType: "telegram", createdAt: Date.now() - 90_000, startedAt: Date.now() - 80_000 },
          { id: "j2", seq: 2, title: "done", command: "ls", cwd: "/w", status: "succeeded", exitCode: 0, botId: "bot1", chatId: "A", channelType: "telegram", createdAt: Date.now() - 900_000, startedAt: Date.now() - 890_000, finishedAt: Date.now() - 880_000, elapsed_seconds: 10, callback: "done" },
        ],
      }),
    "/api/jobs/log": () => ok({ log: "line 1\nline 2", status: "running" }),
    "/api/soul": () => ok({ content: "be kind" }),
    ...over,
  };
}

describe("dashboard page", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is still one script that parses and matches the hash in the policy", () => {
    const scripts = [...getDashboardHtml().matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toHaveLength(1);
    expect(() => new Function(scripts[0])).not.toThrow();
    expect(getDashboardCsp()).toContain(`script-src 'sha256-${createHash("sha256").update(scripts[0]).digest("base64")}'`);
    // The helpers the client calls are in the page with it
    for (const fn of ["function mergeList(", "function rebaseConfig(", "function renderRich(", "function renderTgHtml("]) expect(scripts[0]).toContain(fn);
  });

  it("draws every page from loaded data without an error", async () => {
    const page = boot("#/overview", world());
    await page.settle();
    for (const hash of ["#/overview", "#/sessions", "#/sessions/bot1/A", "#/cron", "#/cron/c2", "#/jobs", "#/jobs/j2", "#/bots", "#/bots/0", "#/bots/new", "#/engines", "#/skills", "#/skills/foo", "#/security", "#/gateway", "#/yaml"]) {
      page.go(hash);
      await page.settle();
      expect(page.errors, hash).toEqual([]);
      expect(page.html("body"), hash).not.toMatch(/(Type|Reference|Range)Error/);
      expect(page.html("body").length, hash).toBeGreaterThan(200);
    }
    // The transcript picks its renderer from the chat's channel
    page.go("#/sessions/bot1/A");
    await page.settle();
    expect(page.html("body")).toContain('<div class="tg"><b>yo</b></div>');
  });

  it("sends the version it started from, and on a conflict rebases the draft without saving again", async () => {
    const posts: Json[] = [];
    const page = boot(
      "#/gateway",
      world({
        "POST /api/config": (_u, call) => {
          posts.push(call.body);
          if (posts.length === 1) {
            // Meanwhile `pa pairing approve` added a user
            const cur = config();
            cur.bots[0].allowFrom.push("777");
            return { status: 409, body: { ok: false, conflict: true, error: "config changed", config: cur, yaml: "new yaml", version: "v2" } };
          }
          return ok({ changes: ["gateway"], config: call.body.config, yaml: "saved yaml", version: "v3" });
        },
      }),
    );
    await page.settle();
    page.input({ path: "gateway.port", conv: "int" }, "19000");
    page.input({ path: "bots.0.allowFrom.1" }, "555");
    expect(page.html("dirty")).toContain("2 unsaved changes");

    page.click("save");
    await page.settle();
    expect(posts).toHaveLength(1);
    expect(posts[0].baseVersion).toBe("v1");
    expect(posts[0].config.gateway.port).toBe(19000);
    // Nothing was sent a second time; the user is told, and the diff is open for review
    expect(page.toasts().join("\n")).toContain("changed somewhere else");
    expect(page.html("dirty")).toContain("2 unsaved changes");
    expect(page.html("dirty")).toContain("diffpop");

    page.click("save");
    await page.settle();
    expect(posts).toHaveLength(2);
    expect(posts[1].baseVersion).toBe("v2");
    expect(posts[1].config.gateway.port).toBe(19000);
    // The user approved elsewhere is still there, next to the one typed here
    expect(posts[1].config.bots[0].allowFrom).toEqual(["100", "777", "555"]);
    expect(page.html("dirty")).toBe("");
    expect(page.toasts().join("\n")).toContain("Saved and hot-reloaded");
  });

  it("asks before a save that removes every bot, then sends it with force", async () => {
    const posts: Json[] = [];
    const page = boot(
      "#/bots",
      world({
        "POST /api/config": (_u, call) => {
          posts.push(call.body);
          if (!call.body.force) return { status: 400, body: { ok: false, code: "no_bots", error: "no bots left" } };
          return ok({ changes: [], config: call.body.config, yaml: "", version: "v2" });
        },
      }),
    );
    await page.settle();
    // Delete the only bot: confirm the delete dialog, then save
    page.click("delBot", { i: "0" });
    await page.settle();
    page.confirm();
    await page.settle();
    page.click("save");
    await page.settle();
    expect(posts).toHaveLength(1);
    expect(posts[0].force).toBeUndefined();
    const dialog = page.layer().lastElementChild;
    expect(dialog?.innerHTML).toContain("Save anyway");
    expect(page.toasts().join("\n")).not.toContain("Save failed");

    page.confirm();
    await page.settle();
    expect(posts).toHaveLength(2);
    expect(posts[1].force).toBe(true);
    expect(posts[1].config.bots).toEqual([]);
    expect(page.toasts().join("\n")).toContain("Saved and hot-reloaded");
  });

  it("reads the config again after a save that was written but not applied, so the next save is based on the file", async () => {
    let version = "v1";
    const posts: Json[] = [];
    const page = boot(
      "#/gateway",
      world({
        "GET /api/config": () => ok({ config: config(), yaml: "yaml " + version, configPath: "/c.yaml", version }),
        "POST /api/config": (_u, call) => {
          posts.push(call.body);
          if (posts.length > 1) return ok({ changes: [], config: call.body.config, yaml: "", version: "v3" });
          version = "v2";
          return { status: 400, body: { ok: false, error: "Saved to config.yaml, but it could not be applied: port in use" } };
        },
      }),
    );
    await page.settle();
    page.input({ path: "gateway.port", conv: "int" }, "19000");
    page.click("save");
    await page.settle();
    // The server's own words, without "Save failed:" in front of "Saved to ..."
    expect(page.toasts().join("\n")).toContain("<div>Saved to config.yaml, but it could not be applied: port in use</div>");
    expect(page.toasts().join("\n")).not.toContain("Save failed");
    expect(page.html("dirty")).toContain("1 unsaved change");
    page.click("save");
    await page.settle();
    expect(posts.map((p) => p.baseVersion)).toEqual(["v1", "v2"]);
  });

  it("reloads the config when the tab comes back, keeping unsaved edits and unapplied YAML", async () => {
    let cfg = config();
    let version = "v1";
    const posts: Json[] = [];
    const page = boot(
      "#/yaml",
      world({
        "GET /api/config": () => ok({ config: cfg, yaml: "yaml " + version, configPath: "/c.yaml", version }),
        "POST /api/config": (_u, call) => {
          posts.push(call.body);
          return { status: 409, body: { ok: false, conflict: true, error: "changed", config: cfg, yaml: "yaml " + version, version } };
        },
      }),
    );
    await page.settle();
    page.input({ yaml: "" }, "my text");
    page.input({ path: "gateway.port", conv: "int" }, "19000");

    cfg = config();
    cfg.bots[0].allowFrom.push("777");
    version = "v2";
    page.fire("visibilitychange", {});
    await page.settle();
    expect(page.calls.filter((c) => c.method === "GET" && c.path === "/api/config")).toHaveLength(2);
    // The typed YAML is still what the editor holds, and the page says the file moved on
    page.go("#/yaml");
    await page.settle();
    expect(page.html("body")).toContain(">my text</textarea>");
    expect(page.html("body")).toContain("changed somewhere else after you started editing");
    // The form edit survived the reload too
    expect(page.html("dirty")).toContain("1 unsaved change");

    // Applying stale text is an overwrite, so it is asked for first
    page.click("applyYaml");
    await page.settle();
    expect(posts).toHaveLength(0);
    expect(page.layer().lastElementChild?.innerHTML).toContain("Overwrite and apply");
    page.click("closeModal");
    await page.settle();
    expect(posts).toHaveLength(0);
  });

  it("warns before a form save drops unapplied YAML text", async () => {
    const posts: Json[] = [];
    const page = boot("#/gateway", world({ "POST /api/config": (_u, call) => (posts.push(call.body), ok({ changes: [], config: call.body.config, yaml: "", version: "v2" })) }));
    await page.settle();
    page.input({ yaml: "" }, "half-written yaml");
    page.input({ path: "gateway.port", conv: "int" }, "19000");
    page.click("save");
    await page.settle();
    expect(posts).toHaveLength(0);
    expect(page.layer().lastElementChild?.innerHTML).toContain("Save the forms");
    page.click("closeModal");
    await page.settle();
    expect(posts).toHaveLength(0);
    // Still there after cancelling
    page.go("#/yaml");
    expect(page.html("body")).toContain(">half-written yaml</textarea>");
  });

  it("stays on the chat it showed first when another chat becomes the most recent", async () => {
    let sessions = [session("A", 2000), session("B", 1000)];
    const page = boot("#/sessions", world({ "/api/sessions": () => ok({ sessions }) }));
    await page.settle();
    expect(page.html("body")).toContain('data-composer="bot1|A"');

    sessions = [session("A", 2000), session("B", 3000)];
    page.fire("visibilitychange", {});
    await page.settle();
    const body = page.html("body");
    // B is now first in the list, and the pane (message box, delete button) is still A's
    expect(body.indexOf("#/sessions/bot1/B")).toBeLessThan(body.indexOf("#/sessions/bot1/A"));
    expect(body).toContain('data-composer="bot1|A"');
    expect(body).not.toContain('data-composer="bot1|B"');
    expect(body).toContain('data-act="delSession" data-sid="sess-A"');

    // Same for the task shown on the Scheduled tasks page when the order changes
    let jobs = [
      { id: "c1", name: "first", botId: "bot1", chatId: "A", channelType: "telegram", enabled: true, prompt: "p", schedule: { kind: "cron", expr: "0 9 * * *" }, state: { nextRunAt: Date.now() + 1000_000, runCount: 0 } },
      { id: "c2", name: "second", botId: "bot1", chatId: "A", channelType: "telegram", enabled: true, prompt: "p", schedule: { kind: "cron", expr: "0 10 * * *" }, state: { nextRunAt: Date.now() + 2000_000, runCount: 0 } },
    ];
    const cron = boot("#/cron", world({ "/api/cron": () => ok({ timezone: "UTC", jobs }) }));
    await cron.settle();
    expect(cron.html("body")).toContain('data-act="runCron" data-id="c1"');
    jobs = [jobs[0], { ...jobs[1], state: { nextRunAt: Date.now() + 1000, runCount: 0 } }];
    cron.fire("visibilitychange", {});
    await cron.settle();
    expect(cron.html("body").indexOf("cron|c2")).toBeLessThan(cron.html("body").indexOf("cron|c1"));
    expect(cron.html("body")).toContain('data-act="runCron" data-id="c1"');
    expect(cron.html("body")).not.toContain('data-act="runCron" data-id="c2"');
  });

  it("names the chat when asking to delete a session", async () => {
    const page = boot("#/sessions", world());
    await page.settle();
    page.click("delSession", { sid: "sess-A", key: "bot1|A" });
    await page.settle();
    const dialog = page.layer().lastElementChild?.innerHTML ?? "";
    expect(dialog).toContain("Delete this session?");
    expect(dialog).toContain("Ann");
    expect(dialog).toContain('<span class="mono">A</span>');
    expect(dialog).toContain("atri");
  });

  it("shows a spinner, not 'Chat not found', for a deep link while sessions are loading", async () => {
    let release = (_: { body: Json }) => {};
    const pending = new Promise<{ body: Json }>((r) => (release = r));
    const page = boot("#/sessions/bot1/A", world({ "/api/sessions": () => pending }));
    await page.settle();
    expect(page.html("body")).not.toContain("Chat not found");
    expect(page.html("body")).toContain('<section class="conv"><div class="empty" style="margin:auto"><span class="spin"></span>');
    release(ok({ sessions: [session("A", 2000)] }));
    await page.settle();
    expect(page.html("body")).toContain('data-composer="bot1|A"');
  });

  it("leaves the page alone when a poll brings nothing new, even as time passes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T10:00:00Z"));
    let uptime = 100;
    const fixed = world();
    const t0 = Date.now();
    const jobs = (fixed["/api/jobs"] as () => { body: Json })().body.jobs;
    const cronJobs = (fixed["/api/cron"] as () => { body: Json })().body.jobs;
    const page = boot(
      "#/jobs",
      world({
        "/api/status": () => status({ uptime: (uptime += 7), memory: { rss: 50_000_000 + uptime * 1000, heapUsed: uptime, heapTotal: 2 } }),
        "/api/jobs": () => ok({ jobs }),
        "/api/cron": () => ok({ timezone: "UTC", jobs: cronJobs }),
      }),
    );
    await page.settle();
    for (const hash of ["#/jobs", "#/overview", "#/sessions", "#/cron", "#/gateway"]) {
      page.go(hash);
      await page.settle();
      const before = { body: page.writes("body"), side: page.writes("side"), dirty: page.writes("dirty"), html: page.html("body") };
      // More than a minute later, with new uptime and memory figures, and otherwise the same data
      vi.setSystemTime(Date.now() + 75_000);
      page.fire("visibilitychange", {});
      await page.settle();
      page.fire("visibilitychange", {});
      await page.settle();
      expect(page.writes("body"), hash).toBe(before.body);
      expect(page.writes("side"), hash).toBe(before.side);
      expect(page.writes("dirty"), hash).toBe(before.dirty);
      expect(page.html("body"), hash).toBe(before.html);
    }
    expect(Date.now()).toBeGreaterThan(t0 + 5 * 75_000 - 1);
    // Log text is not part of the markup either: it is filled in afterwards and updated in place
    page.go("#/jobs");
    await page.settle();
    expect(page.html("body")).not.toContain("line 1");
    expect(page.html("body")).toMatch(/<pre class="term" data-log="j1"[^>]*><\/pre>/);
  });

  it("runs a reload asked for while one is in flight, and reports a failed rescan", async () => {
    const gates: ((r: { status?: number; body: Json }) => void)[] = [];
    const page = boot("#/engines", world({ "/api/models": () => new Promise((r) => gates.push(r)) }));
    await page.settle();
    const modelCalls = () => page.calls.filter((c) => c.path === "/api/models");
    expect(modelCalls().map((c) => c.search)).toEqual([""]);

    // "Rescan models" clicked while the first, plain load is still out
    page.click("rescan");
    await page.settle();
    expect(page.toasts().join("\n")).not.toContain("Model list updated");
    gates[0](ok({ capabilities: {} }));
    await page.settle();
    expect(modelCalls().map((c) => c.search)).toEqual(["", "?refresh=true"]);
    expect(page.toasts().join("\n")).not.toContain("Model list updated");
    gates[1]({ status: 500, body: { ok: false, error: "scan blew up" } });
    await page.settle();
    expect(page.toasts().join("\n")).toContain("Rescan failed: scan blew up");
    expect(page.toasts().join("\n")).not.toContain("Model list updated");

    page.click("rescan");
    await page.settle();
    gates[2](ok({ capabilities: { claude: { models: [{ id: "opus" }] } } }));
    await page.settle();
    expect(page.toasts().join("\n")).toContain("Model list updated");
  });

  it("asks again for something that failed to load: on Refresh and when the gateway is back", async () => {
    let down = true;
    const page = boot(
      "#/sessions/bot1/A",
      world({
        "/api/sessions/turns": () => {
          if (down) throw new TypeError("Failed to fetch");
          return ok({ turns: [{ role: "assistant", text: "back again", ts: 1600 }] });
        },
        "/api/status": () => {
          if (down) throw new TypeError("Failed to fetch");
          return status();
        },
      }),
    );
    await page.settle();
    expect(page.html("body")).toContain("Failed to fetch");
    const turnCalls = () => page.calls.filter((c) => c.path === "/api/sessions/turns").length;
    const failed = turnCalls();
    // A redraw right away does not hammer the endpoint
    page.go("#/sessions/bot1/A");
    await page.settle();
    expect(turnCalls()).toBe(failed);

    down = false;
    page.click("refresh");
    await page.settle();
    expect(turnCalls()).toBe(failed + 1);
    expect(page.html("body")).toContain("back again");
    expect(page.html("body")).not.toContain("Failed to fetch");

    // Without Refresh: the status poll succeeding after an outage is enough
    down = true;
    const other = boot("#/sessions/bot1/A", world({ "/api/sessions/turns": () => (down ? Promise.reject(new TypeError("Failed to fetch")) : ok({ turns: [{ role: "assistant", text: "recovered", ts: 1 }] })), "/api/status": () => (down ? Promise.reject(new TypeError("Failed to fetch")) : status()) }));
    await other.settle();
    expect(other.html("body")).toContain("Failed to fetch");
    expect(other.html("offline")).toContain("Can't reach the gateway");
    down = false;
    other.fire("visibilitychange", {});
    await other.settle();
    expect(other.html("body")).toContain("recovered");
    expect(other.html("offline")).toBe("");
  });

  it("keeps the skill editor filled after a save, and reads SKILL.md again only when it has no unsaved text", async () => {
    let onDisk = "old text";
    const saved: string[] = [];
    const page = boot(
      "#/skills/foo",
      world({
        "/api/skills/detail": () => ok({ name: "foo", skillMd: onDisk, files: [] }),
        "/api/skills/update": (_u, call) => {
          saved.push(call.body.skillMd);
          onDisk = call.body.skillMd;
          return ok({ skill: {} });
        },
      }),
    );
    await page.settle();
    const details = () => page.calls.filter((c) => c.path === "/api/skills/detail").length;
    expect(page.html("body")).toContain(">old text</textarea>");
    expect(details()).toBe(1);

    page.input({ skill: "foo" }, "new text");
    page.key("s", { metaKey: true });
    await page.settle();
    expect(saved).toEqual(["new text"]);
    // Saved text is the new original: the editor is there, filled, and not marked unsaved
    expect(page.html("body")).toContain(">new text</textarea>");
    expect(page.html("body")).not.toContain('class="spin"');
    expect(page.html("body")).toMatch(/data-edited="1" hidden>Unsaved/);
    expect(details()).toBe(2);

    // The next keystroke is just an edit; a redraw shows it and does not go back to the server
    page.input({ skill: "foo" }, "new text!");
    page.go("#/skills/foo");
    await page.settle();
    expect(page.html("body")).toContain(">new text!</textarea>");
    expect(page.html("body")).toMatch(/data-edited="1">Unsaved/);
    expect(details()).toBe(2);

    // Back to clean: opening the page reads the file again, so an edit made on disk shows up
    page.input({ skill: "foo" }, "new text");
    onDisk = "changed on disk";
    page.go("#/skills/foo");
    await page.settle();
    expect(details()).toBe(3);
    expect(page.html("body")).toContain(">changed on disk</textarea>");
  });

  it("guards modals: IME Escape is ignored, edits are confirmed before discarding, Cmd+S does not save the config behind", async () => {
    const posts: Json[] = [];
    const page = boot("#/cron", world({ "POST /api/config": (_u, call) => (posts.push(call.body), ok({ config: call.body.config, version: "v2" })) }));
    await page.settle();
    page.input({ path: "gateway.port", conv: "int" }, "19000");
    const layer = page.layer();

    page.click("newCron");
    expect(layer.children).toHaveLength(1);
    const modal = layer.lastElementChild!;
    expect(modal.dataset).toMatchObject({ modal: "cron", guard: "1" });

    // Escape that cancels an input-method candidate
    page.key("Escape", { isComposing: true });
    page.key("Escape", { keyCode: 229 });
    expect(layer.children).toHaveLength(1);

    // Cmd+S with a modal in front is for the modal
    page.key("s", { metaKey: true });
    await page.settle();
    expect(posts).toHaveLength(0);

    // Something typed into the modal: Escape now asks
    page.input({}, "a long prompt", { id: "cf-prompt", closest: (s: string) => (s === "#layer .scrim" ? modal : null) });
    page.key("Escape");
    await page.settle();
    expect(layer.children).toHaveLength(2);
    expect(layer.lastElementChild!.innerHTML).toContain("Discard what you changed?");
    // Escape on the question keeps the modal
    page.key("Escape");
    await page.settle();
    expect(layer.children).toEqual([modal]);
    // A click outside asks as well; confirming closes it
    page.fire("mousedown", { target: modal });
    page.fire("click", { target: Object.assign(modal, { className: "scrim" }) });
    await page.settle();
    expect(layer.children).toHaveLength(2);
    page.confirm();
    await page.settle();
    expect(layer.children).toHaveLength(0);

    // An untouched modal closes at once
    page.click("newCron");
    page.key("Escape");
    await page.settle();
    expect(layer.children).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it("keeps redrawing while the message box has the focus, but not while another input does", async () => {
    let turns = [{ role: "assistant", text: "one", ts: 1600 }];
    let sessions = [session("A", 2000)];
    const page = boot("#/sessions/bot1/A", world({ "/api/sessions": () => ok({ sessions }), "/api/sessions/turns": () => ok({ turns }) }));
    await page.settle();
    const body = page.document.querySelector("#body")!;
    const focusOn = (el: El) => {
      page.document.activeElement = el;
      body.contains = (x: unknown) => x === el;
    };

    focusOn(Object.assign(new El(), { id: "composer", matches: (s: string) => s.split(",").some((p) => p === "#composer" || p === "input") }));
    turns = [...turns, { role: "assistant", text: "two", ts: 1700 }];
    sessions = [session("A", 2500, { turnCount: 3 })];
    page.fire("visibilitychange", {});
    await page.settle();
    expect(page.html("body")).toContain("two");

    focusOn(Object.assign(new El(), { id: "grp-add", matches: (s: string) => s.split(",").some((p) => p === "input") }));
    turns = [...turns, { role: "assistant", text: "three", ts: 1800 }];
    sessions = [session("A", 2600, { turnCount: 4 })];
    page.fire("visibilitychange", {});
    await page.settle();
    expect(page.html("body")).not.toContain("three");
  });
});

describe("a reply whose quote holds brackets and line breaks", () => {
  it("is split where the recorded prefix ends, and at the first closing line without that", async () => {
    const { splitReply } = await import("../api/dashboard/lib.js");
    const quote = "see [above]\nmore";
    const text = `[In reply to atri: ${quote}]\nfix the first one`;
    const prefix = text.length - "fix the first one".length;
    expect(splitReply(text, prefix)).toEqual({ who: "atri", quote, body: "fix the first one" });
    expect(splitReply(text)).toEqual({ who: "atri", quote: "see [above", body: "more]\nfix the first one" });
    // A length that does not point at the end of a prefix is not trusted
    expect(splitReply(text, 5)).toEqual(splitReply(text));
    expect(splitReply("plain", 3)).toBeNull();
  });
});
