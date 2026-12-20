import type { Word } from "unbash";

/** Remove only the local quoting layer. The entire result still needs remote review. */
export function sshArgument(word: Word): string | undefined {
  const { text, pos, end } = word;
  if (text.length > 128_000 || end - pos !== text.length || text.includes("\0")) return;
  const parts = word.parts;
  if (!parts?.length) return;

  let cursor = pos;
  let body = "";
  for (const [i, part] of parts.entries()) {
    const raw = part.text;
    if (part.pos !== cursor || part.end !== cursor + raw.length || !text.startsWith(raw, cursor - pos)) return;
    cursor = part.end;
    if (part.type === "SingleQuoted" && /^'[^']*'$/.test(raw)) {
      body += raw.slice(1, -1);
    } else if (part.type === "DoubleQuoted" && /^"[^"$`\\!]*"$/.test(raw) &&
        part.parts.every(child => child.type === "Literal")) {
      body += raw.slice(1, -1);
    } else if (part.type === "Literal" && raw === "\\'" &&
        parts[i - 1]?.type === "SingleQuoted" && parts[i + 1]?.type === "SingleQuoted") {
      // The only unquoted fragment allowed is the escaped apostrophe in 'a'\''b'.
      body += "'";
    } else return;
  }
  return cursor === end ? body : undefined;
}
