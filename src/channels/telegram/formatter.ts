const TELEGRAM_MAX_LENGTH = 4096;

export function splitMessage(text: string, maxLength = TELEGRAM_MAX_LENGTH): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    const splitIdx = findSplit(remaining, maxLength);
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }

  return chunks;
}

/** Where to cut `text` to at most `maxLength`: at a line break or space in its second half, if there is one. */
function findSplit(text: string, maxLength: number): number {
  for (const sep of ["\n", " "]) {
    const idx = text.lastIndexOf(sep, maxLength);
    if (idx >= maxLength * 0.5) return idx;
  }
  // Not between the two halves of an emoji
  return /[\uD800-\uDBFF]/.test(text[maxLength - 1]) ? maxLength - 1 : maxLength;
}

// The tags Telegram knows. Anything else in angle brackets is text, such as <branch> or List<string>.
const TAG_RE = /<(\/?)(b|strong|i|em|u|ins|s|strike|del|code|pre|a|span|blockquote|tg-spoiler)(\s[^<>]*)?>/gi;

/** Splits Telegram HTML, closing the tags a cut leaves open and opening them again in the next chunk. */
export function splitHtml(html: string, maxLength = TELEGRAM_MAX_LENGTH): string[] {
  const chunks: string[] = [];
  let remaining = html;
  while (remaining.length > maxLength) {
    // Leaves room for the closing tags
    let idx = findSplit(remaining, maxLength - 100);
    // Not inside a tag or an entity
    const tag = remaining.lastIndexOf("<", idx - 1);
    if (tag > 0 && remaining.indexOf(">", tag) >= idx) idx = tag;
    const entity = remaining.lastIndexOf("&", idx - 1);
    if (entity > 0 && /^&#?\w{1,8};/.test(remaining.slice(entity, entity + 11)) && remaining.indexOf(";", entity) >= idx) idx = entity;

    const chunk = remaining.slice(0, idx);
    const open: Array<{ name: string; tag: string }> = [];
    for (const m of chunk.matchAll(TAG_RE)) {
      if (m[1]) open.pop();
      else open.push({ name: m[2], tag: m[0] });
    }
    const closing = open.map((t) => `</${t.name}>`).reverse().join("");
    const rest = open.some((t) => t.name.toLowerCase() === "pre")
      ? remaining.slice(idx).replace(/^\n/, "")
      : remaining.slice(idx).trimStart();
    const next = open.map((t) => t.tag).join("") + rest;
    chunks.push(chunk + closing);
    remaining = next.length < remaining.length ? next : rest;
  }
  if (remaining || chunks.length === 0) chunks.push(remaining);
  return chunks;
}

/** Plain text of Telegram HTML. */
export function stripHtml(text: string): string {
  return text
    .replace(TAG_RE, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function escapeHtmlEntities(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Escapes text taken from HTML, where entities may already stand for the special characters. */
function escapeHtmlText(text: string): string {
  return text
    .replace(/&(?!(?:amp|lt|gt|quot|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Code in Markdown or Telegram HTML, whichever comes first: ```fence```, <pre>, <code>, `inline`
const CODE_RE = new RegExp(
  [
    /```(?:([\w+#.-]*)[ \t]*\n)?([\s\S]*?)```/,
    /<pre(?:\s[^<>]*)?>\s*(?:<code(?:\s+class="language-([\w+#.-]+)")?>)?([\s\S]*?)(?:<\/code>\s*)?<\/pre>/,
    /<code(?:\s[^<>]*)?>([\s\S]*?)<\/code>/,
    /`([^`\n]+)`/,
  ].map((re) => re.source).join("|"),
  "gi",
);
// Other tags an agent may write; code and pre only count in pairs (CODE_RE)
const INLINE_TAG_RE =
  /<(\/?)(b|strong|i|em|u|ins|s|strike|del|blockquote|tg-spoiler)>|<a\s+href="[^"<>]*">|<\/a>|<blockquote expandable>|<span class="tg-spoiler">|<\/span>/gi;

/**
 * Convert standard Markdown to Telegram-compatible HTML.
 * Telegram HTML already in the text is kept as it is, code included; other angle brackets are text.
 */
export function markdownToTelegramHtml(text: string): string {
  if (!text) return "";

  // Finished pieces of HTML, out of reach of the rules below
  const stash: string[] = [];
  const keep = (html: string) => `\x00${stash.push(html) - 1}\x00`;
  let hasHtml = false;

  // 1. Code
  let s = text.replace(CODE_RE, (_, lang, fenced, preLang, pre, code, inline) => {
    if (inline !== undefined) return keep(`<code>${escapeHtmlEntities(inline)}</code>`);
    if (code !== undefined) {
      hasHtml = true;
      return keep(`<code>${escapeHtmlText(code)}</code>`);
    }
    if (pre !== undefined) hasHtml = true;
    const body = pre !== undefined ? escapeHtmlText(pre) : escapeHtmlEntities(fenced.trimEnd());
    const language = lang || preLang;
    return keep(language ? `<pre><code class="language-${language}">${body}</code></pre>` : `<pre>${body}</pre>`);
  });

  // 2. Tags written by the agent. One that does not pair up, as in "List<s>", is text.
  const balance = new Map<string, number>();
  const tagName = (tag: string) => /^<\/?([\w-]+)/.exec(tag)![1].toLowerCase();
  for (const [tag] of s.matchAll(INLINE_TAG_RE)) {
    balance.set(tagName(tag), (balance.get(tagName(tag)) ?? 0) + (tag.startsWith("</") ? -1 : 1));
  }
  s = s.replace(INLINE_TAG_RE, (tag) => {
    if (balance.get(tagName(tag)) !== 0) return tag;
    hasHtml = true;
    return keep(tag.replace(/&(?!\w+;|#)/g, "&amp;"));
  });

  // 3. Blockquotes (before entity escaping so > is not converted to &gt;)
  s = s.replace(/(?:^[ \t]*>[ \t]?(.*)(?:\r?\n|$))+/gm, (match) => {
    const lines = match.trim().split(/\r?\n/).map((l) => l.replace(/^[ \t]*>[ \t]?/, ""));
    return `${keep("<blockquote>")}${lines.join("\n")}${keep("</blockquote>")}\n`;
  });

  // 4. Entity escaping; text that is HTML otherwise may have its entities written out
  s = hasHtml ? escapeHtmlText(s) : escapeHtmlEntities(s);

  // 5. Links: [text](url) -> <a href="url">text</a>
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    `${keep(`<a href="${url.replace(/"/g, "&quot;")}">`)}${label}${keep("</a>")}`);

  // 6. Headings: # Heading -> <b>Heading</b>
  s = s.replace(/^#{1,6}[ \t]+(.+)$/gm, "<b>$1</b>");

  // 7. Horizontal rules: --- or *** or ___ -> ———————
  s = s.replace(/^(?:---|—{3,}|\*\*\*|___)[ \t]*$/gm, "———————");

  // 8. Bold: **text**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");

  // 9. Italic: *text* or _text_ (when bounded)
  s = s.replace(/(?<!\*)\*([^*\s\n][^*\n]*?[^*\s\n])\*(?!\*)/g, "<i>$1</i>");
  s = s.replace(/(?<![\w_])_([^_\s\n][^_\n]*?[^_\s\n])_(?![\w_])/g, "<i>$1</i>");

  // 10. Strikethrough: ~~text~~
  s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");

  // 11. Bullet lists: lines starting with * or - or + -> •
  s = s.replace(/^([ \t]*)[*+-][ \t]+(.+)$/gm, "$1• $2");

  // 12. Put the finished pieces back
  return s.replace(/\x00(\d+)\x00/g, (_, idx) => stash[Number(idx)]);
}
