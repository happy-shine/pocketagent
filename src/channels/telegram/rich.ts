import { markdownToTelegramHtml, stripHtml } from "./formatter.js";

/**
 * Telegram's rich messages (Bot API 10.1) show tables and foldable sections and hold 32,768 characters instead of
 * 4,096. Replies are only sent as one when they need it: anything else stays a normal message, which every client
 * shows and which can be quoted and searched.
 */
const MAX_RICH_CHARS = 32_000;
const MAX_RICH_BLOCKS = 450;
const MAX_COLUMNS = 20;
const PLAIN_LIMIT = 4096;

const TABLE_RULE_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const FENCE_RE = /^(\s*)```([\w+#.-]*)\s*$/;
const DETAILS_RE = /<details(\s+open)?\s*>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*?)<\/details>/i;
// A known tag that came out as text because it did not pair up within its paragraph
const STRAY_TAG_RE = /&lt;\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|tg-spoiler|details|summary|a href)\b[^&]*&gt;/i;

const isRow = (line: string | undefined) => line !== undefined && line.trim().startsWith("|") && line.trim().length > 1;
const isTableStart = (lines: string[], i: number) => isRow(lines[i]) && i + 1 < lines.length && lines[i + 1].includes("|") && TABLE_RULE_RE.test(lines[i + 1]);

function cells(row: string): string[] {
  const out: string[] = [];
  let cell = "";
  let code = false;
  const body = row.trim().replace(/^\|/, "");
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && body[i + 1] === "|") { cell += "|"; i++; }
    else if (body[i] === "|" && !code) { out.push(cell.trim()); cell = ""; }
    else { if (body[i] === "`") code = !code; cell += body[i]; }
  }
  if (cell.trim()) out.push(cell.trim());
  return out;
}

/** Takes code blocks out for a while, so that "<details>" in one stays text. */
function putCodeAside(text: string): { text: string; restore: (s: string) => string } {
  const code: string[] = [];
  return {
    text: text.replace(/```[\s\S]*?(?:```|$)|<pre[\s>][\s\S]*?<\/pre>/gi, (c) => `\x01${code.push(c) - 1}\x01`),
    restore: (s) => s.replace(/\x01(\d+)\x01/g, (_, i) => code[Number(i)]),
  };
}

/** Whether a reply has something a normal Telegram message cannot show. */
export function needsRich(markdown: string): boolean {
  const { text } = putCodeAside(markdown);
  const lines = text.split("\n");
  return markdown.length > PLAIN_LIMIT || DETAILS_RE.test(text) || lines.some((_, i) => isTableStart(lines, i));
}

function inline(text: string): string {
  return markdownToTelegramHtml(text.replace(/<br\s*\/?>/gi, "\n")).replace(/\n+$/, "").replace(/\n/g, "<br>");
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function table(lines: string[], start: number): { html: string; end: number } | null {
  const head = cells(lines[start]);
  const align = cells(lines[start + 1]).map((c) => (/^:.*:$/.test(c) ? "center" : c.endsWith(":") ? "right" : undefined));
  let end = start + 2;
  const rows: string[][] = [];
  for (; isRow(lines[end]); end++) rows.push(cells(lines[end]));
  const width = Math.max(head.length, ...rows.map((r) => r.length));
  if (width > MAX_COLUMNS) return null;
  const row = (list: string[], tag: string) => {
    const tds = Array.from({ length: width }, (_, i) =>
      `<${tag}${align[i] ? ` align="${align[i]}"` : ""}>${inline(list[i] ?? "")}</${tag}>`);
    return `<tr>${tds.join("")}</tr>`;
  };
  return { html: `<table bordered striped>${row(head, "th")}${rows.map((r) => row(r, "td")).join("")}</table>`, end };
}

const ITEM_RE = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/;

/** A fenced code block from its opening line on, without the indentation it has as part of a list item. */
function codeBlock(lines: string[], start: number): { html: string; end: number } {
  const [, indent, language] = FENCE_RE.exec(lines[start])!;
  let end = start + 1;
  while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) end++;
  const body = escape(lines.slice(start + 1, end).map((l) => l.replace(new RegExp(`^\\s{0,${indent.length}}`), "")).join("\n"));
  return { html: language ? `<pre><code class="language-${language}">${body}</code></pre>` : `<pre>${body}</pre>`, end: end + 1 };
}

function list(lines: string[], start: number): { html: string; end: number } {
  const first = ITEM_RE.exec(lines[start])!;
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items: string[] = [];
  let i = start;
  while (i < lines.length) {
    const m = ITEM_RE.exec(lines[i]);
    if (m && m[1].length > indent && items.length > 0) {
      const nested = list(lines, i);
      items[items.length - 1] += nested.html;
      i = nested.end;
    } else if (m && m[1].length >= indent && /\d/.test(m[2]) === ordered) {
      const task = /^\[([ xX])\]\s+(.*)$/.exec(m[3]);
      items.push(task ? `<input type="checkbox"${task[1] === " " ? "" : " checked"}>${inline(task[2])}` : inline(m[3]));
      i++;
    } else if (!m && /^\s{2,}/.test(lines[i]) && FENCE_RE.test(lines[i]) && items.length > 0) {
      // Code that belongs to the item; read as its text, the fence would show and Markdown apply inside
      const code = codeBlock(lines, i);
      items[items.length - 1] += code.html;
      i = code.end;
    } else if (!m && lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length > 0) {
      items[items.length - 1] += `<br>${inline(lines[i].trim())}`;
      i++;
    } else break;
  }
  const tag = ordered ? "ol" : "ul";
  const from = ordered ? Number.parseInt(first[2], 10) : 1;
  return { html: `<${tag}${from !== 1 ? ` start="${from}"` : ""}>${items.map((t) => `<li>${t}</li>`).join("")}</${tag}>`, end: i };
}

function blocks(text: string): string | null {
  const lines = text.split("\n");
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join("\n"))}</p>`);
    para = [];
  };
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      flush();
      const code = codeBlock(lines, i);
      out.push(code.html);
      i = code.end;
      continue;
    }
    // A fence that shares its line with other text
    if (line.includes("```")) return null;
    // Multi-line HTML blocks the agent wrote itself
    const open = /^\s*<(pre|blockquote)(\s[^<>]*)?>/i.exec(line);
    if (open) {
      const close = `</${open[1].toLowerCase()}>`;
      let end = i;
      while (end < lines.length && !lines[end].toLowerCase().includes(close)) end++;
      if (end === lines.length) return null;
      flush();
      const block = markdownToTelegramHtml(lines.slice(i, end + 1).join("\n"));
      out.push(open[1].toLowerCase() === "pre" ? block : block.replace(/\n/g, "<br>"));
      i = end + 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      flush();
      const t = table(lines, i);
      if (!t) return null;
      out.push(t.html);
      i = t.end;
      continue;
    }
    const heading = /^(#{1,6})[ \t]+(.+)$/.exec(line);
    if (heading) {
      flush();
      const size = Math.min(6, heading[1].length + 1);
      out.push(`<h${size}>${inline(heading[2].replace(/\s+#+\s*$/, ""))}</h${size}>`);
      i++;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,}|—{3,})\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*> ?/, ""));
      out.push(`<blockquote>${inline(quote.join("\n"))}</blockquote>`);
      continue;
    }
    if (ITEM_RE.test(line)) {
      flush();
      const l = list(lines, i);
      out.push(l.html);
      i = l.end;
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
    i++;
  }
  flush();
  return out.join("");
}

/**
 * A reply as rich message HTML, or null when it would not come out right (too long, too many columns, tags that
 * do not pair up) and is better sent as a normal message.
 */
export function toRichHtml(text: string): string | null {
  const { text: bareText, restore } = putCodeAside(text);
  let rest = bareText;
  let html = "";
  for (let m = DETAILS_RE.exec(rest); m; m = DETAILS_RE.exec(rest)) {
    const before = blocks(restore(rest.slice(0, m.index)));
    const body = blocks(restore(m[3]));
    if (before === null || body === null) return null;
    html += `${before}<details${m[1] ? " open" : ""}><summary>${inline(m[2]?.trim() || "…")}</summary>${body || "<p>…</p>"}</details>`;
    rest = rest.slice(m.index + m[0].length);
  }
  const tail = blocks(restore(rest));
  if (tail === null) return null;
  html += tail;
  const count = html.match(/<(?:p|h[1-6]|pre|hr|blockquote|ul|ol|li|table|details)\b/g)?.length ?? 0;
  if (!html || html.length > MAX_RICH_CHARS || count > MAX_RICH_BLOCKS) return null;
  const withoutCode = html.replace(/<(pre|code)\b[\s\S]*?<\/\1>/g, "");
  return STRAY_TAG_RE.test(withoutCode) ? null : html;
}

/** Display width: Chinese characters and emoji take two columns of a monospace font. */
const width = (s: string) => [...s].reduce((n, c) => n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]|\p{Extended_Pictographic}/u.test(c) ? 2 : 1), 0);
const bare = (s: string) => s.replace(/<br\s*\/?>/gi, " ").replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|a|span|tg-spoiler)(?:\s[^<>]*)?>/gi, "").replace(/\*\*|~~|`/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

/** The same content for a normal message: tables as aligned text, foldable sections as foldable quotes. */
export function richToPlainMarkup(text: string): string {
  const { text: bareText, restore } = putCodeAside(text);
  // A cell goes into a code block, where "&lt;" would show as written; in the cell's own code it is meant so
  const plain = (cell: string) => cell.split(/(`[^`]+`)/).map((part, i) => (i % 2 ? part.slice(1, -1) : stripHtml(bare(part)))).join("");
  const cellsOf = (line: string) => cells(line).map(plain);
  const folded = bareText.replace(new RegExp(DETAILS_RE.source, "gi"), (_, _open, summary, body: string) =>
    // A quote cannot hold another one
    `<b>${bare(summary?.trim() || "…")}</b>\n<blockquote expandable>${body.trim().replace(/^\s*> ?/gm, "").replace(/<\/?blockquote[^>]*>/gi, "").replace(/^([ \t]*)[*+-][ \t]+/gm, "$1• ")}</blockquote>`);
  const lines = folded.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isTableStart(lines, i)) { out.push(lines[i]); continue; }
    const rows = [cellsOf(lines[i])];
    for (i += 2; isRow(lines[i]); i++) rows.push(cellsOf(lines[i]));
    i--;
    const widths = Array.from({ length: Math.max(...rows.map((r) => r.length)) }, (_, c) => Math.max(...rows.map((r) => width(r[c] ?? ""))));
    const line = (r: string[]) => widths.map((w, c) => (r[c] ?? "") + " ".repeat(w - width(r[c] ?? ""))).join("  ").trimEnd();
    out.push("```", line(rows[0]), widths.map((w) => "-".repeat(w)).join("  "), ...rows.slice(1).map(line), "```");
  }
  return restore(out.join("\n"));
}

export interface TelegramReplyOptions {
  // Use a rich message where the reply needs one
  rich?: boolean;
  // One line set in italics under the reply
  footer?: string;
  mention?: { id: string; name: string };
}

/** An agent's Markdown reply as the fields of an outgoing Telegram message. */
export function formatTelegramReply(
  markdown: string,
  opts: TelegramReplyOptions = {},
): { text: string; parseMode: "HTML"; plainFallback: string; rich?: string } {
  const attr = (s: string) => escape(s).replace(/"/g, "&quot;");
  const mention = opts.mention && `<a href="tg://user?id=${attr(opts.mention.id)}">${attr(opts.mention.name)}</a>`;
  let text = markdownToTelegramHtml(richToPlainMarkup(markdown));
  if (opts.footer) text += `\n\n<i>${attr(opts.footer)}</i>`;
  if (mention) text = `${mention}\n${text}`;
  const body = opts.rich && needsRich(markdown) ? toRichHtml(markdown) : null;
  return {
    text,
    parseMode: "HTML",
    plainFallback: stripHtml(text),
    ...(body ? { rich: `${mention ? `<p>${mention}</p>` : ""}${body}${opts.footer ? `<footer>${attr(opts.footer)}</footer>` : ""}` } : {}),
  };
}

/** The text of a received rich message, which has no `text` of its own. */
export function richMessageText(message: unknown): string {
  const walk = (node: any): string => {
    if (node === undefined || node === null) return "";
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(walk).join("");
    if (node.type === "list") return (node.items ?? []).map((it: any) => `${it.label ?? "•"} ${walk(it.blocks).trim()}\n`).join("");
    if (node.type === "table") {
      return (node.cells ?? []).map((row: any[]) => `${row.map((c) => walk(c.text).trim()).join(" | ")}\n`).join("");
    }
    const own = `${walk(node.summary)}${node.summary ? "\n" : ""}${walk(node.text)}${walk(node.blocks)}${node.alternative_text ?? ""}${node.expression ?? ""}${walk(node.caption)}`;
    return /^(paragraph|heading|pre|footer|blockquote|expandable_blockquote|pullquote|details|mathematical_expression)$/.test(node.type ?? "") && own
      ? `${own.trimEnd()}\n`
      : own;
  };
  return walk((message as { blocks?: unknown } | undefined)?.blocks).trim();
}
