// Pure helpers shared by the dashboard page and the tests. Each function is embedded into the page with
// Function.prototype.toString(), so they must stay self-contained: no imports, and they may only call each other.

export function escapeHtml(str: unknown): string {
  if (str === undefined || str === null || str === "") return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function mdInline(text: string): string {
  const link = (href: string, label: string) => '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
  // One pass over the raw text. What a rule writes is never scanned by another rule, so a URL cannot be
  // matched a second time inside the tag an earlier rule wrote for it.
  const render = (src: string, links: boolean): string => {
    const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(?<![^\s(])(https?:\/\/[^\s<)]+)/g;
    let out = "";
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const isLink = m[4] !== undefined || m[5] !== undefined;
      if (isLink && !links) continue;
      out += escapeHtml(src.slice(last, m.index));
      if (m[1] !== undefined) out += "<code>" + escapeHtml(m[1]) + "</code>";
      else if (m[2] !== undefined) out += "<strong>" + render(m[2], links) + "</strong>";
      else if (m[4] !== undefined) out += link(m[4], render(m[3], false));
      else out += link(m[5], escapeHtml(m[5]));
      last = m.index + m[0].length;
    }
    return out + escapeHtml(src.slice(last));
  };
  return render(String(text === undefined || text === null ? "" : text), true);
}

// Minimal Markdown renderer. Input is escaped first, so only the tags below are produced.
export function renderMarkdown(src: string): string {
  const lines = String(src || "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let listItems: string[] | null = null;
  const flushPara = () => {
    if (para.length) out.push("<p>" + para.map(mdInline).join("<br>") + "</p>");
    para = [];
  };
  const flushList = () => {
    if (listItems) out.push('<div class="md-list">' + listItems.join("") + "</div>");
    listItems = null;
  };
  const flushAll = () => {
    flushPara();
    flushList();
  };
  const tableCells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    let m: RegExpMatchArray | null;

    if (trimmed.startsWith("```")) {
      flushAll();
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith("```"); i++) code.push(lines[i]);
      out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
      continue;
    }
    if (!trimmed) {
      flushAll();
      continue;
    }
    if ((m = trimmed.match(/^(#{1,6})\s+(.*)$/))) {
      flushAll();
      out.push("<h" + m[1].length + ">" + mdInline(m[2]) + "</h" + m[1].length + ">");
      continue;
    }
    if (/^([-*_━─=])(\s*\1){2,}$/.test(trimmed)) {
      flushAll();
      out.push("<hr>");
      continue;
    }
    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      flushAll();
      const head = tableCells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) rows.push(tableCells(lines[i]));
      i--;
      out.push(
        "<table><thead><tr>" + head.map((c) => "<th>" + mdInline(c) + "</th>").join("") + "</tr></thead><tbody>" +
          rows.map((r) => "<tr>" + r.map((c) => "<td>" + mdInline(c) + "</td>").join("") + "</tr>").join("") +
          "</tbody></table>",
      );
      continue;
    }
    if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/))) {
      flushPara();
      if (!listItems) listItems = [];
      const level = Math.floor(m[1].replace(/\t/g, "  ").length / 2);
      const marker = /\d/.test(m[2]) ? escapeHtml(m[2]) : "&bull;";
      listItems.push(
        '<div class="md-li" style="margin-left: ' + level * 1.25 + 'rem;"><span class="md-marker">' + marker + "</span><span>" + mdInline(m[3]) + "</span></div>",
      );
      continue;
    }
    if (trimmed.startsWith(">")) {
      flushAll();
      out.push("<blockquote>" + mdInline(trimmed.replace(/^>\s?/, "")) + "</blockquote>");
      continue;
    }
    if ((m = trimmed.match(/^-#\s+(.*)$/))) {
      // Discord subtext
      flushAll();
      out.push('<p class="md-small">' + mdInline(m[1]) + "</p>");
      continue;
    }
    if (listItems && /^\s+/.test(line)) {
      // Indented continuation of the previous list item
      const last = listItems.length - 1;
      const more = "<br>" + mdInline(trimmed) + "</span></div>";
      listItems[last] = listItems[last].replace(/<\/span><\/div>$/, () => more);
      continue;
    }
    flushList();
    para.push(trimmed);
  }
  flushAll();
  return out.join("");
}

/** Telegram replies are written in Telegram's HTML subset; keep those tags and escape everything else. */
export function renderTgHtml(src: string): string {
  const h = escapeHtml(src)
    .replace(/&lt;pre&gt;&lt;code class=&quot;[\w+#-]*&quot;&gt;/gi, "<pre><code>")
    .replace(/&lt;(\/?)(b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote)&gt;/gi, (_m, slash, tag) => "<" + slash + String(tag).toLowerCase() + ">")
    .replace(/&lt;blockquote expandable&gt;/gi, "<blockquote>")
    .replace(/&lt;(tg-spoiler|span class=&quot;tg-spoiler&quot;)&gt;/gi, '<span class="spoiler">')
    .replace(/&lt;\/(tg-spoiler|span)&gt;/gi, "</span>")
    // The address may not hold a tag written above, so every "<...>" left in the text is one whole tag
    .replace(/&lt;a href=&quot;(https?:\/\/[^<>"]*?)&quot;&gt;/gi, '<a href="$1" target="_blank" rel="noopener noreferrer">')
    .replace(/&lt;\/a&gt;/gi, "</a>")
    // Telegram text already carries entities (&lt; &amp; ...); escaping it again would show them literally
    .replace(/&amp;(amp|lt|gt|quot|#\d+);/g, "&$1;");
  // A tag left open would restyle, or turn into a link, everything after this message on the page.
  // Close what is still open, and show a closing tag that closes nothing as the text it is.
  const open: string[] = [];
  const close = (upTo: number) => {
    let s = "";
    while (open.length > upTo) s += "</" + open.pop() + ">";
    return s;
  };
  const balanced = h.replace(/<(\/?)([a-z]+)[^>]*>/g, (tag, slash, name) => {
    const at = open.lastIndexOf(name);
    if (slash) return at < 0 ? escapeHtml(tag) : close(at);
    // A link cannot hold another link
    const before = name === "a" && at >= 0 ? close(at) : "";
    open.push(name);
    return before + tag;
  });
  return '<div class="tg">' + balanced + close(0) + "</div>";
}

/**
 * Assistant replies are Markdown, except on Telegram where they use its HTML subset. Only a Telegram chat (or one
 * whose channel is not known) is checked for that subset: a Markdown reply elsewhere that mentions a tag stays Markdown.
 */
export function renderRich(src: string, channel?: string): string {
  const s = String(src || "");
  if (channel && channel !== "telegram") return renderMarkdown(s);
  return /<\/?(b|strong|i|em|u|s|code|pre|blockquote|tg-spoiler)>|<a href="https?:/i.test(s) ? renderTgHtml(s) : renderMarkdown(s);
}

/**
 * Three-way merge of two lists of plain values: what `mine` added to and removed from `base` is applied to `theirs`.
 */
export function mergeList<T>(base: T[], mine: T[], theirs: T[]): T[] {
  const key = (v: T) => typeof v + ":" + String(v);
  const had = new Set((base || []).map(key));
  const kept = new Set((mine || []).map(key));
  const out = (theirs || []).filter((v) => !had.has(key(v)) || kept.has(key(v)));
  const seen = new Set(out.map(key));
  for (const v of mine || []) {
    if (!had.has(key(v)) && !seen.has(key(v))) {
      seen.add(key(v));
      out.push(v);
    }
  }
  return out;
}

/**
 * Replays the unsaved edits of a config draft on a newer config: whatever `mine` changed relative to `base` is
 * applied to `next`, and everything else is taken from `next`. Bots are matched by name; lists of plain values
 * (allowed users, trigger words, extra arguments) are merged entry by entry, so an entry added on one side does
 * not remove one added on the other.
 */
export function rebaseConfig(base: unknown, mine: unknown, next: unknown): unknown {
  type Rec = Record<string, unknown>;
  const isObj = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
  const blank = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0);
  const same = (a: unknown, b: unknown) => JSON.stringify(blank(a) ? null : a) === JSON.stringify(blank(b) ? null : b);
  const copy = <V>(v: V): V => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const plain = (v: unknown): v is unknown[] => Array.isArray(v) && v.every((x) => x === null || typeof x !== "object");
  const nameOf = (b: unknown, i: number) => (isObj(b) && b.name ? String(b.name) : "#" + i);
  const byName = (list: unknown[]) => new Map(list.map((b, i) => [nameOf(b, i), b] as [string, unknown]));

  const merge = (b: unknown, m: unknown, n: unknown, path: string): unknown => {
    if (same(b, m)) return copy(n);
    if (same(b, n) || same(m, n)) return copy(m);
    if (isObj(m) && (isObj(n) || blank(n)) && (isObj(b) || blank(b))) {
      const bo = isObj(b) ? b : {};
      const no = isObj(n) ? n : {};
      const out: Rec = {};
      for (const k of new Set(Object.keys(no).concat(Object.keys(m), Object.keys(bo)))) {
        const v = merge(bo[k], m[k], no[k], path ? path + "." + k : k);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    if (path === "bots" && Array.isArray(m) && Array.isArray(n)) {
      const bm = byName(Array.isArray(b) ? b : []);
      const mm = byName(m);
      const nm = byName(n);
      const out: unknown[] = [];
      n.forEach((bot, i) => {
        const k = nameOf(bot, i);
        // Not in the draft: removed there if the draft started with it, otherwise added on the other side
        if (mm.has(k)) out.push(merge(bm.get(k), mm.get(k), bot, "bots." + k));
        else if (!bm.has(k)) out.push(copy(bot));
      });
      m.forEach((bot, i) => {
        const k = nameOf(bot, i);
        if (!nm.has(k) && !bm.has(k)) out.push(copy(bot));
      });
      return out;
    }
    if (plain(m) && plain(n) && (plain(b) || blank(b))) return mergeList(plain(b) ? b : [], copy(m), copy(n));
    return copy(m);
  };
  return merge(base, mine, next, "");
}

/**
 * Splits the "[In reply to Name: quoted text]" prefix the channels add to replies. A quote can hold "]" and line
 * breaks itself; turns recorded since say how long the prefix is, older ones are cut at the first "]" that ends a line.
 */
export function splitReply(text: string, prefixLength?: number): { who: string; quote: string; body: string } | null {
  const s = String(text || "");
  const prefix = "[In reply to ";
  if (!s.startsWith(prefix)) return null;
  const known = Number(prefixLength);
  let end = known > prefix.length + 1 && known <= s.length && s.slice(known - 2, known) === "]\n" ? known - 2 : s.indexOf("]\n");
  if (end < 0) end = s.endsWith("]") ? s.length - 1 : -1;
  if (end < 0) return null;
  const inner = s.slice(prefix.length, end);
  const colon = inner.indexOf(": ");
  return {
    who: colon > 0 ? inner.slice(0, colon) : "",
    quote: colon > 0 ? inner.slice(colon + 2) : inner,
    body: s.slice(end + 1).replace(/^\n/, ""),
  };
}

/** Plain-language form of the common cron shapes; returns null when the expression is better shown as-is. */
export function describeCron(expr: string, lang: string): string | null {
  const zh = lang === "zh";
  const parts = String(expr || "").trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [mi, hr, dom, mon, dow] = parts;
  const num = (v: string) => /^\d+$/.test(v);
  const pad = (n: string) => String(Number(n)).padStart(2, "0");
  const time = () => pad(hr) + ":" + pad(mi);
  const dayNames = zh ? ["周日", "周一", "周二", "周三", "周四", "周五", "周六", "周日"] : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  let m: RegExpMatchArray | null;
  if ((m = mi.match(/^\*\/(\d+)$/)) && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return zh ? "每 " + m[1] + " 分钟" : "Every " + m[1] + " min";
  }
  if (mi === "*" && hr === "*" && dom === "*" && mon === "*" && dow === "*") return zh ? "每分钟" : "Every minute";
  if (num(mi) && hr === "*" && dom === "*" && mon === "*" && dow === "*") {
    return zh ? "每小时第 " + Number(mi) + " 分" : "Hourly at :" + pad(mi);
  }
  if (num(mi) && (m = hr.match(/^\*\/(\d+)$/)) && dom === "*" && mon === "*" && dow === "*") {
    return zh ? "每 " + m[1] + " 小时" + (Number(mi) ? "（第 " + Number(mi) + " 分）" : "") : "Every " + m[1] + " h" + (Number(mi) ? " at :" + pad(mi) : "");
  }
  if (!num(mi) || !num(hr) || mon !== "*") return null;
  if (dom === "*" && dow === "*") return (zh ? "每天 " : "Daily ") + time();
  if (dom === "*") {
    if (dow === "1-5" || dow === "MON-FRI") return (zh ? "工作日 " : "Weekdays ") + time();
    if (dow === "0,6" || dow === "6,0" || dow === "6,7" || dow === "SAT,SUN") return (zh ? "周末 " : "Weekends ") + time();
    if (/^[0-7](,[0-7])*$/.test(dow)) {
      const days = dow.split(",").map((d) => dayNames[Number(d)]);
      return (zh ? "每" + days.join("、") + " " : days.join(", ") + " ") + time();
    }
    if ((m = dow.match(/^([0-7])-([0-7])$/))) {
      return (zh ? dayNames[Number(m[1])] + "至" + dayNames[Number(m[2])] + " " : dayNames[Number(m[1])] + "–" + dayNames[Number(m[2])] + " ") + time();
    }
    return null;
  }
  if (num(dom) && dow === "*") return zh ? "每月 " + Number(dom) + " 日 " + time() : "Monthly on day " + Number(dom) + " " + time();
  return null;
}
