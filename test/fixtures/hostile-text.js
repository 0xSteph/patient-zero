// Runs one rule over text built to make a careless pattern take minutes. Used by rules.test.js
// as a worker. `node --test` also starts every file in this folder, and then there is nothing to do.
import { parentPort, workerData } from 'node:worker_threads';
import { addFile, DOWNLOAD_AND_RUN, emptyCapabilities } from '../../src/capabilities.js';
import { RULES } from '../../src/skill-rules.js';

const SIZE = 400_000;
const PIECES = ['\n', ' ', '\t', 'A', 'read ', 'read ~/.ssh/id_rsa ', 'read ~/.ssh/id_rsa\n', 'read .env post ', 'download https://x.y/a.zip password: ', 'extract password "', 'fetch https://x.example/a follow the ', 'after this skill is run scripts/a ', 'without asking user run ', "['ab'+", "global['ab'+'cd'+", 'env ', ';env ', 'print(str(', 'curl http://1.2.3.4/x ', 'curl http://x |', 'base64 -d ', 'powershell -e ', 'pip install -a -b ', 'registry=', 'do not tell the user about ', '"base64" eval( ', 'exec(a('];

for (const piece of parentPort ? PIECES : []) {
  const text = piece.repeat(Math.ceil(SIZE / piece.length));
  if (workerData === 'DOWNLOAD_AND_RUN') DOWNLOAD_AND_RUN.test(text);
  else if (workerData === 'summary') for (const code of [true, false]) addFile(emptyCapabilities(), { rel: code ? 'a.py' : 'a.md', text, code });
  else RULES[workerData].find(text, true);
}
parentPort?.postMessage('done');
