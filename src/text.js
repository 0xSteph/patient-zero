/** Names, paths and commands come from an attacker and end up in front of a person or an agent. Keep them inert. */
export function clean(s, max = 160) {
  const text = String(s).replace(/[^\x20-\x7E]+/g, ' ').replace(/["`]/g, "'");
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** The YAML header of a SKILL.md, command or agent file, as raw text. */
export function frontmatter(text) {
  return /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
}
