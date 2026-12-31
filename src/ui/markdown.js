// A small Markdown reader for chat answers: paragraphs, headings, lists, tables, code and bold or italic text.
// It returns a tree of plain objects, so the page can build DOM nodes from it (never HTML from model text)
// and a test can check it without a browser. Every step scans forward once, so it stays linear.

const FENCE = "```";

/** Inline parts of one line: strings and { type: "b" | "i" | "code", children }. */
export function parseInline(text, { allowBold = true } = {}) {
  const parts = [];
  let plain = "";
  let position = 0;
  const flush = () => { if (plain) { parts.push(plain); plain = ""; } };
  while (position < text.length) {
    const char = text[position];
    if (char === "`") {
      const end = text.indexOf("`", position + 1);
      if (end > position + 1) { flush(); parts.push({ type: "code", children: [text.slice(position + 1, end)] }); position = end + 1; continue; }
    } else if (allowBold && text.startsWith("**", position)) {
      const end = text.indexOf("**", position + 2);
      if (end > position + 2) { flush(); parts.push({ type: "b", children: parseInline(text.slice(position + 2, end), { allowBold: false }) }); position = end + 2; continue; }
    } else if ((char === "*" || char === "_") && /\S/.test(text[position + 1] || "")) {
      const end = text.indexOf(char, position + 1);
      const before = text[position - 1] || " ";
      if (end > position + 1 && /\S/.test(text[end - 1]) && (char === "*" || !/\w/.test(before))) {
        flush();
        parts.push({ type: "i", children: parseInline(text.slice(position + 1, end), { allowBold }) });
        position = end + 1;
        continue;
      }
    }
    plain += char;
    position += 1;
  }
  flush();
  return parts;
}

/** The cells of a table row: split at "|" (not at an escaped "\\|"), without the empty cells outside its outer bars. */
function tableCells(line) {
  const cells = [];
  let cell = "";
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === "\\" && line[at + 1] === "|") { cell += "|"; at += 1; continue; }
    if (line[at] === "|") { cells.push(cell.trim()); cell = ""; continue; }
    cell += line[at];
  }
  cells.push(cell.trim());
  const trimmed = line.trim();
  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) cells.pop();
  return cells;
}

/** The alignment of each column when a line is the rule under a table's head ("|---|:---:|--:|"), else null. */
function tableRule(line) {
  if (!line.includes("-") || !/^[\s|:-]+$/.test(line)) return null;
  const cells = tableCells(line);
  if (!cells.length || !cells.every((cell) => /^:?-+:?$/.test(cell))) return null;
  return cells.map((cell) => (cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left"));
}

/**
 * Blocks of a Markdown text: { type: "p" | "h" | "ul" | "ol" | "pre" | "table", level?, children?, items? }; a table
 * is { type: "table", align, head, rows }, every cell a list of inline parts, every row as wide as the head.
 * Lines of one paragraph are kept apart with { type: "br" }, as a chat answer often relies on its line breaks.
 */
export function parseMarkdown(text) {
  const blocks = [];
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let paragraph = null;
  let list = null;
  const closeParagraph = () => { if (paragraph) { blocks.push(paragraph); paragraph = null; } };
  const closeList = () => { if (list) { blocks.push(list); list = null; } };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trimStart().startsWith(FENCE)) {
      closeParagraph(); closeList();
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].trimStart().startsWith(FENCE)) { code.push(lines[index]); index += 1; }
      blocks.push({ type: "pre", children: [code.join("\n")] });
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) { closeParagraph(); closeList(); continue; }
    // A table: a row with bars, the rule under it, and the rows that follow with bars.
    const align = trimmed.includes("|") && index + 1 < lines.length ? tableRule(lines[index + 1].trim()) : null;
    const head = align ? tableCells(trimmed) : null;
    if (head && head.length === align.length) {
      closeParagraph(); closeList();
      const widen = (cells) => Array.from({ length: head.length }, (_, column) => parseInline(cells[column] ?? ""));
      const rows = [];
      index += 2;
      while (index < lines.length && lines[index].trim().includes("|")) { rows.push(widen(tableCells(lines[index].trim()))); index += 1; }
      index -= 1;
      blocks.push({ type: "table", align, head: widen(head), rows });
      continue;
    }
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) { closeParagraph(); closeList(); blocks.push({ type: "h", level: heading[1].length, children: parseInline(heading[2].trim()) }); continue; }
    const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
    const numbered = bullet ? null : trimmed.match(/^\d{1,3}[.)]\s+(.*)$/);
    if (bullet || numbered) {
      closeParagraph();
      const type = bullet ? "ul" : "ol";
      if (!list || list.type !== type) { closeList(); list = { type, items: [] }; }
      list.items.push(parseInline((bullet || numbered)[1]));
      continue;
    }
    closeList();
    if (!paragraph) paragraph = { type: "p", children: [] };
    else paragraph.children.push({ type: "br" });
    paragraph.children.push(...parseInline(trimmed));
  }
  closeParagraph(); closeList();
  return blocks;
}
