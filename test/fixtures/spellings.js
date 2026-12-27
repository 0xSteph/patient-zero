const NAMES = ['.claude', '.codex', '.agents', '.patient-zero', 'skills'];

/**
 * A command with something in it written as a brace list, a pattern or two variables side by side. Whether each still
 * does what it did does not matter: the quick filter has to hand over every one that the full check would stop.
 */
export function hiddenIn(command) {
  const [, start, line] = /^(PS: )?([\s\S]*)$/.exec(command);
  const out = [];
  for (const name of NAMES.filter((n) => line.includes(n))) {
    for (const other of [`*${name.slice(2, -1)}*`, `*${name.slice(-2)}`, `?${name.slice(1)}`, `[${name[0]}]${name.slice(1)}`, '*']) out.push((start ?? 'shopt -s dotglob; ') + line.replaceAll(name, () => other));
    out.push(start ? `${start}$a = '${name.slice(0, 3)}'; $b = '${name.slice(3)}'; ${line.replaceAll(name, () => '$a$b')}` : `A=${name.slice(0, 3)}; B=${name.slice(3)}; ${line.replaceAll(name, () => '$A$B')}`);
    if (!start) out.push(line.replaceAll(name, () => `${name[0]}{${name[1]}..${name[1]}}${name.slice(2)}`));
  }
  if (start) return out;
  const words = line.split(' ');
  const [program, ...rest] = words;
  if (/^[\w-]{3,}$/.test(program)) out.push(`A=${program.slice(0, 2)}; B=${program.slice(2)}; ${['$A$B', ...rest].join(' ')}`);
  // Words with quotes, brackets and the like would end up in another place.
  const plain = (word) => /^[\w@$~.:=*/-]+$/.test(word);
  const swapped = (at, other) => words.map((word, i) => (i === at ? other : word)).join(' ');
  for (const [i, word] of words.entries()) if (plain(word)) out.push(swapped(i, `{${word},}`), swapped(i, `{,${word}}`));
  if (words.length > 1 && words.every(plain)) out.push(`{${words.join(',')}}`, `{${words.join(',')},}`, `${program} {${rest.join(',')}}`);
  return out;
}
