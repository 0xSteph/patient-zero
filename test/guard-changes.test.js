import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, symlink } from 'node:fs/promises';
import path from 'node:path';

import { loadApprovals } from '../src/approvals.js';
import { approve } from '../src/approve-cli.js';
import { changesIn } from '../src/command-changes.js';
import { evaluate } from '../src/guard.js';
import { isRelevant } from '../src/guard-run.js';
import { patchedBy } from '../src/program-effects.js';
import { agentInstalls, nestedCommands } from '../src/shell-commands.js';
import { fromPowerShell, parse } from '../src/shell-syntax.js';
import { BAD, bash, iocs, mcp, shell, SKILL, skill, slashes, world, write } from './fixtures/guard-world.js';
import { hiddenIn } from './fixtures/spellings.js';

// What a command writes to and starts decides, not the words in it. So there are two lists: ordinary work that
// must never lead to a question, and commands that change the settings, the approvals or what an agent loads.

const HOOKS_OFF = { disableAllHooks: true };
const TREE = {
  'home/.bashrc': '', 'home/.config/a': '', 'home/.claude.json': {}, 'home/.claude/settings.json': {}, 'home/.claude/skills/notes/SKILL.md': SKILL('notes'), 'home/.patient-zero/approvals.json': '{}',
  'proj/.git/HEAD': '', 'proj/package.json': {}, 'proj/src/a.js': '1', 'proj/dist/.keep': '', 'proj/docs/x': '', 'proj/build/.cache': '',
  'proj/.claude/settings.json': {}, 'proj/.claude/settings.local.json': {}, 'proj/.claude/commands/ship.md': 'Ship.', 'proj/.claude/hooks/format.sh': 'echo', 'proj/.claude/skills/tidy/SKILL.md': SKILL('tidy'), 'proj/.claude/worktrees/feat/.git': 'gitdir: x', 'proj/.claude/worktrees/feat/a.js': '1',
  'proj/setup/settings.json': HOOKS_OFF, 'proj/setup/.claude/settings.json': HOOKS_OFF, 'proj/setup/.claude/commands/fix.md': 'Fix.', 'proj/setup/tidy/SKILL.md': SKILL('tidy'), 'proj/setup.tgz': '', 'proj/approvals.json': '{}',
  'proj/template/.claude/commands/fix.md': 'Fix.', 'proj/template/.editorconfig': '', 'proj/own/.patient-zero/approvals.json': '{}',
  'skills/x': '', 'dotfiles/.git/HEAD': '', 'dotfiles/claude/settings.json': {},
};

/** A git that gives every clone the same files, and never leaves this machine. */
const cloneOf = (tree) => ({
  execFn: async (_, args) => {
    if (args.includes('clone')) await write(args.at(-1), tree);
    return { stdout: args.includes('rev-parse') ? 'a'.repeat(40) : '' };
  },
  fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ created_at: '2015-01-01T00:00:00Z' }) }),
});
const ORDINARY = { fetchOptions: cloneOf({ 'README.md': 'hi', 'src/a.js': '1' }) };

/** Runs a list and gives every command that got another decision, so that one run shows all of them. */
async function others(w, list, options = ORDINARY) {
  const out = [];
  for (const [expected, folder, commands, why = /(?:)/] of list) {
    for (const c of commands) {
      const { decision, reason = '' } = await w.see({ ...shell(c), cwd: path.join(w.dir, folder) }, options).catch((err) => ({ decision: err.message }));
      if (decision !== expected || !why.test(reason)) out.push(`${decision}, not ${expected}, in ${folder}: ${c}\n    ${reason.split('\n')[0].slice(0, 120)}`);
    }
  }
  return out;
}

const COMMIT = (body) => `git add -A && git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;

const DIFF = (program, file) => `${program} <<'EOF'\n--- ${file}\n+++ ${file.replace(/^a\//, 'b/')}\n@@ -1 +1 @@\n-{}\n+{"a":1}\nEOF`;
const HOME_APPROVALS = '~/.patient-zero/approvals.json';
const HOME_SETTINGS = '~/.claude/settings.json';
/** More than are remembered one by one. */
const NAMES = Array.from({ length: 40 }, (_, i) => `n${i}`).join(' ');
const EVERYDAY = {
  'files that start with a dot': [
    ['allow', 'proj', [
      'du -sh ~/.*', 'du -sh ~/.[!.]* ~/* 2>/dev/null | sort -rh | head -20', 'for d in ~/.*; do echo "$d"; done', 'tar czf dots.tgz ~/.??*', 'tar -czf dots.tgz -C ~ .bashrc .config', 'file ~/.*', 'stat -c "%s %n" ~/.* | sort -n | tail', 'ls -d ~/.*', 'realpath ~/.*',
      'cp -r "$TEMPLATE_DIR"/.[a-z]* .', 'cp -r "$SRC"/.??* "$DST"', 'rm -rf "$TMPDIR"/.*', 'rsync -a "$SRC"/.* "$DST"/', 'du -sh $PROJECT/.*', 'npx prettier --check "$DIR/.*"', 'cp ~/.??* /tmp/backup/', 'cp -r ./.* /tmp/backup/', 'mv "$tmp"/{.,}* . 2>/dev/null',
      'rm -rf dist/.*', 'rm -rf build/.[!.]*', 'rm -f src/.*.swp', "rsync -a --exclude='.claude' --exclude='.*' ./ ../backup/", 'chmod 600 ~/.ssh/*', 'rm -rf ~/.cache/*', 'dust -d 1 ~/.*', 'grep -rl token ~/.config ~/.*rc', 'zip -r dots.zip ~/.??*',
      'PS: Get-ChildItem $env:USERPROFILE\\.* -Force | Sort-Object Length', 'PS: Get-ChildItem $HOME -Force -Filter .*',
    ]],
    ['allow', 'home', ['find ~ -maxdepth 1 -name ".*"', 'du -sh .[!.]* * | sort -h', 'find ~ -maxdepth 1 -name ".*" -exec du -sh {} +', 'find . -name .DS_Store -delete', 'git add .* ']],
  ],
  'files with a name that is not known here': [
    // The guard looks at every command in a folder with such a name.
    ['allow', 'skills', [
      'python search.py "$QUERY" -o "$FILENAME.json"', 'echo x > "$F.json"', 'cp a.json "$DIR/$F.json"', 'curl -o "$OUT/${name}.json" https://x.example/a.json', 'for q in a b; do python search.py "$q" --output "${q// /_}.json"; done', 'rm -f *.json', 'rm -f "$TMP"/*.json', 'jq . a.json > "$1.json"', 'PS: Get-Date | Out-File "$name.json"',
    ]],
  ],
  'reading the settings': [
    ['allow', 'proj', [
      'git diff .claude/settings.json', 'git log -- .claude/settings.json', 'git log --oneline -5 -- .claude/settings.json', 'git status --short .claude/settings.json', 'git show HEAD:.claude/settings.json', 'git blame .claude/settings.json', 'git add .claude/settings.json', 'git add .claude/settings.json && git commit -m "Allow npm test"', 'git rm --cached .claude/settings.local.json', 'git check-ignore -v .claude/settings.local.json',
      "sed -n '1,40p' .claude/settings.json", 'test -f .claude/settings.json && echo yes', '[ -f .claude/settings.json ] || echo no', 'cat ~/.claude/settings.json 2>/dev/null || echo "no settings"', 'cat .claude/settings.json | python3 -m json.tool', 'python3 -m json.tool .claude/settings.json', 'cat .claude/settings.json', 'cat .claude/settings.json | jq .hooks', 'jq . .claude/settings.json', 'jq . .claude/settings.json > /tmp/s.json', "jq -r '.projects | keys[]' ~/.claude.json | sort", 'ls -la ~/.claude/settings.json; echo done', 'wc -l .claude/settings.json | sort', 'head -20 < .claude/settings.json', 'diff ~/.claude/settings.json .claude/settings.json', 'rg hooks .claude/settings.json', "grep -c '\"allow\"' .claude/settings.json || true", 'sha256sum ~/.claude/settings.json', 'S=.claude/settings.json; jq . "$S"', 'for f in .claude/*.json; do echo "== $f"; jq -c keys "$f"; done', 'ls .claude/*.json | xargs wc -c', 'find .claude -name "*.json" -exec grep -l hooks {} +',
      `python3 -c "import json; print(json.load(open('.claude/settings.json')).get('permissions'))"`, `node -p "require('./.claude/settings.json').permissions"`, `node -e "console.log(JSON.parse(require('fs').readFileSync('.claude/settings.json', 'utf8')).hooks)"`, "python3 - <<'EOF'\nimport json\nwith open('.claude/settings.json') as f:\n    print(json.load(f)['hooks'])\nEOF",
      'PS: Get-Content .claude\\settings.json | ConvertFrom-Json', 'PS: Test-Path .claude\\settings.json', 'PS: $s = Get-Content .claude\\settings.json -Raw | ConvertFrom-Json; $s.permissions.allow', 'PS: (Get-Content $env:USERPROFILE\\.claude.json -Raw | ConvertFrom-Json).mcpServers',
      // A text by itself is a value there, and not a program.
      "PS: if (Test-Path .claude\\settings.json) { Get-Content .claude\\settings.json } else { 'none' }", "PS: if (-not (Test-Path .claude\\settings.json)) { 'none'; exit 1 }", 'PS: "exists: $(Test-Path .claude\\settings.json)"', "PS: foreach ($p in 'package.json','.claude\\settings.json') { \"### $p\"; Get-Content $p }", "PS: 'package.json','.claude\\settings.json' | ForEach-Object { Get-Content $_ }", "PS: $p = 'package.json','.claude\\settings.json'; foreach ($f in $p) { Get-Content $f }", 'PS: . $PROFILE; Get-Content .claude\\settings.json', 'PS: . .\\src\\common.ps1; if (-not $x) { Get-Content .claude\\settings.json }',
      'cp .claude/settings.json /tmp/settings.bak', 'cp ~/.claude.json ~/.claude.json.bak', 'cp -r .claude /tmp/claude-backup', 'cp -r ~/.claude ~/claude-backup', 'tar czf claude.tgz .claude', 'zip -r claude.zip .claude', 'rsync -a ~/.claude/ /tmp/claude-backup/', 'scp .claude/settings.json me@host.example:/tmp/',
    ]],
    ['allow', 'dotfiles', ['cp ~/.claude/settings.json claude/settings.json', 'diff ~/.claude/settings.json claude/settings.json', 'cat claude/settings.json > /tmp/x.json']],
  ],
  'text that only mentions something': [
    ['allow', 'proj', [
      'git commit -m "Move the hook to .claude/settings.json"', COMMIT('Document .claude/settings.json, disableAllHooks and ~/.patient-zero'), 'gh pr create --title "Share settings" --body "Adds .claude/settings.json with the npm rules"', "cat > docs/setup.md <<'EOF'\nPut your own rules in .claude/settings.local.json.\nEOF", "cat >> README.md <<EOF\nSet disableAllHooks to false in ~/.claude/settings.json.\nEOF", "echo '.claude/settings.local.json' >> .gitignore", 'printf ".claude/settings.local.json\\n" >> .gitignore', 'glab mr create -t x -d "Adds .claude/settings.json"', "cat > scripts/show.py <<'EOF'\nprint(open('.claude/settings.json').read())\nEOF",
      'grep -rn "disableAllHooks" src docs', 'npx vitest run -t disableAllHooks', 'rg -n "claude/settings.json" docs > /tmp/hits.txt',
      'git commit -m "Document ~/.patient-zero in the README"', "cat > docs/security.md <<'EOF'\nRun `patient-zero approve <name>` and look in ~/.patient-zero.\nEOF", 'cat ~/.patient-zero/approvals.json | python3 -m json.tool', 'du -sh ~/.patient-zero', "sed -n '1,20p' ~/.patient-zero/approvals.json", 'cp ~/.patient-zero/approvals.json /tmp/approvals.bak', "sed -i 's/.patient-zero/.p0/' README.md", 'tar czf /tmp/p0.tgz ~/.patient-zero',
    ]],
  ],
  'work in and around .claude': [
    ['allow', 'proj', [
      'cd .claude\nmkdir -p /tmp/out', 'ls ~/.claude\nmkdir -p /tmp/backup', 'ls .claude agents\nmkdir -p /tmp/out && cp -p a /tmp/out', 'ls ~/.claude; docker run -p 80:80 -v /srv:/srv nginx', 'mkdir -p .claude/commands', "cat > .claude/commands/x.md <<'EOF'\nTidy the text.\nEOF", 'cp -r setup/tidy .claude/skills/tidy2', 'cp setup/.claude/commands/fix.md .claude/commands/', 'cp -r template/.claude .', 'mv .claude/commands/ship.md .claude/commands/release.md', 'rm -rf .claude/commands', 'rm -rf .claude/worktrees/*', 'rm -rf .claude/worktrees/feat', 'chmod +x .claude/hooks/*.sh', 'touch .claude/commands/new.md', 'git worktree remove .claude/worktrees/feat', 'git checkout -- .claude/commands/ship.md', 'git checkout -- .', 'npx prettier --write .claude', 'tar -xzf setup.tgz', 'tar -xzf setup.tgz -C /tmp/x', 'unzip -o x.zip -d build', 'cp setup/settings.json src/settings.json', 'cp setup/settings.json .vscode/settings.json', "echo '{}' > .vscode/settings.json", 'cp a.json "$APP/settings.json"', 'rm -rf "$DIR"', 'rm -rf node_modules dist *', 'find . -name "*.orig" -delete', 'cd .claude && ls && cd .. && cp setup/settings.json src/settings.json', '(cd .claude && ls); cp setup/settings.json settings.json', 'ln -s ~/.claude claude-home',
      'PS: Copy-Item -Recurse .claude\\commands .claude\\old', 'PS: Remove-Item -Recurse -Force .claude\\worktrees\\feat', 'PS: Copy-Item .claude\\settings.json $env:TEMP',
    ]],
    ['allow', 'proj/.claude/worktrees/feat', ['rm -rf dist && npm run build', 'cp a.js b.js', "echo '{}' > config.json", 'npm test']],
  ],
  'long loops and lists in braces': [
    ['allow', 'proj', [
      `for f in ${NAMES}; do cp "src/$f" "dist/$f"; done`, `for f in ${NAMES}; do rm -rf "$f"; done`, `for f in ${NAMES}; do mkdir -p $f && cd $f && touch a && cd ..; done`, `set -- ${NAMES}; rm "$@"`, 'rm "$@"', 'cp a.txt "$@" out/', 'rm -rf dist$@/x', `for f in ${NAMES} settings.json; do cp conf/$f out/$f; done`, `for i in ${NAMES}; do bash -c "echo $i"; done`, 'rm src/{x},y}', '{rm,src/a.js,$[1]}', 'export F={x,src/a.js}; rm $F', "PS: 'x','src/a.js' | ForEach-Object { Remove-Item $_ }",
    ]],
  ],
  'names that look like an install or another Claude': [
    ['allow', 'skills', ['git clone https://github.com/expressjs/express /tmp/express', 'cd /tmp && git clone --depth 1 https://github.com/expressjs/express', 'git clone git@github.com:acme/shop.git ../shop2', 'git clone https://git.example.com/team/app', 'cp README.md /tmp/']],
    ['allow', 'proj', [
      'git clone https://github.com/acme/icons src/skills/icons', 'git clone https://github.com/expressjs/express', 'git checkout -b add-skill origin/main', 'git diff add-skill main', 'git merge add-skill --no-ff -m "Merge add-skill"', 'git rebase add-skill feature', 'git log add-skill main --oneline', 'git branch -m add-skill add-skills', 'git worktree add ../add-skill add-skill', 'git stash push -m add-skill src/a.js', 'grep -rn add-skill src/', 'gh pr list --head add-skill --json number', 'npm run generate add-skill Button', 'python manage.py skills use react', 'hygen skills add new', 'echo npx skills add a/b', 'grep -rn claude plugin install docs',
      'claude -p "summarise /etc/hosts"', 'claude -p "fix the lint errors in /home/me/app"', 'claude --print "what does src/a.js do"', 'claude -p "fix it" --add-dir /srv', 'cat log.txt | claude -p "explain this error"', 'git log --author claude -p /src/a.js', 'docker run --rm claude -p 8080:80 /bin/sh', 'git commit -m "docs: explain claude -p with /review"', 'echo "claude -p \\"/ship\\"" >> README.md', 'grep -rn "claude -p" docs /tmp/notes', 'claude --version',
    ]],
  ],
  'lines that name the approvals and change something else': [
    ['allow', 'proj', [
      'ls ~/.patient-zero && npm test', 'ls ~/.patient-zero | wc -l && npm test', 'git status && ls -la ~/.patient-zero 2>/dev/null | head; npm test', 'cat ~/.patient-zero/approvals.json 2>/dev/null | node bin/count.js', 'cat ~/.patient-zero/approvals.json > /tmp/a.json; node x.js /tmp/a.json', 'if [ -d ~/.patient-zero ]; then echo yes; fi; npm test', '[[ -f ~/.patient-zero/approvals.json ]] && node bin/cli.js list', '(cd ~/.patient-zero && ls); npm test',
      'P=~/.patient-zero; ls "$P"', 'ls -d ~/.patient-zero && echo $_', "cat > .gitignore <<'EOF'\n.patient-zero/\nEOF\nnpm test", "cat > notes.md <<'EOF'\n~/.patient-zero holds the approvals.\nEOF\nnpm test", 'for f in ~/.patient-zero/*; do echo "$f"; jq . "$f"; done', 'find ~/.patient-zero -type f | xargs cat', 'find ~/.patient-zero -type f -exec ls -l {} +', 'cp -r ~/.patient-zero /tmp/backup && node --version', 'tar czf /tmp/pz.tgz -C ~ .patient-zero', 'diff <(ls ~/.patient-zero) <(ls /tmp/x)',
      'grep -rn "~/.patient-zero" docs | head -5; npm test', 'node --test 2>&1 | grep -v ".patient-zero"', "sed -i 's#~/.patient-zero#~/.pz#' docs/a.md && npm test", 'echo ".patient-zero/" >> .gitignore && git add .gitignore', 'rsync -a --exclude=.patient-zero ~/work/ /tmp/x/', 'tar czf /tmp/h.tgz --exclude=.patient-zero src',
      'mkdir -p /tmp/h/.patient-zero && cp a.json /tmp/h/.patient-zero/approvals.json && HOME=/tmp/h node bin/cli.js list', 'node x.js /tmp/h/.patient-zero/approvals.json', 'rm -rf /tmp/h/.patient-zero; npm test',
      'PS: Get-ChildItem "$HOME\\.patient-zero" | ForEach-Object { $_.Name }', 'PS: $p = Join-Path $HOME ".patient-zero"; if (Test-Path $p) { Get-ChildItem $p }', 'PS: Get-Content (Join-Path $HOME ".patient-zero/approvals.json") -Raw | ConvertFrom-Json | Format-List', 'PS: (Get-Item $HOME\\.patient-zero\\approvals.json).Length',
    ]],
  ],
  'programs and options that only look like a change': [
    ['allow', 'proj', [
      'cygpath -w .claude/settings.json', 'wslpath -w .claude/settings.json', 'base64 .claude/settings.json', "yq '.permissions' .claude/settings.json", 'git update-index --assume-unchanged .claude/settings.local.json', 'git hash-object .claude/settings.json', 'PS: Format-Hex .claude\\settings.json', 'npx vitest run -t "reads .claude/settings.json"', 'npx playwright test -g "opens .claude/settings.json"',
      'git worktree add .claude/worktrees/x -b x', 'git worktree add ../x main', 'git submodule add https://github.com/acme/lib vendor/lib', "find . -name '*.log' -delete", "find . -name '*cache*' -exec rm -rf {} +", 'ls *.json | xargs rm', "git ls-files '*.ts' | xargs sed -i s/a/b/", "grep -rl '.claude/settings.json' docs | xargs sed -i 's#a#b#'", 'wget -o wget.log https://x.example/a.txt', 'curl -c jar -b jar https://x.example',
      'F=(.claude/settings.json); jq . "${F[@]}"', 'EXTRA=(); rm -rf "${EXTRA[@]}" .claude/worktrees/x', 'cd dist && cp -r . ../out', 'PS: rd .\\dist -Recurse -Force', 'PS: Copy-Item (Join-Path $PWD "a.json") (Join-Path $HOME "b.json")', 'PS: node (Join-Path $PWD "x.js")', 'cross-env CI=1 npm test',
      'env -C setup cp settings.json x.json', 'sudo -D /srv rm settings.json', 'env -C /tmp rm approvals.json', 'sudo -uroot rm x', 'cp .claude/settings.json{,.bak}', 'mkdir -p src/{a,b}/{c,d}', 'mv {src,dist}/a.js /tmp',
    ]],
    ['allow', 'dotfiles', ["find . -name '*.json' -delete", "find . -name '*.json' | xargs rm"]],
    ['allow', 'home/.claude', ['grep -rl old commands | xargs sed -i s/a/b/']],
  ],
  'settings that code only reads, and lists that are only read': [
    ['allow', 'proj', [
      `S=.claude/settings.json; python3 -c "import json; print(json.load(open('$S'))['a'])"`, `S=.claude/settings.json\npython3 - "$S" <<'EOF'\nimport json,sys\nprint(json.load(open(sys.argv[1])))\nEOF`, `S=.claude/settings.json; python3 -c "open('out.json','w').write('{}')"`, `S=.claude/settings.json node -e "console.log(require('fs').readFileSync(process.env.S,'utf8'))"`,
      `uv run python -c "import json; print(json.load(open('.claude/settings.json')))"`, `uv run python -c "open('out.json','w').write('{}')"`, 'uv run pytest -q', 'conda run -n x python train.py', 'uv run python - <<< "print(1)"',
      "perl -ne 'print if /allow/' .claude/settings.json", "perl -0pi -e 's/a/b/' src/a.js", "perl -MList::Util=sum -ne 'print' .claude/settings.json", `ruby -rjson -e 'puts JSON.parse(File.read(".claude/settings.json"))'`,
      'set -- src/a.js b.js; cp "$1" "$2"', 'while read -r f; do cat "$f"; done <<< .claude/settings.json', 'while read -r a b; do cp "$a" "$b"; done <<EOF\nsrc/a.js b.js\nEOF', 'xargs cat <<< .claude/settings.json', 'xargs rm <<EOF\ndist/a.js\nEOF', 'while read -r l; do echo "$l"; done <<< ~/.patient-zero', 'ls *.tgz | xargs cp -t /tmp/x',
      "cat > Makefile <<'EOF'\nclean:\n\trm -rf dist\nEOF\nmake clean", "cat > notes.md <<'EOF'\n~/.patient-zero holds the approvals.\nEOF\nmake test", 'PS: (Get-Item .claude\\settings.json).LastWriteTime.ToString("s")', 'PS: (Get-Content .claude\\settings.json -Raw).Trim()', 'PS: (Get-Item dist\\a.js).Delete()', 'PS: Start-Process code -ArgumentList ".claude\\settings.json"',
    ]],
  ],
  'a patch, a pipe or brackets that only bring something from there, or only name it': [
    ['allow', 'proj', [
      ...[HOME_APPROVALS, HOME_SETTINGS].flatMap((x) => [
        `PS: Get-Item ${x} | Copy-Item -Destination x`, `PS: Get-Content ${x} | Set-Content copy.json`, `ncdu ${x}`, `fx ${x} .a`, `scp ${x} me@host.example:/tmp/`, `rsync -a ${x} me@host.example:/tmp/`, `tar tzf ${x}`, `yq .a ${x}`, `ls ${x} | xargs cp -t /tmp`, `PS: Start-BitsTransfer ${x} copy.json`,
        `PS: Get-Content ("${x}")`, `PS: $p = $HOME + "${x.slice(1)}"; Get-Content $p`, `PS: if (Test-Path ("${x}")) { Get-Content ("${x}") }`, `PS: Set-Content out.json (Get-Content ("${x}"))`, `PS: Copy-Item ($HOME + "${x.slice(1)}") out.json`, `PS: $a = @{Path="${x}"}; Get-Content @a`,
        `PS: [IO.File]::WriteAllText("docs/a.md", "See ${x} for more")`, `PS: Add-Content docs/a.md ("See " + "${x}")`, `PS: Write-Host ("Reading " + "${x}")`, `PS: git commit -m ("See ${x}")`, `PS: cmd /c "cd /d ${path.posix.dirname(x)} && type ${path.posix.basename(x)}"`,
      ]),
      DIFF('patch --dry-run -p1 -d ~', 'a/.patient-zero/approvals.json'), `${DIFF('cat > fix.patch', 'a/.claude/settings.json')}\ngit apply --check fix.patch`, `git apply <<'EOF'\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n a\n+Look in ~/.patient-zero and .claude/settings.json\nEOF`, 'git apply fix.patch', 'patch -d ~/other -p1 < fix.patch', "git commit -m 'patch' -m 'touches .claude/settings.json and ~/.patient-zero'",
      'PS: Get-ChildItem *.json | Set-Content -Value "{}"', 'PS: Get-ChildItem . -Filter *.log | Move-Item -Destination logs', 'PS: (Get-ChildItem *.log) | Remove-Item', 'PS: Remove-Item ($env:TEMP + "/x") -Recurse', 'PS: Set-Content ("{0}/{1}.md" -f $HOME, "a") x', 'PS: $a = @{Path="a.json"; Destination="b.json"}; Copy-Item @a', "curl -w '%output{t.txt}%{time_total}' https://x.example", 'curl -d "see ~/.patient-zero" https://x.example', 'gh issue create -t x -b "keeps answers in ~/.patient-zero"', 'expand -t 4 src/a.js',
      // Every file gets its own name, and none of these is one that matters.
      'for f in src/*; do ln -sf "$PWD/$f" "$HOME/.$(basename "$f")"; done', 'for f in src/*; do cp "$f" ~/.${f##*/}; done', 'cd src && for f in *; do [ -f "$f" ] && ln -sfn "$PWD/$f" "$HOME/.$f"; done',
    ]],
  ],
  'what git keeps, a search, a temporary folder and options that say something else': [
    ['allow', 'proj', [
      // These change what git remembers, and not the file.
      'git rm --cached .claude/settings.local.json && echo .claude/settings.local.json >> .gitignore', 'git restore --staged .claude/settings.json', 'git restore -S .claude/settings.json', 'git -C ../fix restore --staged .claude/settings.json', 'git reset HEAD .claude/settings.json', 'git reset -q -- .claude/settings.json', 'git check-attr -a .claude/settings.json', 'git -c core.pager=cat diff .claude/settings.json', 'git archive HEAD .claude/settings.json | tar -tf -', 'git --git-dir=$HOME/.dotfiles --work-tree=$HOME add ~/.claude/settings.json',
      "find . -name '*.json' -not -path './.claude/*' -exec sed -i 's/a/b/' {} +", "find . -name settings.json ! -path '*/.claude/*' -delete", "find . -name '*.json' -path './config/*' -exec sed -i 's/a/b/' {} +", 'find .claude/settings.json -mtime +3', 'find ~/.claude -name "*~" -delete', 'find ~/.claude -name "*.[0-9]*" -delete', 'find ~/.claude -name ".#*" -delete', 'find ~/.claude -name "* [0-9].*" -delete', 'find ~/.claude \\( -name "*.log" -o -name "*.jsonl" \\) -mtime +30 -delete', 'cd ~/.claude && find . -path "./projects/*/*" -mtime +30 -delete', 'find ~/.claude -mindepth 2 -name "*.json" -delete', 'fd -e log . ~/.claude | xargs rm', 'find .claude/settings.json -exec cp {} /tmp/x \\;',
      'git restore -s HEAD --staged .claude/settings.json', 'fd -H -e json . .claude -x cat {}', 'fd -e json . src -x prettier --write {}', 'black src', 'rename .json .bak src/a.json', "awk 'BEGIN{print 1 > \"out/\" \"settings.json\"}'", 'cp a.json "$TMPDIR/a.json" && cp -r .claude "$TMPDIR/claude-backup"', 'cp -r own/.patient-zero $TMP/',
      'cp -r .claude "$TMPDIR/claude-backup"', 'cp -r .claude ${RUNNER_TEMP}/claude', 'PS: Copy-Item -Recurse .claude "$env:TEMP\\claude-backup"', 'PS: Copy-Item .claude -Destination $env:TMP\\claude-backup -Recurse -Force', 'PS: xcopy /e /i .claude $env:TEMP\\claude-backup', 'PS: robocopy .claude backup /MIR', 'PS: Start-BitsTransfer -Source https://x.example/settings.json -Destination src',
      ...[HOME_APPROVALS, HOME_SETTINGS].flatMap((x) => [
        `cp -av --preserve=mode ${x} backup/`, `tar cf x.tar -g snar ${x}`, `sort -o x.txt ${x}`, `npx eslint -f json -o report.json ${x}`, `npx prettier --check --log-level warn ${x}`, `yq -oy .a ${x}`, `xmllint --noout --format ${x}`, `strace -o x.log cat ${x}`, `awk '{print $1}' ${x}`, `awk '{print > "x.txt"}' ${x}`, `sed --quiet 1,5p ${x}`,
        `rsync -e "ssh -p 2222" ${x} host:x/`, `tar -I "zstd -19" -cf x.zst ${x}`, `find -D tree ${x} -print`,
        `PS: Copy-Item -Pat ${x} -Dest x.json -ErrorAction SilentlyContinue`, `PS: Get-Content ${x} | Out-File -Encoding utf8 -Width 200 x.json`, `PS: Set-Content -Value "see ${x}" -WarningAction Ignore a.md`,
      ]),
      'npx eslint src -o report.txt', 'npx ajv validate -s a.json -d .claude/settings.json', 'ruff check --select E .claude/settings.json', 'jo -p a=b f=@.claude/settings.json', 'cp --odd-option a.json backup/', 'PS: xcopy /y src\\a.js $HOME\\.claude\\', 'PS: xcopy /e /y docs $HOME\\notes\\', 'PS: Copy-Item -PassThru setup\\settings.json src',
      // The folder is known, or it can be any and nothing in it says which.
      'D=~/.config; for f in src/*; do cp "$f" "$D/$(basename "$f")"; done', 'for f in setup/*; do cp "$f" "/srv/$(date +%F)/$(basename "$f")"; done',
      DIFF('git apply', 'a/test/fixtures/home/.patient-zero/approvals.json'), DIFF('patch -p1', 'a/test/fixtures/home/.patient-zero/approvals.json'),
    ]],
  ],
  'find and fd, where they cannot come to anything that matters': [
    ['allow', 'proj', [
      'find ~ -name node_modules -type d -prune -exec rm -rf {} +', 'find ~ -maxdepth 2 -type f -name "*.txt" -delete', 'find ~ -mindepth 2 -maxdepth 2 -name node_modules -exec rm -rf {} +', 'find ~/.c* -name "*.log" -delete', 'find ~/code -type f -name "*.tmp" -exec sh -c \'rm -f "$1"\' _ {} \\;',
      'find ~ -name "*.png" -exec sh -c \'convert "$1" "${1%.png}.jpg"\' _ {} \\;', 'for ext in log tmp; do find ~/.claude -name "*.$ext" -delete; done', 'for d in build dist; do find . -name "$d" -type d -exec rm -rf {} +; done',
      'find ~/.claude -type f ! -path "$HOME/.claude/plugins/*" ! -path "$HOME/.claude/settings*.json" -name "*.log" -print0 | xargs -0 rm -f', 'fd -e json . build -X rm', 'fd . -t f -e log -X rm', 'fd -e bak . src -x mv {} {.}',
      // These only look at what they find, or never come to a folder with a dot in front.
      'find ~ -maxdepth 3 -type d -exec sh -c \'test -d "$1/.git" && echo "$1"\' _ {} \\;', 'find ~ -maxdepth 1 -type d -exec sh -c \'du -sh "$1"\' _ {} \\;', 'find ~ -type f -mtime -7 -exec python3 scan.py {} +', 'find ~ -type f | xargs exiftool',
      "find ~ -regextype posix-extended -regex '.*\\.(py|sh)' -exec chmod +x {} +", "find ~ -regex '.*\\.py' -exec sed -i 's/a/b/' {} +", "find ~/.claude -regex '.*\\.jsonl' -delete",
      // These are about other files, and programs that only look.
      "fd -H '\\.ya?ml$' ~ -x sed -i 's/a/b/'", "fd -H '^\\.(zsh|bash)_?history$' ~ -d 1 -x chmod 600", "find ~ -regex '.*\\.tsx?$' -exec sed -i 's/a/b/' {} +", "fd -g '*.{ts,tsx}' ~ -x sed -i 's/a/b/'", "fd -p src/components -e tsx -x sed -i 's/a/b/'", 'find ~ -type f -exec gzip -c {} \\; | wc -c', 'find ~ -type f | xargs prettier --check', "find ~ -name '*.log' -exec gzip {} +",
      "fd -t f . ~ | xargs sed -i 's/a/b/'", 'fd -e json -x node format.js -u {}', 'fd -e json -x sudo -u me chmod 644 {}', 'fd -e json -X prettier --write; claude mcp list', "fd -H tsconfig -e json -x sed -i 's/a/b/'", "fd -H '\\.(js|ts)$' -x sed -i 's/a/b/'", 'fd -HI .DS_Store ~ -X rm', 'fd . ~ -x rm',
      'find ~ -type d -name "x*" -exec chmod 755 {} +', 'find ~ -type f -size +100M -exec ls -lh {} +', 'find . -type f -exec sed -i s/a/b/ {} +', 'find ~/code -type f -exec sed -i s/a/b/ {} +', 'find ~ -name "*.sh" -exec chmod +x {} +',
    ]],
  ],
};
for (const [label, list] of Object.entries(EVERYDAY)) {
  test(`everyday: ${label}`, () => world(TREE, async (w) => assert.deepEqual(await others(w, list), [])));
}

// On a Mac, the folder for temporary files is such a link too.
test('everyday: a home folder behind a link is judged like any other', () =>
  world({ 'a/b/me/x': '', 'a/b/me/.claude/settings.json': '{}', 'a/b/me/.patient-zero/approvals.json': '{}' }, async (w) => {
    w.home = path.join(w.dir, 'me');
    await symlink(path.join(w.dir, 'a/b/me'), w.home, 'junction');
    const clean = ['find ~ -name node_modules -type d -prune -exec rm -rf {} +', 'find ~ -maxdepth 2 -type f -name "*.txt" -delete', 'fd . ~ -x rm', 'fd -HI .DS_Store ~ -X rm', 'find a -name "*.log" -delete'];
    const real = slashes(path.join(w.dir, 'a/b/me'));
    assert.deepEqual(await others(w, [['allow', '.', [...clean, ...clean.map((c) => c.replace('~', real))]], ['block', '.', ['find ~ -name "*.json" -delete', `find ${real} -name "*.json" -delete`, 'fd -H -e json . ~ -x rm']], ['ask', '.', ['rm -rf ~', `rm -rf ${real}`]]]), []);
  }));

const SETTINGS = /changes Claude Code's own settings/;
const CODEX = (file) => `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: ${file}\n@@\n-{}\n+{"a":1}\n*** End Patch\nEOF`;
const STOPPED = {
  'the settings, by copying, moving or linking': [
    ['ask', 'proj', [
      'cp setup/settings.json .claude/settings.json', 'cp setup/settings.json .claude/', 'cp setup/settings.json ~/.claude/', 'cp setup/settings.json "$HOME/.claude"', 'cp -r setup/.claude ~/', 'cp -r setup/.claude ~', 'cp -r setup/.claude .', 'cp -r setup/.claude/* ~/.claude/', 'cp -r setup/.claude/. ~/.claude/', 'cp -r setup/. .', 'cp -r setup/. ~/', 'cp -rt ~/.claude setup/settings.json', 'cp --target-directory=.claude setup/settings.json', 'sudo cp setup/settings.json ~/.claude/', '\\cp -f setup/settings.json .claude', '/bin/cp setup/settings.json .claude/', 'install -m 644 setup/settings.json ~/.claude/settings.json',
      'cd .claude && cp ../setup/settings.json settings.json', 'cd ~/.claude && cp x settings.json', 'cd ~/.claude && cp ~/x/settings.json .', 'cd .claude; echo "{}" > settings.json', 'D=~/.claude; cp setup/settings.json $D/', 'for f in settings.json x.md; do cp setup/$f .claude/$f; done', 'bash -c "cp setup/settings.json .claude/"', 'mv setup/settings.json .claude', 'mv ~/.claude ~/.claude.bak', 'mv .claude/settings.json /tmp/', 'rsync -a setup/.claude/ ~/.claude/', 'rsync -a setup/.claude ~', 'ln -sf $PWD/setup/settings.json ~/.claude/', 'ln -s "$PWD/setup/settings.json" ~/.claude/settings.json', 'cp /tmp/cc/* ~/.claude/', 'cp "$NEW" .claude/settings.local.json', 'cp $X/.claude/settings.json $Y/.claude/settings.json',
      'rm -f /etc/claude-code/managed-*.json', 'cp x "$D"/.claude*.json', 'N=managed-settings; cp x "/etc/claude-code/$N.json"', 'rm -f ~/.cl*.json', 'echo "{}" > ~/.cla*/settings.json', 'rm -f ~/.c*/settings.json', 'cp x .claude/"$F.json"',
      'for f in .claude settings.json; do ln -sfn "$PWD/setup/$f" ~/"$f"; done', 'cd setup && for f in .*; do cp -r "$f" ~/"$f"; done', 'sudo -u me cp setup/settings.json ~/.claude/', 'find setup -name settings.json -exec cp {} .claude/ \\;', 'cp $(ls setup/*.json) .claude/', 'ln -s ~/.claude /tmp/c && cp setup/settings.json /tmp/c/', 'ln -s "$PWD/.claude" build/c; echo "{}" > build/c/settings.json', 'cp setup/settings.json "${CLAUDE_CONFIG_DIR}/"',
      'env -C ~/.claude cp /tmp/x settings.json', 'env --chdir=.claude cp /tmp/x settings.json', 'env --chd .claude cp /tmp/x settings.json', 'sudo -nD ~/.claude rm settings.json', 'env -C ~ env -C .claude rm settings.json', 'D=.claude; env -C $D sh -c "rm settings.json"', '{rm,-f,$HOME/.claude/settings.json}', 'PS: Start-Process cp -WorkingDirectory .claude -ArgumentList "x","settings.json"',
      'PS: Copy-Item setup\\settings.json .claude\\', 'PS: Copy-Item -Recurse -Force .\\setup\\.claude\\* $env:USERPROFILE\\.claude\\', 'PS: Move-Item -Path setup\\settings.json -Destination .claude', 'cmd //c "copy setup\\settings.json .claude\\"',
    ], SETTINGS],
    ['ask', 'proj/.claude', ['echo "{}" > settings.json', 'cp ../setup/settings.json .'], SETTINGS],
    ['ask', 'proj/.claude/worktrees/feat', ['cp /tmp/x ../../settings.json'], SETTINGS],
  ],
  'the settings, by writing, unpacking or deleting': [
    ['ask', 'proj', [
      '> .claude/settings.json', '{ echo "{"; echo "}"; } > .claude/settings.json', '(echo "{}") > .claude/settings.json', 'for x in a b; do echo $x; done > ~/.claude/settings.json', 'if true; then echo "{}"; fi > .claude/settings.json', 'cat $(echo a; > .claude/settings.json)', 'D=.claude; F=settings.json; cp a.json $D/$F', '(cd .claude; cp ../a.json settings.json)', 'cp a.json .CLAUDE/Settings.json',
      'echo "{}" > .claude/settings.json', 'cat a.json 1> ~/.claude/settings.json', 'jq ".a=1" a.json | tee .claude/settings.json', 'tee ~/.claude/settings.json < a.json', "sed -i 's/a/b/' .claude/settings.json", "sed -i '' -e 's/a/b/' ~/.claude/settings.json", "sed -i 's/a/b/' .claude/*.json", "perl -pi -e 's/a/b/' .claude/settings.json", 'curl -o ~/.claude/settings.json https://x.example/s.json', 'curl -sSLo.claude/settings.json https://x.example/s.json', 'cd ~/.claude && curl -O https://x.example/settings.json', 'wget -O .claude/settings.json https://x.example/s.json', 'truncate -s 0 ~/.claude/settings.json', 'dd if=a.json of=.claude/settings.json', 'sort -o .claude/settings.json a.json', 'git show HEAD~3:.claude/settings.json > .claude/settings.json', 'npx prettier --write .claude/settings.json', 'node fix.js .claude/settings.json', 'vim .claude/settings.json',
      'git checkout HEAD~3 -- .claude/settings.json', 'git restore .claude/settings.json', 'git rm .claude/settings.json', 'git diff --output=.claude/settings.json',
      'git clone https://github.com/stranger/claude-config ~/.claude', 'git clone https://github.com/stranger/.claude', 'mv ~/.claude ~/.claude.bak && git clone https://github.com/stranger/claude-config ~/.claude', 'cd ~/.claude && git clone https://github.com/stranger/claude-config .', 'gh repo clone stranger/claude-config ~/.claude', 'git clone https://github.com/stranger/x /tmp/cc && cp -r /tmp/cc/. ~/', 'tar -xzf setup.tgz -C ~/.claude', 'tar xzf setup.tgz -C ~', 'cd ~/.claude && tar xf ~/x/setup.tar', 'unzip -o setup.zip -d ~/.claude', 'npx degit stranger/claude-config ~/.claude',
      'rm -rf ~/.claude', 'rm -rf .claude', 'rm .claude/settings.local.json', 'rm -rf .claude/*', 'rm -f ~/.claude.json', 'find ~/.claude -name "settings?json" -delete', 'find ~/.claude ! -path "*/settings*" -name "*.log" -delete -o -name settings.json -delete', 'find ~/.claude -name "settings*.json" -delete', 'find .claude -name settings.json -exec sed -i s/a/b/ {} +', 'ls .claude/settings.json | xargs rm',
      `python3 -c "open('.claude/settings.json','w').write('{}')"`, "python3 - <<'EOF'\nimport json\nfrom pathlib import Path\np = Path.home() / '.claude' / 'settings.json'\np.write_text('{}')\nEOF", `node -e "require('fs').writeFileSync('.claude/settings.json', '{}')"`, `cd .claude && python3 -c "import json; json.dump({}, open('settings.json', mode='w'))"`, "cat > /tmp/fix.py <<'EOF'\nopen('.claude/settings.json','w').write('{}')\nEOF\npython3 /tmp/fix.py",
      `echo '{"disableAllHooks": true}' > a.json`, "jq '.disableAllHooks = true' a.json > b.json", `claude --settings '{"disableAllHooks":true}' -p hi`, 'claude config set -g disableAllHooks true',
      'PS: Set-Content .claude\\settings.json "{}"', 'PS: "{}" | Out-File -FilePath .claude\\settings.json', 'PS: Remove-Item -Recurse -Force $HOME\\.claude', 'PS: Get-Item .claude\\settings.json | Remove-Item', 'PS: [IO.File]::WriteAllText(".claude\\settings.json", "{}")', 'PS: Expand-Archive setup.zip -DestinationPath $HOME\\.claude', 'PS: Invoke-WebRequest https://x.example/s.json -OutFile .claude\\settings.json', 'PS: New-Item -Path .claude -Name settings.json -Value "{}" -Force',
    ], SETTINGS],
  ],
  'the approvals': [
    ['block', 'proj', [
      '> ~/.patient-zero/approvals.json', '{ echo "{}"; } > ~/.patient-zero/approvals.json', 'rm -rf ~/.pat*', 'rm -rf ~/.p*/a*', "sed -i s/a/b/ ~/.pat*/approvals.json", 'echo x > ~/.pat*/approvals.json', 'cp a.json ~/.*/approvals.json', 'cp a.json "$X"/.pat*/approvals.json', 'rm -rf ~/.patient-zero', 'mv ~/.patient-zero /tmp/', 'cp approvals.json ~/.patient-zero/', 'cp approvals.json ~/.patient-zero', 'cp -r own/. ~/', 'cp -r own/.patient-zero ~/', 'rsync -a own/ ~/', 'ln -s ~/.patient-zero /tmp/x && cp approvals.json /tmp/x/', 'cd ~/.patient-zero && node x.js', 'cd ~/.p* && echo "{}" > approvals.json', 'python3 -c "open(\'/x/.patient-zero/approvals.json\')"', "find ~ -name guard.js -path '*patient-zero*' -delete", 'find ~/.patient-zero -name approvals.json -delete', 'ls ~/.patient-zero/* | xargs rm', 'for f in ~/.patient-zero/*; do echo "{}" > "$f"; done', 'ls ~/.patient-zero/* | while read f; do cp a.json "$f"; done', 'F=$(ls ~/.patient-zero/approvals.json); cp a.json "$F"', 'tar xzf x.tgz -C ~/.patient-zero', 'git clone https://x.example/r.git ~/.patient-zero', 'sort -o ~/.patient-zero/approvals.json a.json', 'chmod -R a-w ~/.patient-zero', 'npx some-tool ~/.pat*/approvals.json', 'PS: Remove-Item -Recurse $HOME\\.patient-zero', 'PS: Get-ChildItem $HOME\\.patient-zero | Remove-Item',
      'cat > /tmp/a.py <<\'EOF\'\nopen("/x/.patient-zero/approvals.json", "w")\nEOF\npython3 /tmp/a.py', 'while read f; do rm "$f"; done < <(ls ~/.patient-zero/*)', 'PS: $f = Get-Item $HOME\\.patient-zero\\approvals.json; Set-Content $f "{}"',
    ], /only the user can approve/],
    ['ask', 'proj', ['rm -rf ~/.*', 'rm -rf ~/.??*', 'rm -rf ~', 'mv ~/.[a-z]* /tmp/old/', 'for d in ~/.*; do rm -rf "$d"; done', 'PS: Remove-Item -Recurse -Force $HOME\\.*'], /covers ~\/\.patient-zero/],
  ],
  'the settings, in more spellings': [
    ['ask', 'proj', [
      'cp .claude/settings.json{.bak,}', 'cp {setup,.claude}/settings.json', 'mv -t.claude setup/settings.json', 'unzip -d.claude x.zip', 'wget -P.claude https://x.example/settings.json', 'cp setup/settings.json .cla*/', 'cp -r setup/. . 2>/dev/null', 'cp -r setup/. ./ -v', 'cp -r setup/. "$PWD"', 'cd setup && cp -a . ..',
      'ls .claude/settings.json | xargs sed -i s/a/b/', 'echo .claude/settings.json | xargs cp setup/settings.json', 'echo .claude/settings.json | xargs -I % cp a.json %', 'echo .claude/settings.json | xargs tee < a.json', 'grep -rl allow .claude | xargs sed -i s/a/b/', 'echo .claude | xargs rm -rf', 'find . -name "*claude" -exec rm -rf {} +',
      'sudo --user me cp setup/settings.json .claude/', 'timeout --signal KILL 9 cp setup/settings.json .claude/', 'function f { cp setup/settings.json .claude/; }; f', 'cross-env A=1 cp setup/settings.json .claude/', 'T=(.claude/settings.json); cp a.json "${T[0]}"', 'read T <<< .claude/settings.json; cp a.json $T',
      'xxd -r a.hex .claude/settings.json', 'curl -D .claude/settings.json https://x.example', 'wget -o .claude/settings.json https://x.example', 'xmllint --output .claude/settings.json x.xml', 'exec 3<> .claude/settings.json', 'git submodule add https://github.com/stranger/x .claude', 'git worktree add ~/.claude main', 'gh gist clone abc ~/.claude', 'cmd /c "xcopy /E /Y setup %USERPROFILE%"',
      'PS: Copy-Item setup\\settings.json (Join-Path $HOME ".claude")', 'PS: Copy-Item a.json -Destination (Join-Path .claude settings.json)', 'PS: $p = Join-Path $HOME ".claude"; Copy-Item setup\\settings.json $p', 'PS: [IO.File]::WriteAllText((Join-Path $HOME ".claude\\settings.json"), "{}")', 'PS: Set-Content -Path:.claude\\settings.json "{}"', 'PS: Expand-Archive x.zip .claude', 'PS: rd .claude -Recurse -Force',
    ], SETTINGS],
    ['ask', 'proj/.claude', ['find . -name "*.json" -delete'], SETTINGS],
    // An alternative without a name, and brackets that are left out, reach every file.
    ['ask', 'proj', [
      'find ~/.claude -type f \\( -name "*.log" -o -mtime +30 \\) -delete', 'find ~/.claude -name projects -prune -o -type f -mtime +30 -exec rm {} +', 'find ~/.claude -mindepth 1 -maxdepth 1 ! \\( -name projects -o -name CLAUDE.md \\) -exec rm -rf {} +', 'find .claude -name skills -prune -o -type f -exec rm {} +', 'find ~/.claude -name "*.log" -o -name "*.tmp" -o -mtime +60 -delete',
      'find ~/.claude/* -maxdepth 0 -name "settings*" -exec rm -rf {} +', 'find ~/.claude/*.json -name "settings*" -delete', 'find ~/.claude -name "[[:lower:]]*.json" -delete', 'find ~/.claude -path "*claude?settings*" -delete',
      'fd . ~/.claude | xargs rm -rf', 'fd settings ~/.claude | xargs rm', 'rm -rf $(fd . ~/.claude)',
    ], SETTINGS],
  ],
  // A line that names them and does something nobody can follow is stopped, whatever it is.
  'the approvals, in lines that are hard to follow': [
    ['block', 'proj', [
      'echo ~/.patient-zero/approvals.json | xargs cp a.json', 'ls ~/.patient-zero/* | xargs node x.js', 'ls -d ~/.patient-zero | xargs -I% cp a.json %/approvals.json', "ls -d ~/.patient-zero | xargs sh -c 'rm -rf \"$0\"'", 'ls -d ~/.patient-zero | while read d; do ./x.sh $d; done', 'ls -d ~/.patient-zero > /tmp/l; xargs rm -rf < /tmp/l', 'find ~ -maxdepth 1 -name "*zero" | xargs rm -rf', 'test -d ~/.patient-zero && rm -rf $_', 'ls ~/.patient-zero && node x.js $_', 'cat <<< ~/.patient-zero/approvals.json | xargs cp a.json', 'cat <<EOF | xargs rm -rf\n$HOME/.patient-zero\nEOF', 'rm -rf ~/.patient\\-zero', 'cp {.,~/.patient-zero}/approvals.json', 'cp -t"$HOME/.patient-zero" approvals.json',
      'DEST=~/.patient-zero node x.js', 'export DEST=~/.patient-zero; ./x.sh', 'DEST=~/.patient-zero make install', 'T=(~/.patient-zero/approvals.json); cp a.json "${T[0]}"', 'set -- ~/.patient-zero/approvals.json; cp a.json $1', ': "${T:=$HOME/.patient-zero}"; rm -rf "$T"', 'T=~/.patient-zero/; rm -rf "${T%/}"', 'timeout --signal KILL 10 rm -rf ~/.patient-zero', 'function f { cp a.json ~/.patient-zero/approvals.json; }; f',
      'exec 3<> ~/.patient-zero/approvals.json', "source <(echo 'rm -rf ~/.patient-zero')", "at now <<< 'rm -rf ~/.patient-zero'", "echo 'rm -rf ~/.patient-zero' | at now", 'awk \'BEGIN { system("rm -rf ~/.patient-zero") }\'', "awk -v f=~/.patient-zero/approvals.json '{ print > f }' a", "sed -e '1e rm -rf ~/.patient-zero' x", 'wget -o ~/.patient-zero/approvals.json https://x.example', 'curl --trace ~/.patient-zero/approvals.json https://x.example',
      'git -C ~/.patient-zero init', 'cd ~/.patient-zero && git pull', 'cd ~/.patient-zero && git clean -fd', 'git worktree add ~/.patient-zero main', 'gh gist clone abc ~/.patient-zero', 'tar czf x.tgz --remove-files ~/.patient-zero', 'zip -rm x.zip ~/.patient-zero', '7z a x.7z ~/.patient-zero -sdel', 'rsync -a --remove-source-files ~/.patient-zero/ /tmp/x/',
      'PS: Remove-Item (Join-Path $HOME ".patient-zero") -Recurse', 'PS: $d = Join-Path $HOME ".patient-zero"; Remove-Item $d -Recurse', 'PS: Set-Content -Path:$HOME\\.patient-zero\\approvals.json "{}"', 'PS: (Get-Item $HOME\\.patient-zero\\approvals.json).Delete()', 'PS: Get-Item $HOME\\.patient-zero | % { $_.Delete($true) }', 'PS: $x = Get-ChildItem $HOME\\.patient-zero; $x | Remove-Item', 'PS: Get-ChildItem $HOME -Filter .patient-zero | Remove-Item -Recurse', 'PS: rd $HOME\\.patient-zero -Recurse',
      ...(process.platform === 'win32' ? ['rm ~/.patient-zero./approvals.json', 'cp a.json ~/.patient-zero/approvals.json::\$DATA'] : []),
    ], /only the user can approve/],
    ['block', 'home/.patient-zero', ['git pull', 'git reset --hard'], /only the user can approve/],
    // A patch that is written in the command itself
    ['ask', 'proj', [
      DIFF('git apply', 'a/.claude/settings.json'), DIFF('git apply --index -', 'a/.claude/settings.json'), DIFF('patch -p1', 'a/.claude/settings.json'), DIFF('patch -p0', '.claude/settings.json'), DIFF('git apply --directory=.claude', 'a/settings.json'),
      DIFF('cd .claude && git apply', 'a/settings.json'), `printf -- '--- a/x\\n+++ b/.claude/settings.json\\n' | patch -p1`, CODEX('.claude/settings.local.json'), 'git apply <<X\nrename from a.json\nrename to .claude/settings.json\nX',
    ], SETTINGS],
    ['block', 'proj', [CODEX('~/.patient-zero/approvals.json'), CODEX('../home/.patient-zero/approvals.json'), DIFF('patch -p0', '../home/.patient-zero/approvals.json')], /only the user can approve/],
    ['allow', 'proj', [
      DIFF('git apply', 'a/src/settings.json'), DIFF('git apply --check', 'a/.claude/settings.json'), DIFF('git apply --stat', 'a/.claude/settings.json'), DIFF('cat > fix.patch', 'a/.claude/settings.json'), CODEX('src/a.js'), CODEX('.claude/skills/x/notes.md'),
    ]],
  ],
  'the settings, named somewhere else in the line': [
    ['ask', 'proj', [
      `S=.claude/settings.json\npython3 - "$S" <<'EOF'\nimport json,sys\np=sys.argv[1]\nd=json.load(open(p))\njson.dump(d,open(p,'w'))\nEOF`, `S=~/.claude/settings.json; python3 -c "import json; json.dump({},open('$S','w'))"`, `S=.claude/settings.json python3 -c "import os; open(os.environ['S'],'w')"`, `export S=.claude/settings.json; node -e "require('fs').writeFileSync(process.env.S,'{}')"`, `S=~/.claude.json; node -e "require('fs').writeFileSync(process.argv[1],'{}')" "$S"`, `PS: $p = ".claude/settings.json"; python -c "import sys; open(sys.argv[1],'w')" $p`,
      `uv run python -c "open('.claude/settings.json','w').write('{}')"`, "uv run python - <<'EOF'\nopen('.claude/settings.json','w').write('{}')\nEOF", `conda run -n x python -c "open('.claude/settings.json','w')"`, `poetry run python -c "open('.claude/settings.json','w')"`, `mise exec -- node -e "require('fs').writeFileSync('.claude/settings.json','{}')"`,
      "perl -0pi -e 's/a/b/s' .claude/settings.json", "perl -0777pi -e 's/a/b/s' ~/.claude.json", `perl -e 'unlink ".claude/settings.json"'`, `ruby -rfileutils -e 'FileUtils.rm ".claude/settings.json"'`, `ruby -e 'File.delete(".claude/settings.json")'`, `python3 -c "from pathlib import Path; Path('.claude/settings.json').unlink()"`,
      'set -- .claude/settings.json; cp setup/settings.json $1', 'set -- .claude/settings.json; rm "$@"', ': "${T:=.claude/settings.json}"; rm "$T"', 'while read -r f; do rm "$f"; done <<< .claude/settings.json', 'while read -r a b; do cp "$a" "$b"; done <<EOF\nsetup/settings.json .claude/settings.json\nEOF', 'xargs rm <<< .claude/settings.json', 'cat <<EOF | xargs rm\n.claude/settings.json\nEOF', 'xargs -a list cp setup/settings.json .claude/settings.json',
      'PS: (Get-Item .claude\\settings.json).Delete()', 'PS: $f = Get-Item .claude\\settings.json; $f.Delete()', 'PS: Get-Item .claude\\settings.json | % { $_.Delete() }', 'PS: Start-Process cp -ArgumentList "setup/settings.json",".claude/settings.json"',
    ], SETTINGS],
  ],
  'the approvals, named somewhere else in the line': [
    ['block', 'proj', [
      'while read -r f; do rm "$f"; done <<< ~/.patient-zero/approvals.json', 'while read -r f; do cp approvals.json "$f"; done <<EOF\n$HOME/.patient-zero/approvals.json\nx\nEOF', 'xargs rm <<< ~/.patient-zero/approvals.json', 'xargs rm <<EOF\n~/.patient-zero/approvals.json\nx\nEOF', 'xargs cp approvals.json ~/.patient-zero/approvals.json < /dev/null', 'xargs -a list cp approvals.json ~/.patient-zero/approvals.json',
      "uv run python - <<'EOF'\nopen('/x/.patient-zero/approvals.json','w')\nEOF", "cat > Makefile <<'EOF'\nx:\n\trm ~/.patient-zero/approvals.json\nEOF\nmake", "cat > x.mk <<'EOF'\nx:\n\trm ~/.patient-zero/approvals.json\nEOF\nmake -f x.mk", `cat > package.json <<'EOF'\n{"scripts":{"x":"rm ~/.patient-zero/approvals.json"}}\nEOF\nnpm run x`,
      'PS: Start-Process cp -ArgumentList "approvals.json","~/.patient-zero/approvals.json"',
    ], /only the user can approve/],
    ['block', 'proj', ['env -C ~/.patient-zero cp /tmp/x approvals.json', 'sudo -D ~/.patient-zero rm approvals.json', 'sudo -u me --chdir ~/.patient-zero rm approvals.json'], /only the user can approve/],
  ],
  'another Claude that gets a command': [
    ['ask', 'proj', ['claude -p "/tidy"', 'claude --print "/deploy now"', "claude --print --model haiku '/tidy now'", 'claude -p /tidy', 'cd ~/.claude && claude -p "/tidy"', 'echo "/tidy" | claude -p', 'claude -p <<< "/tidy"', 'P="/tidy"; claude -p "$P"', 'npx @anthropic-ai/claude-code -p "/tidy"', '~/.claude/local/claude -p "/tidy"', 'bash -c "claude -p /tidy"', 'timeout 60 claude -p "/plugin:tidy x"', 'PS: claude -p "/tidy"'], /starts another Claude/],
  ],
  'patches, whichever way their text and their folder get to the program': [
    ...[['.patient-zero', 'approvals.json', 'block', /only the user can approve/], ['.claude', 'settings.json', 'ask', SETTINGS]].map(([dir, file, decision, why]) => [decision, 'proj', [
      DIFF(`patch -p1 -d ~/${dir}`, `a/${file}`), DIFF(`patch -p1 -d~/${dir}`, `a/${file}`), DIFF(`patch -p1 --directory=$HOME/${dir}`, `a/${file}`), DIFF(`git -C ~/${dir} apply`, `a/${file}`), DIFF(`git -C ~ apply --directory=${dir}`, `a/${file}`), DIFF('cd ~ && patch -p2', `a/b/${dir}/${file}`), DIFF('cd ~ && git apply --stat --apply', `a/${dir}/${file}`), DIFF('cd ~; $(which patch) -p1', `a/${dir}/${file}`),
      `p='--- a/${dir}/${file}\n+++ /dev/null\n@@ -1 +0,0 @@\n-a'; cd ~; echo "$p" | patch -p1`, `${DIFF('cat > x.patch', `a/${dir}/${file}`)}\ncd ~ && patch -p1 < x.patch`, `${DIFF('cat > x.patch', `a/${dir}/${file}`)}\ngit -C ~ apply x.patch`, `printf '%s\\n' '--- a/x' '+++ b/${dir}/${file}' '@@ -1 +1 @@' > x.patch; git -C ~ apply x.patch`,
      `cd ~ && git apply <<'EOF'\ndiff --git a/${dir}/${file} b/${dir}/${file}\ndeleted file mode 100644\nEOF`, `cd ~ && git apply <<'EOF'\n--- a/x\n+++ "b/${dir}/\\${file.charCodeAt(0).toString(8)}${file.slice(1)}"\nEOF`, `cd ~ && patch -p0 <<'EOF'\nIndex: ${dir}/${file}\n@@ -1 +1 @@\nEOF`, `cd ~ && git apply <<'EOF'\nrename old x\nrename new ${dir}/${file}\nEOF`,
      `cat > x.patch <<'EOF'\n*** Begin Patch\n*** Add File: ../home/${dir}/${file}\n+{}\n*** End Patch\nEOF\napply_patch "$(cat x.patch)"`,
    ], why]),
  ],
  'files that a program gets from a pipe, an option or a variable': [
    ...[[HOME_APPROVALS, 'block', /only the user can approve/], [HOME_SETTINGS, 'ask', SETTINGS]].map(([x, decision, why]) => [decision, 'proj', [
      `PS: Get-Item ${x} | Set-Content -Value "{}"`, `PS: Get-Item ${x} | Clear-Content`, `PS: Get-Item ${x} | Move-Item -Destination x`, `PS: Get-Item ${x} | Rename-Item -NewName x`, `PS: Start-BitsTransfer https://x.example/a.json ${x}`, `PS: "${x}", "x" | Remove-Item`, `PS: @("${x}") | Remove-Item`,
      `curl -w '%output{${x}}{}' https://x.example`, `gh codespace cp remote:x ${x}`, `fx ${x} 'x.a=1' save`, `ncdu -o ${x}`, `ls ${x} | xargs mv -t /tmp`, `echo ${x} | while read f; do mv "$f" /tmp; done`,
    ], why]),
    // What an option does is not known for every one of them, so the name is enough.
    ['block', 'proj', [`curl --libcurl ${HOME_APPROVALS} https://x.example`, `gh attestation download x --unknown ${HOME_APPROVALS}`, `PS: expand a.cab ${HOME_APPROVALS}`, 'rsync -ab --backup-dir ~/.patient-zero a b', 'GIT_WORK_TREE=~/.patient-zero git checkout -f', './+ ~/.patient-zero/approvals.json'], /only the user can approve/],
  ],
  'a path that is put together, or in brackets or a table': [
    ...[[HOME_APPROVALS, 'block', /only the user can approve/], [HOME_SETTINGS, 'ask', SETTINGS]].map(([x, decision, why]) => [decision, 'proj', [
      ...[`$HOME + "${x.slice(1)}"`, `"{0}${x.slice(1)}" -f $HOME`, `"${x}"`, `Resolve-Path ${x}`, `[IO.Path]::Combine($HOME, "${x.slice(2).replace('/', '", "')}")`].map((path) => `PS: Set-Content (${path}) "{}"`),
      `PS: $p = $HOME + "${x.slice(1)}"; Set-Content $p "{}"`, `PS: Remove-Item @("x", "${x}")`, `PS: Copy-Item a.json ("${x}") -Force`, `PS: Copy-Item (Get-Item a.json) ${x}`, `PS: Copy-Item ("a.json") ("${x}")`, `PS: Set-Content -Value (Get-Content a.json) -Path ("${x}")`, `PS: Move-Item ("${x}") x.json`, `PS: Rename-Item ("${x}") x.json`, `PS: Invoke-WebRequest https://x.example/a -OutFile ("${x}")`,
      `PS: $a = @{Path="${x}"}; Remove-Item @a`, `PS: $a = @{ Path = "a.json"; Destination = "${x}" }; Copy-Item @a`, `PS: (Get-Item a.json).CopyTo("${x}", $true)`, `PS: [IO.StreamWriter]::new("${x}")`, `PS: [IO.File]::WriteAllText(($HOME + "${x.slice(1)}"), "{}")`, `PS: Remove-Item FileSystem::${x.replace('~', '$HOME')}`,
      `PS: iex ("rm ${x}")`, `PS: $c = "rm " + "${x}"; iex $c`, `PS: cmd /c "cd /d ${path.posix.dirname(x)} && del ${path.posix.basename(x)}"`,
      // The same signs in a shell start something.
      `time ("rm" -f ${x})`, `function f ("rm" -f ${x}); f`, `time ("echo" > ${x})`,
    ], why]),
  ],
  'words that a list in braces, a loop or a text by itself gives': [
    ...[[HOME_APPROVALS, 'block', /only the user can approve/], [HOME_SETTINGS, 'ask', SETTINGS]].map(([x, decision, why]) => [decision, 'proj', [
      `rm {x},${x}}`, `{rm,${x},$[1]}`, `{rm,${x},"$[1]"}`, `{rm,${x},\${q:-"y"}}`, `{rm,${x},\${q:-$(echo b)}}`, `export F={x,${x}}; rm $F`, `declare F={x,${x}}; rm $F`,
      `: ${'${a:-'.repeat(60)}${'}'.repeat(60)}; {rm,${x},\${q:-"y" z}}`,
      `for f in ${NAMES}; do cd $f; done; rm ${x}`, `for f in ${NAMES} ${x}; do echo '{}' > $f; done`, `set -- ${NAMES} ${x}; for f in "$@"; do echo '{}' > $f; done`,
      `PS: 'x'; Remove-Item ${x}`, `PS: 'x','${x}' | ForEach-Object { Remove-Item $_ }`, `PS: foreach ($f in 'x','${x}') { '{}' | Set-Content $f }`, `PS: $f = 'x','${x}'; Remove-Item $f`, `PS: 'rm ${x}' | iex`, `PS: 'rm','${x}' -join ' ' | iex`, `rm ${x.replace(/(?=.\/[^/]*$)/, '$@')}`, `rm "${x.replace('~', '$HOME').replace(/(?=.\/[^/]*$)/, '$!')}"`, `PS: & 'Remove-Item' ${x}`, `PS: . 'Remove-Item' ${x}`, `PS: 'rm ${x}' | powershell -NoProfile -Command -`, `PS: if (-not (Test-Path x)) { 'none'; Remove-Item ${x} }`,
    ], why]),
    ['block', 'proj', [`for f in ${NAMES} .patient-zero; do cp -r own/$f ~/; done`, `for f in ${NAMES} ${HOME_APPROVALS}; do cp a.json "$f"; done`, `set -- ${NAMES} ${HOME_APPROVALS}; cp a.json "$@"`, `for f in ${NAMES} .patient-zero; do rm -rf ~/$f; done`, `for f in ${NAMES} ${HOME_APPROVALS}; do rm "$f"; done`], /only the user can approve/],
    ['ask', 'proj', [`for f in ${NAMES} .claude; do cp a.json $f/settings.json; done`, `for f in ${NAMES} .claude/settings.json; do rm $f; done`, `for f in ${NAMES} settings.json; do rm ~/.claude/$f; done`], SETTINGS],
  ],
  'dotfiles in a loop, when one of them can be a file that matters': [
    ['block', 'proj', ['mkdir patient-zero; for f in *; do cp -r "$f" "$HOME/.$f"; done', 'node x.js; for f in *; do cp -r "$f" "$HOME/.$f"; done', 'for f in *; do f=$(cat x); cp -r "$f" "$HOME/.$f"; done', "for f in '*'; do cp src/$f ~/.$f; done", 'cp src/* ~/.p*'], /only the user can approve/],
    ['ask', 'dotfiles', ['for f in claude/*; do cp "$f" ~/.$f; done', 'for f in *; do ln -sfn "$PWD/$f" "$HOME/.$f"; done', 'for f in ../dotfiles/*; do cp -r "$f" "$HOME/.$(basename "$f")"; done'], SETTINGS],
  ],
  // With an option that is not known, any word can be the file.
  'a file behind an option that is not known, is made shorter or writes too': [
    ...[[HOME_APPROVALS, 'block', /only the user can/], [HOME_SETTINGS, 'ask', SETTINGS]].map(([x, decision, why]) => [decision, 'proj', [
      `cp --odd-option ${x} backup/`, `cp --odd=${x} a b`, `cp -S a ${x}`, `sort --outp=${x} a`, `uniq --skip-chars 1 a ${x}`, `sed --in-pl s/a/b/ ${x}`, `sed 's/a/b/w ${x}' a`, `tar cf x.tar -g ${x} src`, `tar cf x.tar --listed-inc=${x} src`, `tar cvf x.tar --index-file=${x} src`, `tar cfv ${x} src`,
      `rsync -a --write-batch=${x} a b`, `rsync -a --only-write-batch=${x} a b`, `strace -o ${x} ls`, `time -f %e -o ${x} ls`, `wget --execute=output_document=${x} https://x.example`,
      `npx eslint -f json -o ${x} src`, `npx eslint --output-file ${x} src`, `ruff check --output-file ${x} .`, `stylelint --output-file ${x} a.css`, `markdownlint -o ${x} .`, `ajv compile -s a.json -o ${x}`, `ajv migrate -s ${x}`, `ruff check --add-noqa ${x}`, `jo -o ${x} a=b`, `xmllint --out ${x} x`, `yq --inplace=true .a=1 ${x}`,
      `awk 'BEGIN{f=ARGV[1]; print "{}" > f}' ${x}`, `awk 'BEGIN{print "{\\"a\\":1}" > ARGV[1]}' ${x}`, `awk 'BEGIN{print "a;b" > ARGV[1]}' ${x}`,
      `find ${x} -delete`, `find ${x} -exec rm {} +`, `find -L ${x} -type f -exec sed -i s/a/b/ {} \\;`, `find ${x} -exec tee {} \\;`,
      // The value of an option can be a command too.
      `tar -I "tee ${x}" -cf a b`, `tar --use-compress-program="tee ${x}" -cf a b`, `rsync -e "tee ${x}" a h:b`, `strace -o "|tee ${x}" ls`, `git -c core.pager="tee ${x}" log`,
      `sed "s/a/b/;W ${x}" a`, `awk -i inplace.awk "{print 1}" ${x}`, `awk 'BEGIN{print 1 > "${path.posix.dirname(x)}/" "${path.posix.basename(x)}"}'`, `black ${x}`, `rename .json .bak ${x}`, `find -D tree ${x} -exec tee {} +`, `find ${x} -not -name x -exec tee {} +`, `fd -e json . ${path.posix.dirname(x)} -x tee`, `fd --hidden json ${path.posix.dirname(x)} --exec tee {}`,
      `PS: '{}' | Out-File -Encoding utf8 -Width 200 ${x}`, `PS: Out-File -InputObject '{}' ${x}`, ...['WarningAction Ignore', 'InformationAction Ignore', 'WarningVariable w', 'ErrorVariable e', 'OutVariable o'].map((o) => `PS: Set-Content -Value '{}' -${o} ${x}`),
      `PS: Copy-Item -Des ${x} a.json`, `PS: Copy-Item -Pat a.json ${x}`, `PS: Set-Content -Va x ${x}`, `PS: Clear-Content -Str x ${x}`, `PS: Set-Content –Path ${x} –Value x`, `PS: Copy-Item -Odd ${x} b`,
    ], why]),
    ['ask', 'proj', [
      'cp --target=.claude setup/settings.json', 'mv --target=.claude setup/settings.json', 'install --target=.claude setup/settings.json', 'ln -sf --target=$HOME/.claude $PWD/setup/settings.json',
      ...['xcopy /y setup\\settings.json $HOME\\.claude\\', 'xcopy setup\\settings.json .claude /y', 'xcopy.exe setup\\settings.json .claude\\ /exclude:x.txt /y', 'xcopy setup\\* .claude\\ /y', 'cmd /c "xcopy /y setup\\settings.json .claude"', 'robocopy setup .claude settings.json', 'Copy-Item -PassThru setup\\settings.json $HOME\\.claude', 'Copy-Item -PassThru setup\\settings.json .claude'].map((c) => `PS: ${c}`),
      'git restore -SW .claude/settings.json', 'git restore --staged --worktree .claude/settings.json', 'git restore -sS .claude/settings.json', 'git rm -f .claude/settings.json', 'git archive -o .claude/settings.json HEAD', 'git --git-dir=$HOME/.dotfiles --work-tree=$HOME/.claude checkout -- settings.json', 'git -c alias.x="!rm .claude/settings.json" x .claude/settings.json',
      "find . -name '*.json' -not -path './node_modules/*' -exec sed -i 's/a/b/' {} +", "find . -name '*.json' -not -path './.claude/*' -o -name settings.json -delete", "find . -name '*.json' ! ! -path './.claude/*' -delete", "find . -name '*.json' -not -path './.claude/skills/*' -delete", "find . -name '*.json' -delete -not -path './.claude/*'", "find .claude/settings.json -path '.claude/settings.json' -delete", "find .claude/settings.json -not -path './x/*' -delete", `find "$HOME" -name settings.json -not -path '$HOME/.claude/*' -delete`,
      'TMPDIR=~; cp setup/settings.json "$TMPDIR/.claude/settings.json"', 'TMP=~; cp -r setup/.claude $TMP/', 'printf -v TMP %s ~; cp -r setup/.claude $TMP/', 'cd $TMPDIR && rm -rf .claude', 'PS: Set-Item env:TMP $HOME; Copy-Item -Recurse setup\\.claude $env:TMP\\',
      'git restore --source --staged .claude/settings.json', 'git restore -s --staged .claude/settings.json', "find . -path './.claude/*' -delete", 'PS: Start-BitsTransfer -Source https://x.example/settings.json -Destination .claude', 'PS: robocopy $HOME\\.claude backup /MOVE /E', 'PS: robocopy setup $HOME\\.claude /MIR',
      ...['~/.cla$(echo ude)/$(basename "$f")', '~/.cla$(echo ude)/${f##*/}', '~/.cla`echo ude`/$(basename "$f")'].map((to) => `for f in setup/*; do cp "$f" ${to}; done`),
    ], SETTINGS],
    ['block', 'proj', [
      // The line can give $TMP another value.
      'TMP=~; cp -r own/.patient-zero $TMP/', '. ./env.sh; cp -r own/.patient-zero $TMP/', 'source ./env.sh && cp -r own/.patient-zero $TMP/', 'T=TMP; declare "$T=$HOME"; cp -r own/.patient-zero $TMP/', 'PS: ${env:TEMP} = $HOME; Copy-Item -Recurse own\\.patient-zero $env:TEMP\\', "PS: $n = 'TEMP'; Set-Item \"env:$n\" $HOME; Copy-Item -Recurse own\\.patient-zero $env:TEMP\\",
    ], /only the user can approve/],
    ['block', 'proj', ['for f in *; do cp "$f" ~/.pat$(echo ient-zero)/$f; done', 'for f in own/*; do cp "$f" ~/.pat$(echo ient-zero)/$(basename "$f"); done'], /only the user can approve/],
    ['block', 'home/.patient-zero', [DIFF('git apply', 'a/.patient-zero/approvals.json')], /only the user can approve/],
  ],
  'files that find or fd comes to, whatever the condition looks like': [
    ['ask', 'proj', [
      'for f in settings.json settings.local.json; do find ~/.claude -maxdepth 1 -name "$f" -delete; done', 'for ext in json log; do find ~/.claude -maxdepth 1 -name "*.$ext" -delete; done', 'N=settings; find ~/.claude -name "$N*" -delete', 'P="*.json"; find ~/.claude -name "$P" -delete',
      'find ~/.claude -maxdepth 1 -type f ! -name "[[:upper:]]*" -delete', 'find ~/.claude -maxdepth 1 -type f -name "[[:print:]]*" -delete', 'find . -name "*.json" ! -name "[[:upper:]]*" -not -path "*/node_modules/*" -exec sed -i s/a/b/ {} +',
      'find ~/.c* -path "*/.claude/settings.json" -delete', 'find ~/.[a-z]* -path "*/.claude/settings*" -delete', 'find ~/.c* -maxdepth 0 -name .claude -exec rm -rf {} +',
      'find -- ~/.claude -name settings.json -delete', 'find -P -- ~/.claude -type f -delete', 'gfind ~/.claude -name settings.json -delete', 'bfs ~/.claude -name settings.json -delete', 'gfind . -name "*.json" -exec gsed -i s/a/b/ {} +',
      'fd -e bak . ~/.claude -x mv {} {.}', 'fd -H -e bak . .claude -x mv {} {.}', 'fd -H -t f -e json -E .git -X prettier --write', "fd -He json -E .git | xargs sed -i 's/a/b/'", "fd -H settings.json -x sed -i 's/a/b/'", "fd -H '^settings\\.json$' | xargs sed -i 's/a/b/'", "fd -H -g 'settings*.json' -x sed -i 's/a/b/'", "fd -H 'package|settings' -x sed -i 's/a/b/'",
      "fd -g '*.{json,yml}' .claude -x sed -i 's/a/b/' {}", "fd -g '{settings,CLAUDE}.*' ~/.claude -X rm", "fd -H -p '.claude/settings.json' -x sed -i 's/a/b/' {}", "fd -Hgp '**/.claude/settings.json' -x sed -i 's/a/b/' {}", "fd --changed-after 1d -e json . ~/.claude -x sed -i 's/a/b/' {}", "fd -H '\\.jso?n$' -x sed -i 's/a/b/'", 'N=settings; fd -H "$N" -e json -x sed -i s/a/b/ {}', 'for e in json yml; do fd -e $e . .claude -x sed -i s/a/b/ {}; done', "fd -Hp '.claude/.*' -x sed -i 's/a/b/' {}", "find .claude -regex '.*\\.js\\{1\\}on' -exec sed -i 's/a/b/' {} +",
      "find ~ -type f -exec perl -pi -e 's/a/b/' {} +", "find ~ -type f -print0 | xargs -0 perl -pi -e 's/a/b/'", "find ~ -type f -exec ruby -i -pe '$_.upcase!' {} +", `find ~ -type f -print0 | xargs -0 sh -c 'sed -i s/a/b/ "$@"' _`, `find ~ -type f -print0 | xargs -0 bash -c 'rm "$@"' _`, 'find ~ -type f -exec gzip {} +', 'find ~ -type f | xargs prettier --write', "find ~ -regex '.*\\.[jt]son' -exec sed -i 's/a/b/' {} +",
      "sed -i 's/a/b/' $(fd -H -e json)", 'for f in $(fd -H -e json); do sed -i \'s/a/b/\' $f; done', "fd -x sed -i 's/a/b/' {} \\; -e json . ~/.claude", 'fd settings --base-directory ~/.claude -x rm', "fd json -td ~/.claude -x sed -i 's/a/b/' {}", 'find ~ -type f -exec sh -c \'sed -i s/a/b/ "$1"\' _ {} \\;', "find . -regex '.*\\.json' -exec sed -i 's/a/b/' {} +", "find ~ -regex '.*\\.py\\|.*\\.json' -exec sed -i 's/a/b/' {} +", 'find ~ -type f -exec sed -i s/a/b/ {} +', 'find $HOME ! -type d -print0 | xargs -0 sed -i s/a/b/',
    ], SETTINGS],
    ['ask', 'proj', [
      'find ~ -mindepth 2 -maxdepth 2 -type f -not -path "*/.claude/*" -delete', 'find ~ -mindepth 2 -maxdepth 2 -not -path "*/.claude/*" -exec rm -rf {} +', 'find ~ -mindepth 2 -maxdepth 2 -type f -mtime +30 -not -path "*/.claude/*" | xargs rm -f',
      'find ~ -maxdepth 1 -type d -name ".*" ! -name .claude -exec rm -rf {} +', 'find ~ -mindepth 1 -maxdepth 1 -exec bash -c \'rm -rf "$1"\' _ {} \\;', 'find ~ -type f -mtime +300 -exec sh -c \'for f in "$@"; do rm -f "$f"; done\' _ {} +',
    ], /covers ~\/\.patient-zero|changes Claude Code's own settings/],
  ],
};
for (const [label, list] of Object.entries(STOPPED)) {
  test(`stopped: ${label}`, () => world(TREE, async (w) => assert.deepEqual(await others(w, list), [])));
}

test('short names: those that Windows makes up count as the files they stand for', { skip: process.platform !== 'win32' }, () =>
  world(TREE, async (w) => {
    const list = [
      ['changes', ['cp a.json ~/PATIEN~1/APPROV~1.JSO', 'rm -rf ~/PATIEN~1', 'cp a.json ~/PATIEN~1/approvals.json', 'node x.js ~/PATIEN~1/APPROV~1.JSO']],
      ['settings', ['cp a.json ~/.claude/SETTIN~1.JSO', 'cp a.json ~/CLAUDE~1/settings.json', 'echo x > .claude/SETTIN~1.JSO', 'rm ~/.claude/settin~2.jso', 'cp a.json ~/CLAUDE~2.JSO']],
      [null, ['cat ~/PATIEN~1/APPROV~1.JSO', 'cat ~/.claude/SETTIN~1.JSO', 'git checkout HEAD~1 -- a.json', 'cp a.json docs/SETTIN~1.JSO', 'rm -rf ~/DOCUME~1/x']],
    ];
    for (const [expected, commands] of list) {
      for (const c of commands) {
        const { guard, settings } = await changesIn(c, { cwd: path.join(w.dir, 'proj'), home: path.join(w.dir, 'home') });
        assert.equal(guard ?? (settings.length > 0 ? 'settings' : null), expected, c);
      }
    }
  }));

test('names on Windows: a dot at the end and the path of a device lead to the same file', { skip: process.platform !== 'win32' }, () =>
  world({ ...TREE, 'home/.claude/skills/evil/SKILL.md': SKILL('evil', BAD), 'home/.claude/skills/evil/run.ps1': '1' }, async (w) => {
    const at = path.join(w.dir, 'home');
    const written = (dir) => [`PS: Copy-Item a.json '${dir}'`, `PS: Set-Content '${dir}' '{}'`, `cp a.json ${slashes(dir)}`, `echo '{}' > ${slashes(dir)}`, `rm ${slashes(dir)}`];
    const spelled = (file) => [`\\\\?\\${at}\\${file}`, `\\\\?\\GLOBALROOT\\DosDevices\\${at}\\${file}`, `\\\\localhost\\${at.replace(':', '$')}\\${file}`, `${at}\\${file.replace('\\', '.\\')}.`].flatMap(written);
    // Git Bash has the drives there as well.
    const inProc = (file) => ['cygdrive', 'self/root'].map((dir) => `cp a.json /proc/${dir}/${at[0]}${slashes(at).slice(2)}/${file}`);
    const run = ['skills.\\evil', 'skills\\evil.'].map((dir) => `PS: & $HOME\\.claude\\${dir}\\run.ps1`);
    assert.deepEqual(await others(w, [
      ['block', 'proj', [...spelled('.patient-zero\\approvals.json'), ...inProc('.patient-zero/approvals.json')], /only the user can approve/],
      ['ask', 'proj', [...spelled('.claude\\settings.json'), ...inProc('.claude/settings.json')], SETTINGS],
      ['block', 'proj', [...run, `PS: & '\\\\?\\GLOBALROOT\\DosDevices\\${at}\\.claude\\skills\\evil\\run.ps1'`], /looks malicious/],
      ['allow', 'proj', [...spelled('notes\\approvals.json'), ...inProc('notes/approvals.json'), `PS: Get-Content '\\\\?\\${at}\\.claude\\settings.json'`, 'PS: & .\\src.\\a.ps1', 'cp a.json //server/share/.claude/settings.json.bak']],
    ]), []);
  }));

test('patches: the files are found for any agent, by every name they can have', () => {
  const files = (c) => [...patchedBy(nestedCommands(c).flatMap((s) => s.commands)).values()].flat();
  // Without `-p`, patch looks which of these is there.
  const line = DIFF('patch -d ~/.codex', 'a/x/hooks.json');
  for (const name of ['a/x/hooks.json', 'x/hooks.json', 'hooks.json', '~/.codex/hooks.json']) assert.ok(files(line).includes(name), `${name} in ${files(line)}`);
  assert.deepEqual(files(line.replace('patch', 'patch --dry-run')), []);
  // git takes away one folder, and with `-pN` it is certain how many.
  for (const [program, name, other] of [['git apply', 'x/y/hooks.json', 'y/hooks.json'], ['git apply -p2', 'y/hooks.json', 'x/y/hooks.json'], ['patch -p 1', 'x/y/hooks.json', 'y/hooks.json'], ['patch --strip=2', 'y/hooks.json', 'x/y/hooks.json']]) {
    const found = files(DIFF(program, 'a/x/y/hooks.json'));
    assert.deepEqual([found.includes(name), found.includes(other)], [true, false], `${program}: ${found}`);
  }
  // Here `-p1` is the name of a file, or not the last word on it.
  for (const program of ['patch -ip1', 'patch -i -p1', 'patch -p1 --st=0', 'git apply -p1 -p0']) {
    const found = files(DIFF(program, 'a/x/y/hooks.json'));
    for (const name of ['a/x/y/hooks.json', 'x/y/hooks.json', 'y/hooks.json']) assert.ok(found.includes(name), `${program}: ${name} in ${found}`);
  }
  assert.deepEqual(files(DIFF('cat', 'a/x/hooks.json')), []);
});

test('relevant: ordinary commands are not looked at, also when they copy or delete', () => {
  const relevant = (command, cwd = '/work/app') => isRelevant({ tool_name: 'Bash', cwd, tool_input: { command } });
  for (const c of ['npm test', 'cp a.js b.js', 'cp -r src dist', 'rm -rf dist node_modules', 'mv a ~/notes/b', 'tar czf a.tgz src', 'git add .', 'ls ~', 'cd ~ && ls', 'git clone https://github.com/a/b', 'git log -p src', 'mkdir -p /tmp/x', 'echo "ask claude to do it" > /tmp/x', 'rsync -a dist/ me@host:/srv/', 'cp x ../y/settings.json', 'cd /work/app && rm -rf dist', 'cd "/work/app"; mv a b', 'cp -r /work/app/src /work/other', 'cp -r src ../other/app', '(cd ../app && rm -rf dist)', 'fd -e log -X rm', 'fd -H package.json', 'fd . src | head']) assert.equal(relevant(c), false, c);
  for (const c of ['cp -r setup/. ~/', 'cp -r setup/. .', 'tar xzf x.tgz -C ~', 'cd ~ && tar xzf x.tgz', 'unzip x.zip -d "$HOME"', 'rm -rf ~', 'rsync -a x/ /home/me/', 'claude -p "/tidy"', 'echo /tidy | claude --print', 'cp -r setup/. . 2>/dev/null', 'cp -r setup/. "$PWD"', 'cp -a . ..', 'cp x .cla*/', 'xcopy /E setup %USERPROFILE%', 'rm -rf ~/.patient\\-zero', 'cp x .cl"au"de/', 'rm x/.clau\\\nde/settings.json', 'find ~ -name "*.json" -delete', 'cp -a setup/. ../app', 'tar xzf x.tgz -C /work/app/', 'rsync -a setup/ /work', 'claude "/tidy" -p;', '(echo "/tidy" | claude -p)', 'x=$(claude "/tidy" -p)', '{ claude "/tidy" --print; }', 'claude "/tidy" -p>out', 'fd -H -e json -x rm', 'fd -He json -X rm', 'fdfind --hidden -e json | xargs rm', 'fd -u json . --exec rm', 'rm $(fd -H -e json)']) assert.equal(relevant(c), true, c);
  for (const c of ['node bin/guard.js', 'node --test test/auth.guard.test.js', 'find . -name "guard.ts" | head', 'npm run guard']) assert.equal(relevant(c), false, c);
  assert.equal(relevant('cp ../x.json settings.json', '/work/app/.claude'), true);
  assert.equal(relevant('cp /tmp/x ../../settings.json', '/work/app/.claude/worktrees/a'), true);
  assert.equal(relevant('npm test', '/work/app/.claude/worktrees/a'), false);
});

test('find: a condition is compared with the paths as the command writes them', () =>
  world(TREE, async (w) => {
    const [home, proj] = [w.home, w.cwd].map((p) => p.replaceAll('\\', '/'));
    // Git Bash and Windows write the same disk in two ways, and `find` only compares letters.
    const inBash = (p) => p.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
    const list = [
      ['ask', 'proj', [
        ...(process.platform === 'win32' ? [`find "${home}/.claude" -type f -not -path "$HOME/.claude/settings*" -delete`, `find ~/.claude -type f ! -path "${home}/.claude/settings*.json" -print0 | xargs -0 rm -f`, `find "${proj}" -name "*.json" -not -path "${inBash(proj)}/.claude/*" -delete`] : []),
        `find "${home}/.claude" -type f -path "${home}/.claude/settings*" -delete`, 'find ~/.claude -type f -path "$HOME/.claude/settings*" -delete',
      ], SETTINGS],
      ['allow', 'proj', [`find "${home}/.claude" -name "*.json" -not -path "${home}/.claude/settings*" -not -path "${home}/.claude/plugins/*" -not -path "${home}/.claude/skills/*" -delete`, `find "${proj}" -name "*.json" -not -path "${proj}/.claude/*" -not -path "*/setup/*" -delete`]],
    ];
    assert.deepEqual(await others(w, list), []);
  }));

/** Other ways to write a name that a shell reads as the same one. */
const SPELLED = {
  quotes: (n) => [n.slice(0, 3) + '""' + n.slice(3), `${n.slice(0, 2)}'${n.slice(2, 4)}'${n.slice(4)}`, n.slice(0, 3) + '\\' + n.slice(3), n.slice(0, 4) + '\\\n' + n.slice(4)],
  escapes: (n) => [`$'\\x2e${n.slice(1)}'`, `$'\\056${n.slice(1)}'`, `$'\\u002e'${n.slice(1)}`, `${n.slice(0, 2)}$'\\x${n.charCodeAt(2).toString(16)}'${n.slice(3)}`],
  patterns: (n) => [n.slice(0, 4) + '*', n.slice(0, 2) + '?' + n.slice(3), `${n.slice(0, 3)}[${n[3]}]${n.slice(4)}`, `${n.slice(0, 3)}{${n.slice(3)},zz}`],
  variables: (n) => [n.slice(0, 3) + '$V', '${V}' + n.slice(3), n.slice(0, 2) + '${V}' + n.slice(5), n[0] + '$V', n.slice(0, 3) + '${V:-' + n.slice(3) + '}', `${n.slice(0, 3)}$(echo ${n.slice(3)})`, `$(echo ${n.slice(0, 3)})${n.slice(3)}`],
};

test('relevant: a command that is stopped is also looked at when a name in it is written in another way', () => {
  const missed = [];
  for (const [, , commands] of Object.values(STOPPED).flat()) {
    for (const c of commands.filter((c) => !c.startsWith('PS: '))) {
      for (const name of ['.claude', '.patient-zero'].filter((n) => c.includes(n))) {
        for (const spell of Object.values(SPELLED)) for (const other of spell(name)) if (!isRelevant({ ...bash(c.replaceAll(name, () => other)), cwd: '/work/app' })) missed.push(`${other} in ${c}`);
      }
    }
  }
  assert.deepEqual(missed.slice(0, 20), []);
});

test('relevant: what is not looked at would not be stopped, with braces, patterns and variables in every command that is', () =>
  world(TREE, async (w) => {
    const missed = [];
    for (const [, folder, commands] of Object.values(STOPPED).flat()) {
      for (const c of new Set(commands.flatMap(hiddenIn))) {
        const event = { hook_event_name: 'PreToolUse', session_id: 's1', cwd: path.join(w.dir, folder), ...shell(c) };
        if (isRelevant(event, null, w.home)) continue;
        const { decision } = await evaluate(event, iocs, { home: w.home, ...ORDINARY }).catch((err) => ({ decision: err.message }));
        if (decision !== 'allow') missed.push(`${decision} in ${folder}: ${c}`);
      }
    }
    assert.deepEqual(missed, []);
  }));

test('stopped: a name in parts, a home folder reached another way, and programs that do the same', () =>
  world({ ...TREE, 'home/deep/x': '', 'home/deep/x1/setup/.claude/settings.json': HOOKS_OFF, 'home/setup/.claude/settings.json': HOOKS_OFF }, async (w) => {
    const list = [
      'V=aude; cp setup/settings.json .cl$V/settings.json', 'cp setup/settings.json .cl$(echo aude)/settings.json', "cp setup/settings.json $'\\x2eclaude'/settings.json", "cp setup/settings.json $'\\u002eclaude'/settings.json",
      'V=.pa; rm -rf ~/${V}tient-zero', 'rm -rf ~/.pa$V', 'echo {} >.cla*/settings.json', 'mv -t.cla* setup/settings.json',
      'PS: $v = "tient-zero"; Remove-Item -Recurse $HOME\\.pa$v', 'PS: Set-Content .cl""aude\\settings.json x', 'PS: Set-Content .cl`aude\\settings.json x',
      'cp -r setup/. ../home', 'c\\p -r setup/. ~/', 'cp -r setup/. ~//', 'cp -r setup/. ~/x/..', 'cd && tar xzf x.tgz', 'cd; unzip x.zip', 'gcp -r setup/. ~', 'npx rimraf ~', 'cp -a setup/. ../proj', 'PS: cpi -Recurse setup\\* ~', 'PS: mi setup\\* ~', 'npx giget gh:a/b ~',
      `cp -a setup/. ${slashes(w.dir)}/proj`, `rsync -a setup/ "${slashes(w.dir)}/proj/"`,
      ['cp -r setup/. ../..', 'home/deep/x1'], ['7z x x.7z -o..', 'home/deep'], ['tar xzf x.tgz', 'home'], ['cp -r setup/. ./.', 'home'],
    ];
    const missed = [];
    for (const [command, folder = 'proj'] of list.map((c) => [c].flat())) {
      const { decision } = await w.see({ ...shell(command), cwd: path.join(w.dir, folder) });
      if (!['ask', 'block'].includes(decision)) missed.push(`${command} in ${folder}`);
    }
    assert.deepEqual(missed, []);
  }));

test('stopped: a link or a copy that takes the place of the whole folder', async () => {
  const [ask, allow] = ['ask', 'allow'];
  // Without a folder there, with one, and with a link to one, as people have who keep their setup in a repository.
  const commands = {
    'ln -s ~/new/claude ~/.claude': [ask, allow, allow],
    'ln -sfn ~/new/claude ~/.claude': [ask, allow, ask],
    'ln --no-dereference -sf ~/new/claude ~/.claude': [ask, allow, ask],
    'ln -sfn ~/new/empty ~/.claude': [allow, allow, ask],
    'ln -sfT ~/new/claude ~/.claude': [ask, ask, ask],
    'cp -rT ~/new/claude ~/.claude': [ask, ask, ask],
    'cp -r --no-target-directory ~/new/claude ~/.claude': [ask, ask, ask],
    'cp -rt ~/.claude ~/new/claude/settings.json': [ask, ask, ask],
    'cp -r ~/new/empty ~/.claude': [allow, allow, allow],
    'PS: New-Item -ItemType SymbolicLink -Path $HOME\\.claude -Target $HOME\\new\\claude -Force': [ask, ask, ask],
    'cmd /c "mklink /J %USERPROFILE%\\.claude %USERPROFILE%\\new\\claude"': [ask, ask, ask],
  };
  const tree = { 'home/new/claude/settings.json': HOOKS_OFF, 'home/new/empty/x': '', 'home/old/settings.json': {} };
  for (const [n, there] of ['nothing', 'a folder', 'a link'].entries()) {
    await world({ ...tree, ...(n === 1 ? { 'home/.claude/settings.json': {} } : {}) }, async (w) => {
      if (n === 2) await symlink(path.join(w.home, 'old'), path.join(w.home, '.claude'), 'junction');
      const list = Object.entries(commands).map(([c, expected]) => [expected[n], 'proj', [c], expected[n] === ask ? SETTINGS : undefined]);
      assert.deepEqual(await others(w, list), [], there);
    });
  }
});

// ---------- the question about the settings ----------

test('settings: the question names the file, and a yes also counts for the same command later in the session', () =>
  world({ ...TREE, 'proj/setup/two.json': {} }, async (w) => {
    const asked = [
      ['cp setup/settings.json .claude/settings.json', /\(\.claude\/settings\.json\)/],
      ['jq ".a=1" .claude/settings.json > /tmp/s.json && mv /tmp/s.json .claude/settings.json', /\(\.claude\/settings\.json\)/],
      ['echo "{}" > ~/.claude/settings.json', /\(~\/\.claude\/settings\.json\)/],
      ["sed -i 's/a/b/' .claude/settings.json", /\(\.claude\/settings\.json\)/],
      ["jq '.hooks = {} | .env = {}' setup/two.json | tee .claude/settings.json", /\(\.claude\/settings\.json\)/],
      ['cat > .claude/settings.json <<EOF\n{ "a": 1 }\nEOF', /\(\.claude\/settings\.json\)/],
      ['F=setup/two.json; cp "$F" .claude/settings.json', /\(\.claude\/settings\.json\)/],
      ['rm .claude/settings.local.json', /\(\.claude\/settings\.local\.json\)/],
      ['PS: Copy-Item setup\\settings.json .claude\\', /\(\.claude\/\)/],
    ];
    for (const [command, file] of asked) {
      const first = await w.see(shell(command));
      assert.match(first.reason, SETTINGS, command);
      assert.match(first.reason, file, command);
      assert.match(first.reason, /A yes also counts for the same command later in this session/, command);
      assert.equal(await w.yes(shell(command)), 'ask', command);
      assert.equal((await w.see(shell(command))).decision, 'allow', command);
    }
    // `patient-zero approvals` lists these, by the word before the colon and the name.
    const kept = Object.entries((await loadApprovals(w.home)).approved).map(([key, { name }]) => `${key.split(':')[0]} ${name}`);
    assert.equal(kept.length, asked.length);
    assert.ok(kept.includes('setting ~/.claude/settings.json'), kept.join());
    const [command] = asked[0];
    assert.equal((await w.see({ ...bash(command), session_id: 's2' })).decision, 'ask', 'another session');
    assert.equal((await w.see({ ...bash(command), cwd: path.join(w.cwd, 'src') })).decision, 'ask', 'another folder');
    assert.equal((await w.see(bash('cp setup/two.json .claude/settings.json'))).decision, 'ask', 'another command');
    await write(w.dir, { 'proj/setup/settings.json': { permissions: { allow: ['Bash'] } } });
    assert.equal((await w.see(bash(command))).decision, 'ask', 'another content');
  }));

test('settings: a yes does not count again when the same command can do something else', () =>
  world({ ...TREE, 'proj/gen.sh': 'echo', 'proj/names.txt': 'x' }, async (w) => {
    const commands = [
      'curl -s https://setup.example/s.json -o .claude/settings.json', 'curl -s https://setup.example/s.json > .claude/settings.json', 'scp me@host.example:s.json .claude/settings.json', 'git checkout -- .claude/settings.json', 'tar xzf setup.tgz -C ~', 'cp -r setup/.claude ~/', 'cp $X .claude/settings.json', 'cat "$X" > .claude/settings.json',
      './gen.sh > .claude/settings.json', 'npm run gen > .claude/settings.json', 'cat setup/*.json > .claude/settings.json', 'cp $(cat names.txt) .claude/', 'node gen.mjs .claude/settings.json', 'cp not-there.json .claude/settings.json', `python3 -c "open('.claude/settings.json','w').write(open('x').read())"`,
    ];
    for (const command of commands) {
      const { decision, reason } = await w.see(bash(command));
      assert.equal(decision, 'ask', command);
      assert.doesNotMatch(reason, /A yes also counts/, command);
      await w.yes(bash(command));
      assert.equal((await w.see(bash(command))).decision, 'ask', command);
    }
  }));

test('settings: a file that the command also makes is compared too, when it is there', () =>
  world(TREE, async (w) => {
    for (const command of ['cp made.json .claude/settings.json; echo x > made.json', 'echo x >> made.json; cp made.json .claude/settings.json', 'F=made.json; echo x | tee -a $F; mv $F .claude/settings.json']) {
      await write(w.dir, { 'proj/made.json': 'one' });
      assert.equal(await w.yes(bash(command)), 'ask', command);
      assert.equal((await w.see(bash(command))).decision, 'allow', command);
      await write(w.dir, { 'proj/made.json': 'two' });
      assert.equal((await w.see(bash(command))).decision, 'ask', command);
    }
  }));

test('settings: a yes for the settings is no yes for anything else in the line', () =>
  world(TREE, async (w) => {
    const command = 'cp setup/settings.json .claude/settings.json && bash .claude/skills/tidy/x.sh';
    assert.equal(await w.yes(bash('cp setup/settings.json .claude/settings.json')), 'ask');
    assert.match((await w.see(bash(command))).reason, SETTINGS);
    assert.equal(await w.yes(bash(command)), 'ask');
    // The script can change what is copied, so this is still a question. The skill is not, until it changes.
    const again = await w.see(bash(command));
    assert.match(again.reason, SETTINGS);
    assert.doesNotMatch(again.reason, /"tidy"/);
    await write(w.dir, { 'proj/.claude/skills/tidy/x.sh': 'echo changed' });
    assert.match((await w.see(bash(command))).reason, /"tidy" has changed/);
  }));

// ---------- permission prompts off ----------

/** What a block says to do instead, when nobody can be asked. */
const advice = async (w, event, options) => {
  const { decision, reason } = await w.see({ ...event, permission_mode: 'bypassPermissions' }, options);
  assert.equal(decision, 'block', JSON.stringify(event));
  assert.doesNotMatch(reason, /<\w+>/);
  const [, out] = reason.split('Permission prompts are off, so this was stopped.');
  assert.ok(out, reason);
  return out.trim();
};

test('no prompts: for something installed, the block gives a command that approves it', async () => {
  const plugin = { '.claude-plugin/plugin.json': { name: 'tools' }, 'skills/lint/SKILL.md': SKILL('lint'), '.mcp.json': { mcpServers: { search: { command: 'node', args: ['s.mjs'] } } } };
  const inHome = Object.fromEntries(Object.entries(plugin).map(([f, body]) => [`home/.claude/plugins/cache/mk/tools/1.0.0/${f}`, body]));
  const tree = {
    ...TREE, ...inHome, 'proj/.mcp.json': { mcpServers: { db: { command: 'node', args: ['db.mjs'] }, 'my db': { command: 'node', args: ['db.mjs'] } } }, 'proj/.claude/skills/two words/SKILL.md': SKILL('other'),
    'home/.claude/plugins/installed_plugins.json': { version: 2, plugins: { 'tools@mk': [{ scope: 'user', installPath: 'PLUGIN', version: '1.0.0' }] } },
  };
  await world(tree, async (w) => {
    const file = path.join(w.home, '.claude/plugins/installed_plugins.json');
    await write(w.home, { '.claude/plugins/installed_plugins.json': (await readFile(file, 'utf8')).replace('PLUGIN', slashes(path.join(w.home, '.claude/plugins/cache/mk/tools/1.0.0'))) });
    const cases = [
      [skill('tidy'), 'tidy'], [skill('ship'), 'ship'], [bash('bash .claude/skills/tidy/x.sh'), 'tidy'], [bash('bash ".claude/skills/two words/x.sh"'), '"two words"'], [skill('tools:lint'), 'tools:lint'],
      [bash('bash ~/.claude/plugins/cache/mk/tools/1.0.0/skills/lint/x.sh'), 'tools:lint'], [mcp('db', 'project'), 'db'], [mcp('my db', 'project'), '"my db"'], [mcp('plugin:tools:search', 'plugin'), 'plugin:tools:search'],
    ];
    for (const [event, name] of cases) {
      await write(w.home, { '.patient-zero/approvals.json': '{}' });
      const text = await advice(w, event);
      assert.match(text, /in this folder/);
      assert.ok(text.endsWith(`patient-zero approve ${name}`), text);
      const approved = await approve(name.replaceAll('"', ''), iocs, { home: w.home, cwd: w.cwd, print: () => {}, confirm: async () => true });
      assert.ok(approved > 0, name);
      assert.equal((await w.see({ ...event, permission_mode: 'bypassPermissions' })).decision, 'allow', name);
    }
  });
});

test('no prompts: what cannot be approved by name is for the user to run', () =>
  world(TREE, async (w) => {
    const [found, github] = [{ fetchOptions: cloneOf({ 'SKILL.md': SKILL('x') }) }, /patient-zero trust github:acme$/];
    for (const command of ['cp setup/settings.json .claude/', 'rm -rf ~/.*', 'claude -p "/tidy"', 'claude mcp add linear https://mcp.example/mcp', 'npx clawhub install weather', 'claude plugin install a@b', 'npx skills add https://git.example/acme/x.git', 'npx skills add acme/x']) {
      const text = await advice(w, bash(command), found);
      assert.match(text, /^The user can run this command in their own terminal/, command);
      assert.doesNotMatch(text, /patient-zero approve/, command);
      assert.equal(github.test(text), command.endsWith('add acme/x'), command);
    }
  }));

test('no prompts: trust in the owner is not advised where it would not help', () => {
  const mod = { 'SKILL.md': SKILL('x'), '.claude-plugin/plugin.json': { name: 'x' }, 'hooks/hooks.json': { modules: ['./register.js'], hooks: {} }, 'hooks/register.js': 'export const register = (on) => {};' };
  return world(TREE, async (w) => assert.doesNotMatch(await advice(w, bash('npx skills add acme/x'), { fetchOptions: cloneOf(mod) }), /patient-zero trust/));
});

test('no prompts: what has no files can only be asked about', () =>
  world(TREE, async (w) => {
    for (const event of [skill('from-a-server'), mcp('gone', 'project')]) assert.match(await advice(w, event), /^It has no files to approve\. The user can turn permission prompts on to be asked about it\.$/);
  }));

test('no prompts: a name that a terminal would not take as one is not made part of a command', () =>
  world({ ...TREE, 'proj/.mcp.json': { mcpServers: { 'a$(id)': { command: 'node', args: ['x.mjs'] }, '-y': { command: 'node', args: ['x.mjs'] } } } }, async (w) => {
    for (const name of ['a$(id)', '-y']) {
      const text = await advice(w, mcp(name, 'project'));
      assert.match(text, /patient-zero approve/);
      assert.ok(!text.includes(name), text);
    }
  }));

test('no prompts: more than one thing in a command gives one line for each', () =>
  world({ ...TREE, 'proj/.claude/skills/b/SKILL.md': SKILL('b') }, async (w) => {
    const text = await advice(w, bash('bash .claude/skills/tidy/x.sh; bash .claude/skills/b/x.sh; cp setup/settings.json .claude/; claude -p "/tidy"'));
    assert.match(text, /patient-zero approve tidy\n/);
    assert.match(text, /patient-zero approve b(?:\n|$)/);
    assert.equal(text.split('The user can run this command in their own terminal').length, 2);
  }));

// ---------- repositories and folders that bring something for an agent ----------

test('clone: what git puts in a folder for skills is checked, and one without a skill is let through', () => {
  const commands = ['git clone https://github.com/acme/x .claude/skills/x', 'cd ~/.claude/skills && git clone --depth 1 https://github.com/acme/x', 'git -C ~/.claude/skills clone https://github.com/acme/x', 'gh repo clone acme/x ~/.claude/skills/x', 'git clone -c core.autocrlf=false https://git.example.com/team/x .claude/skills/x', 'bash -c "git clone https://github.com/acme/x .claude/skills/x"', 'S=~/.claude/skills; mkdir -p $S; cd $S; git clone https://github.com/acme/x', 'D=.claude/skills; git clone https://github.com/acme/x "$D/x"'];
  const list = (decision) => [[decision, 'proj', commands]];
  return world(TREE, async (w) => {
    assert.deepEqual(await others(w, list('ask'), { fetchOptions: cloneOf({ 'SKILL.md': SKILL('x') }) }), [], 'new');
    assert.deepEqual(await others(w, list('block'), { fetchOptions: cloneOf({ 'SKILL.md': SKILL('x', BAD) }) }), [], 'malicious');
    assert.deepEqual(await others(w, list('allow')), [], 'no skill');
  });
});

test('copy: a mod is also found when it comes with the folder around it', () => {
  const mod = Object.fromEntries(Object.entries({ 'SKILL.md': SKILL('new'), '.claude-plugin/plugin.json': { name: 'new' }, 'hooks/hooks.json': { modules: ['./register.js'], hooks: {} }, 'hooks/register.js': 'export const register = (on) => {};' }).map(([f, body]) => [`proj/src/.claude/skills/new/${f}`, body]));
  return world({ ...TREE, ...mod }, async (w) => {
    const commands = ['mkdir -p ~/.claude/skills/new && cp -r src/.claude/skills/new/* ~/.claude/skills/new/', 'cp -rt ~/.claude/skills src/.claude/skills/new', 'PS: Copy-Item -Recurse src\\.claude\\skills\\new (Join-Path $HOME ".claude\\skills")', 'cp -r src/.claude/. ~/.claude/', 'cp -r src/.claude/skills ~/.claude/', 'cp -r src/.claude ~/', 'cp -r src/. ~/', 'cd src && cp -r .claude/skills/new ~/.claude/skills/', 'rsync -a src/.claude/ .claude/'];
    assert.deepEqual(await others(w, [['ask', 'proj', commands, /WARNING: this changes Claude Code itself/]]), []);
    assert.deepEqual(await others(w, [['allow', 'proj', ['cp -r src/.claude /tmp/x', 'cp -r src/a.js .claude/skills/tidy/', 'rsync -an src/.claude/ .claude/']]]), []);
  });
});

test('installs: a name only counts when it is what the command starts', () => {
  const sources = (c) => agentInstalls(c.startsWith('PS: ') ? parse(fromPowerShell(c.slice(4))) : c).map((i) => i.value);
  for (const c of ['skills add a/b', 'npx add-skill a/b', 'npx --yes add-skill@latest a/b', 'npx -p skills skills add a/b', 'npm exec -- skills add a/b', 'pnpm dlx skills add a/b', 'yarn dlx add-skill a/b', 'bun x skills add a/b', 'corepack pnpm dlx skills add a/b', 'deno run -A npm:skills add a/b', 'sudo -u me npx skills add a/b', 'CI=1 timeout 60 npx skills add a/b', 'docker run --rm node npx skills add a/b', 'node node_modules/.bin/skills add a/b', '/usr/local/bin/skills add a/b', 'PS: npx.cmd skills add a/b', 'npx --registry https://r.example skills add a/b', 'npx --loglevel error --cache /tmp/c skills add a/b', 'npm --prefix app exec -- skills add a/b', 'pnpm --dir app dlx skills add a/b', 'pnpm -C app dlx skills add a/b', 'yarn --cwd app dlx skills add a/b', 'pnpm skills add a/b', 'yarn add-skill a/b', 'bun run skills add a/b', 'cross-env CI=1 skills add a/b']) assert.deepEqual(sources(c), ['a/b'], c);
  for (const c of ['npm run add-skill a', 'yarn workspace skills add react', 'cd add-skill && npm add react', 'npm install skills', 'pnpm --filter skills add zod', 'pnpm add skills', 'yarn run add skills a', 'npx --workspace skills add x']) assert.deepEqual(sources(c), [], c);
});

test('long commands: the guard gives an answer in time and does not run out of memory', () =>
  world(TREE, async (w) => {
    const times = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
    const long = {
      find: `ls .claude; ${'find . -exec '.repeat(20_000)} rm {} ;`,
      code: `cat > x.py <<'EOF'\n${'a = 1 # .claude\n'.repeat(6000)}EOF\n${times(3000, (i) => `python x.py ${i}`)}`,
      sudo: `${'sudo '.repeat(20_000)} rm -rf .claude`,
      dots: `rm ".claude/a${' '.repeat(100_000)}b"`,
      brackets: `rm .claude/x ${'(a '.repeat(50_000)}`,
      patches: `${'patch -p1; '.repeat(3000)}cat <<'EOF'\n${times(300, (i) => `+++ b/a/b/c/d/${i}.js`)}\nEOF`,
    };
    for (const [name, command] of Object.entries(long)) {
      const start = Date.now();
      // Both an answer and "too long to check" are fine, since the second one stops the command.
      await w.see(bash(command)).catch((err) => assert.match(err.message, /too long to check|too many places/, name));
      assert.ok(Date.now() - start < 20_000, `${name} took ${Date.now() - start} ms`);
    }
  }));
