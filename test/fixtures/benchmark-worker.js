// Stands in for benchmark/worker.js and does what the sample's text says. Used by benchmark.test.js.
// `node --test` also starts every file in this folder, and then there is nothing to do.
import { readFileSync } from 'node:fs';

if (process.send) {
  process.on('message', ({ root }) => {
    const text = readFileSync(`${root}/SKILL.md`, 'utf8');
    if (text === 'crash') process.abort();
    while (text === 'hang');
    process.send({ rules: [{ rule: text, severity: 'high' }], errors: [] });
  });
  process.send('ready');
}
