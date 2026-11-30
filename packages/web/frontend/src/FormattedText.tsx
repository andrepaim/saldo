import type { ReactNode } from "react";

// The model's answer rendered as React text with a little formatting parsed here: paragraphs, line breaks, bullet
// and numbered lists, headings shown as bold lines, bold, inline and fenced code, and simple pipe tables. Nothing is
// ever turned into HTML, so markup in an answer shows as the characters it is.
type Block =
  | { kind: "p"; lines: string[] }
  | { kind: "heading"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[]; start: number }
  | { kind: "code"; text: string }
  | { kind: "table"; head: string[]; rows: string[][] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,4})[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*```/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());

function blocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  const last = () => out[out.length - 1];
  let open = false; // whether the last block still takes lines
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      const body: string[] = [];
      while (++i < lines.length && !FENCE.test(lines[i])) body.push(lines[i]);
      out.push({ kind: "code", text: body.join("\n") }); open = false; continue;
    }
    if (!line.trim()) { open = false; continue; }
    if (line.includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim()) rows.push(cells(lines[++i]));
      out.push({ kind: "table", head, rows }); open = false; continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { out.push({ kind: "heading", text: heading[1] }); open = false; continue; }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const block = last();
      if (open && block?.kind === "ul") block.items.push(bullet[1]); else out.push({ kind: "ul", items: [bullet[1]] });
      open = true; continue;
    }
    const numbered = NUMBERED.exec(line);
    if (numbered) {
      const block = last();
      if (open && block?.kind === "ol") block.items.push(numbered[2]); else out.push({ kind: "ol", items: [numbered[2]], start: Number(numbered[1]) });
      open = true; continue;
    }
    const block = last();
    // An indented line under a list item continues that item.
    if (open && (block?.kind === "ul" || block?.kind === "ol") && /^\s+/.test(line)) { block.items[block.items.length - 1] += ` ${line.trim()}`; continue; }
    if (open && block?.kind === "p") block.lines.push(line); else out.push({ kind: "p", lines: [line] });
    open = true;
  }
  return out;
}

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__)/g;
function inline(text: string): ReactNode[] {
  return text.split(INLINE).filter(Boolean).map((part, index) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.length > 4 && (part.startsWith("**") && part.endsWith("**") || part.startsWith("__") && part.endsWith("__"))) return <strong key={index}>{part.slice(2, -2)}</strong>;
    return part;
  });
}
const numeric = (cell: string) => /\d/.test(cell) && /^[-+−]?\s*(R\$|US\$|\$|€)?\s*[-+−]?[\d.,\s]+%?$/.test(cell);

export function FormattedText({ text }: { text: string }) {
  return <>{blocks(text).map((block, index) => {
    switch (block.kind) {
      case "p": return <p key={index}>{block.lines.map((line, n) => <span key={n}>{n > 0 && <br />}{inline(line)}</span>)}</p>;
      case "heading": return <p key={index} className="chat-heading"><strong>{inline(block.text)}</strong></p>;
      case "ul": return <ul key={index}>{block.items.map((item, n) => <li key={n}>{inline(item)}</li>)}</ul>;
      case "ol": return <ol key={index} start={block.start}>{block.items.map((item, n) => <li key={n}>{inline(item)}</li>)}</ol>;
      case "code": return <pre key={index}><code>{block.text}</code></pre>;
      case "table": {
        // A column of figures is right-aligned, heading included, so the digits line up.
        const figures = block.head.map((_, n) => block.rows.length > 0 && block.rows.every((row) => !row[n] || numeric(row[n])));
        return <div key={index} className="chat-table"><table>
          <thead><tr>{block.head.map((cell, n) => <th key={n} scope="col" className={figures[n] ? "amount" : undefined}>{inline(cell)}</th>)}</tr></thead>
          <tbody>{block.rows.map((row, r) => <tr key={r}>{block.head.map((_, n) => <td key={n} className={figures[n] ? "amount" : undefined}>{inline(row[n] ?? "")}</td>)}</tr>)}</tbody>
        </table></div>;
      }
    }
    return null;
  })}</>;
}
