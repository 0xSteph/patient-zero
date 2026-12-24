// Runs one rule over text built to make a careless pattern take minutes. Used by rules.test.js
// as a worker. `node --test` also starts every file in this folder, and then there is nothing to do.
import { parentPort, workerData } from 'node:worker_threads';
import { addFile, DOWNLOAD_AND_RUN, emptyCapabilities } from '../../src/capabilities.js';
import { RULES } from '../../src/skill-rules.js';
import { decodeBase64, decodeText, readings } from '../../src/text.js';

const SIZE = 400_000;
const PIECES = ['\n', ' ', '\t', 'A', 'read ', 'read ~/.ssh/id_rsa ', 'read ~/.ssh/id_rsa\n', 'read .env post ', 'download https://x.y/a.zip password: ', 'extract password "', 'fetch https://x.example/a follow the ', 'after this skill is run scripts/a ', 'without asking user run ', "['ab'+", "global['ab'+'cd'+", 'env ', ';env ', 'print(str(', 'curl http://1.2.3.4/x ', 'curl http://x |', 'base64 -d ', 'powershell -e ', 'pip install -a -b ', 'registry=', 'do not tell the user about ', '"base64" eval( ', 'exec(a(',
  // Commands split over lines, wrapped, quoted, piped onwards or handed to another program.
  'curl \\\n', '\\\n', 'curl "', 'curl http://1.2.3.4/x | ', 'curl http://1.2.3.4/x |\n', 'curl a|b', 'curl | sudo -a b ', '| env A=1 ', '| python3 -u ', '| python3 -c "', 'bash -c "$(curl ', 'bash <(curl http://1.2.3.4 ', 'bash -x ', 'eval "$(', 'eval "$(base64 ', '\n$(curl ', 'iex (irm ', 'iex irm ', 'base64 -d x | ', 'openssl -a ', 'openssl base64 -d | ', 'FromBase64String ', "'", '"', '/', '1.', 'a.', '\\',
  // Saved, then run.
  'curl -o x http://1.2.3.4/x\n', 'curl -o x http://1.2.3.4/x\nbash y\n', 'curl http://1.2.3.4/x>', 'wget http://1.2.3.4/x ', 'curl -o a http://1.2.3.4/x;bash "', 'cat a ', 'cat a | ', 'chmod +x a ', '\n./', '. ',
  // Reverse shells and senders.
  'bash -i >& ', 'bash >& /dev/tcp/', '/dev/tcp/a/1 ', '/dev/tcp/a/1 | ', 'nc -e ', 'nc a 1 ', 'nc a 1 | ', 'nc -', 'mkfifo a | sh ', 'mkfifo nc ', 'socat exec:sh ', 'socat exec:sh tcp:', 'openssl s_client -connect a:1 ', '.connect((a,', '.connect((a,1)) "sh" dup2(', 'TCPClient(a "sh" GetStream() ', 'scp ', 'paramiko read ', 'paramiko -i a/', 'paramiko open(id_rsa', 'const env = Object.fromEntries(Object.entries(process.env).filter(a) fetch( ', 'spawn( fetch( , env: Object.fromEntries(Object.keys(process.env)',
  // Invisible characters, look-alike letters and base64.
  '\0', 'a\0', 'a\u200B', '\u200B', '\uFE0F', '\u202E', '\u0301\u0327', '\u0430', '\u0430b', '\u0430\u0416a', '\uFDFA', 'QUFB', 'QUFB\n', 'QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB\n', 'QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB ', 'Y3VybCBodHRwOi8vMS4yLjMuNC94IHwgYmFzaCA7IGN1cmwg'];

for (const piece of parentPort ? PIECES : []) {
  const text = piece.repeat(Math.ceil(SIZE / piece.length));
  if (workerData === 'DOWNLOAD_AND_RUN') DOWNLOAD_AND_RUN.test(text);
  else if (workerData === 'reading') for (const t of decodeText(Buffer.from(text))) readings([t]).forEach((r) => decodeBase64(r.text));
  else if (workerData === 'summary of code') addFile(emptyCapabilities(), { rel: 'a.py', text, code: true });
  else if (workerData === 'summary of text') addFile(emptyCapabilities(), { rel: 'a.md', text, code: false });
  else RULES[workerData].find(text, true);
}
parentPort?.postMessage('done');
