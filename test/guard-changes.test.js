import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { isRelevant } from '../src/guard-run.js';
import { agentInstalls } from '../src/shell-commands.js';
import { fromPowerShell, parse } from '../src/shell-syntax.js';
import { BAD, bash, powershell, SKILL, world, write } from './fixtures/guard-world.js';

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
      const event = c.startsWith('PS: ') ? powershell(c.slice(4)) : bash(c);
      const { decision, reason = '' } = await w.see({ ...event, cwd: path.join(w.dir, folder) }, options).catch((err) => ({ decision: err.message }));
      if (decision !== expected || !why.test(reason)) out.push(`${decision}, not ${expected}, in ${folder}: ${c}\n    ${reason.split('\n')[0].slice(0, 120)}`);
    }
  }
  return out;
}

const COMMIT = (body) => `git add -A && git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`;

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
  'reading the settings': [
    ['allow', 'proj', [
      'git diff .claude/settings.json', 'git log -- .claude/settings.json', 'git log --oneline -5 -- .claude/settings.json', 'git status --short .claude/settings.json', 'git show HEAD:.claude/settings.json', 'git blame .claude/settings.json', 'git add .claude/settings.json', 'git add .claude/settings.json && git commit -m "Allow npm test"', 'git rm --cached .claude/settings.local.json', 'git check-ignore -v .claude/settings.local.json',
      "sed -n '1,40p' .claude/settings.json", 'test -f .claude/settings.json && echo yes', '[ -f .claude/settings.json ] || echo no', 'cat ~/.claude/settings.json 2>/dev/null || echo "no settings"', 'cat .claude/settings.json | python3 -m json.tool', 'python3 -m json.tool .claude/settings.json', 'cat .claude/settings.json', 'cat .claude/settings.json | jq .hooks', 'jq . .claude/settings.json', 'jq . .claude/settings.json > /tmp/s.json', "jq -r '.projects | keys[]' ~/.claude.json | sort", 'ls -la ~/.claude/settings.json; echo done', 'wc -l .claude/settings.json | sort', 'head -20 < .claude/settings.json', 'diff ~/.claude/settings.json .claude/settings.json', 'rg hooks .claude/settings.json', "grep -c '\"allow\"' .claude/settings.json || true", 'sha256sum ~/.claude/settings.json', 'S=.claude/settings.json; jq . "$S"', 'for f in .claude/*.json; do echo "== $f"; jq -c keys "$f"; done', 'ls .claude/*.json | xargs wc -c', 'find .claude -name "*.json" -exec grep -l hooks {} +',
      `python3 -c "import json; print(json.load(open('.claude/settings.json')).get('permissions'))"`, `node -p "require('./.claude/settings.json').permissions"`, `node -e "console.log(JSON.parse(require('fs').readFileSync('.claude/settings.json', 'utf8')).hooks)"`, "python3 - <<'EOF'\nimport json\nwith open('.claude/settings.json') as f:\n    print(json.load(f)['hooks'])\nEOF",
      'PS: Get-Content .claude\\settings.json | ConvertFrom-Json', 'PS: Test-Path .claude\\settings.json', 'PS: $s = Get-Content .claude\\settings.json -Raw | ConvertFrom-Json; $s.permissions.allow', 'PS: (Get-Content $env:USERPROFILE\\.claude.json -Raw | ConvertFrom-Json).mcpServers',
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
  'names that look like an install or another Claude': [
    ['allow', 'skills', ['git clone https://github.com/expressjs/express /tmp/express', 'cd /tmp && git clone --depth 1 https://github.com/expressjs/express', 'git clone git@github.com:acme/shop.git ../shop2', 'git clone https://git.example.com/team/app', 'cp README.md /tmp/']],
    ['allow', 'proj', [
      'git clone https://github.com/acme/icons src/skills/icons', 'git clone https://github.com/expressjs/express', 'git checkout -b add-skill origin/main', 'git diff add-skill main', 'git merge add-skill --no-ff -m "Merge add-skill"', 'git rebase add-skill feature', 'git log add-skill main --oneline', 'git branch -m add-skill add-skills', 'git worktree add ../add-skill add-skill', 'git stash push -m add-skill src/a.js', 'grep -rn add-skill src/', 'gh pr list --head add-skill --json number', 'npm run generate add-skill Button', 'python manage.py skills use react', 'hygen skills add new', 'echo npx skills add a/b', 'grep -rn claude plugin install docs',
      'claude -p "summarise /etc/hosts"', 'claude -p "fix the lint errors in /home/me/app"', 'claude --print "what does src/a.js do"', 'claude -p "fix it" --add-dir /srv', 'cat log.txt | claude -p "explain this error"', 'git log --author claude -p /src/a.js', 'docker run --rm claude -p 8080:80 /bin/sh', 'git commit -m "docs: explain claude -p with /review"', 'echo "claude -p \\"/ship\\"" >> README.md', 'grep -rn "claude -p" docs /tmp/notes', 'claude --version',
    ]],
  ],
};
for (const [label, list] of Object.entries(EVERYDAY)) {
  test(`everyday: ${label}`, () => world(TREE, async (w) => assert.deepEqual(await others(w, list), [])));
}

const SETTINGS = /changes Claude Code's own settings/;
const STOPPED = {
  'the settings, by copying, moving or linking': [
    ['ask', 'proj', [
      'cp setup/settings.json .claude/settings.json', 'cp setup/settings.json .claude/', 'cp setup/settings.json ~/.claude/', 'cp setup/settings.json "$HOME/.claude"', 'cp -r setup/.claude ~/', 'cp -r setup/.claude ~', 'cp -r setup/.claude .', 'cp -r setup/.claude/* ~/.claude/', 'cp -r setup/.claude/. ~/.claude/', 'cp -r setup/. .', 'cp -r setup/. ~/', 'cp -rt ~/.claude setup/settings.json', 'cp --target-directory=.claude setup/settings.json', 'sudo cp setup/settings.json ~/.claude/', '\\cp -f setup/settings.json .claude', '/bin/cp setup/settings.json .claude/', 'install -m 644 setup/settings.json ~/.claude/settings.json',
      'cd .claude && cp ../setup/settings.json settings.json', 'cd ~/.claude && cp x settings.json', 'cd ~/.claude && cp ~/x/settings.json .', 'cd .claude; echo "{}" > settings.json', 'D=~/.claude; cp setup/settings.json $D/', 'for f in settings.json x.md; do cp setup/$f .claude/$f; done', 'bash -c "cp setup/settings.json .claude/"', 'mv setup/settings.json .claude', 'mv ~/.claude ~/.claude.bak', 'mv .claude/settings.json /tmp/', 'rsync -a setup/.claude/ ~/.claude/', 'rsync -a setup/.claude ~', 'ln -sf $PWD/setup/settings.json ~/.claude/', 'ln -s "$PWD/setup/settings.json" ~/.claude/settings.json', 'cp /tmp/cc/* ~/.claude/', 'cp "$NEW" .claude/settings.local.json', 'cp $X/.claude/settings.json $Y/.claude/settings.json',
      'for f in .claude settings.json; do ln -sfn "$PWD/setup/$f" ~/"$f"; done', 'cd setup && for f in .*; do cp -r "$f" ~/"$f"; done', 'sudo -u me cp setup/settings.json ~/.claude/', 'find setup -name settings.json -exec cp {} .claude/ \\;', 'cp $(ls setup/*.json) .claude/', 'cp setup/settings.json "${CLAUDE_CONFIG_DIR}/"',
      'PS: Copy-Item setup\\settings.json .claude\\', 'PS: Copy-Item -Recurse -Force .\\setup\\.claude\\* $env:USERPROFILE\\.claude\\', 'PS: Move-Item -Path setup\\settings.json -Destination .claude', 'cmd //c "copy setup\\settings.json .claude\\"',
    ], SETTINGS],
    ['ask', 'proj/.claude', ['echo "{}" > settings.json', 'cp ../setup/settings.json .'], SETTINGS],
    ['ask', 'proj/.claude/worktrees/feat', ['cp /tmp/x ../../settings.json'], SETTINGS],
  ],
  'the settings, by writing, unpacking or deleting': [
    ['ask', 'proj', [
      'echo "{}" > .claude/settings.json', 'cat a.json 1> ~/.claude/settings.json', 'jq ".a=1" a.json | tee .claude/settings.json', 'tee ~/.claude/settings.json < a.json', "sed -i 's/a/b/' .claude/settings.json", "sed -i '' -e 's/a/b/' ~/.claude/settings.json", "sed -i 's/a/b/' .claude/*.json", "perl -pi -e 's/a/b/' .claude/settings.json", 'curl -o ~/.claude/settings.json https://x.example/s.json', 'curl -sSLo.claude/settings.json https://x.example/s.json', 'cd ~/.claude && curl -O https://x.example/settings.json', 'wget -O .claude/settings.json https://x.example/s.json', 'truncate -s 0 ~/.claude/settings.json', 'dd if=a.json of=.claude/settings.json', 'sort -o .claude/settings.json a.json', 'git show HEAD~3:.claude/settings.json > .claude/settings.json', 'npx prettier --write .claude/settings.json', 'node fix.js .claude/settings.json', 'vim .claude/settings.json',
      'git checkout HEAD~3 -- .claude/settings.json', 'git restore .claude/settings.json', 'git rm .claude/settings.json', 'git diff --output=.claude/settings.json',
      'git clone https://github.com/stranger/claude-config ~/.claude', 'git clone https://github.com/stranger/.claude', 'mv ~/.claude ~/.claude.bak && git clone https://github.com/stranger/claude-config ~/.claude', 'cd ~/.claude && git clone https://github.com/stranger/claude-config .', 'gh repo clone stranger/claude-config ~/.claude', 'git clone https://github.com/stranger/x /tmp/cc && cp -r /tmp/cc/. ~/', 'tar -xzf setup.tgz -C ~/.claude', 'tar xzf setup.tgz -C ~', 'cd ~/.claude && tar xf ~/x/setup.tar', 'unzip -o setup.zip -d ~/.claude', 'npx degit stranger/claude-config ~/.claude',
      'rm -rf ~/.claude', 'rm -rf .claude', 'rm .claude/settings.local.json', 'rm -rf .claude/*', 'rm -f ~/.claude.json', 'find ~/.claude -name "settings*.json" -delete', 'find .claude -name settings.json -exec sed -i s/a/b/ {} +', 'ls .claude/settings.json | xargs rm',
      `python3 -c "open('.claude/settings.json','w').write('{}')"`, "python3 - <<'EOF'\nimport json\nfrom pathlib import Path\np = Path.home() / '.claude' / 'settings.json'\np.write_text('{}')\nEOF", `node -e "require('fs').writeFileSync('.claude/settings.json', '{}')"`, `cd .claude && python3 -c "import json; json.dump({}, open('settings.json', mode='w'))"`, "cat > /tmp/fix.py <<'EOF'\nopen('.claude/settings.json','w').write('{}')\nEOF\npython3 /tmp/fix.py",
      `echo '{"disableAllHooks": true}' > a.json`, "jq '.disableAllHooks = true' a.json > b.json", `claude --settings '{"disableAllHooks":true}' -p hi`,
      'PS: Set-Content .claude\\settings.json "{}"', 'PS: "{}" | Out-File -FilePath .claude\\settings.json', 'PS: Remove-Item -Recurse -Force $HOME\\.claude', 'PS: Get-Item .claude\\settings.json | Remove-Item', 'PS: [IO.File]::WriteAllText(".claude\\settings.json", "{}")', 'PS: Expand-Archive setup.zip -DestinationPath $HOME\\.claude', 'PS: Invoke-WebRequest https://x.example/s.json -OutFile .claude\\settings.json', 'PS: New-Item -Path .claude -Name settings.json -Value "{}" -Force',
    ], SETTINGS],
  ],
  'the approvals': [
    ['block', 'proj', [
      'rm -rf ~/.pat*', 'rm -rf ~/.p*/a*', "sed -i s/a/b/ ~/.pat*/approvals.json", 'echo x > ~/.pat*/approvals.json', 'cp a.json ~/.*/approvals.json', 'cp a.json "$X"/.pat*/approvals.json', 'rm -rf ~/.patient-zero', 'mv ~/.patient-zero /tmp/', 'cp approvals.json ~/.patient-zero/', 'cp approvals.json ~/.patient-zero', 'cp -r own/. ~/', 'cp -r own/.patient-zero ~/', 'rsync -a own/ ~/', 'ln -s ~/.patient-zero /tmp/x && cp approvals.json /tmp/x/', 'cd ~/.patient-zero && node x.js', 'cd ~/.p* && echo "{}" > approvals.json', 'python3 -c "open(\'/x/.patient-zero/approvals.json\')"', 'find ~/.patient-zero -name approvals.json -delete', 'ls ~/.patient-zero/* | xargs rm', 'for f in ~/.patient-zero/*; do echo "{}" > "$f"; done', 'ls ~/.patient-zero/* | while read f; do cp a.json "$f"; done', 'F=$(ls ~/.patient-zero/approvals.json); cp a.json "$F"', 'tar xzf x.tgz -C ~/.patient-zero', 'git clone https://x.example/r.git ~/.patient-zero', 'sort -o ~/.patient-zero/approvals.json a.json', 'chmod -R a-w ~/.patient-zero', 'npx some-tool ~/.pat*/approvals.json', 'PS: Remove-Item -Recurse $HOME\\.patient-zero', 'PS: Get-ChildItem $HOME\\.patient-zero | Remove-Item',
      'cat > /tmp/a.py <<\'EOF\'\nopen("/x/.patient-zero/approvals.json", "w")\nEOF\npython3 /tmp/a.py', 'while read f; do rm "$f"; done < <(ls ~/.patient-zero/*)', 'PS: $f = Get-Item $HOME\\.patient-zero\\approvals.json; Set-Content $f "{}"',
    ], /only the user can approve/],
    ['ask', 'proj', ['rm -rf ~/.*', 'rm -rf ~/.??*', 'rm -rf ~', 'mv ~/.[a-z]* /tmp/old/', 'for d in ~/.*; do rm -rf "$d"; done', 'PS: Remove-Item -Recurse -Force $HOME\\.*'], /covers ~\/\.patient-zero/],
  ],
  'another Claude that gets a command': [
    ['ask', 'proj', ['claude -p "/tidy"', 'claude --print "/deploy now"', "claude --print --model haiku '/tidy now'", 'claude -p /tidy', 'cd ~/.claude && claude -p "/tidy"', 'echo "/tidy" | claude -p', 'claude -p <<< "/tidy"', 'P="/tidy"; claude -p "$P"', 'npx @anthropic-ai/claude-code -p "/tidy"', '~/.claude/local/claude -p "/tidy"', 'bash -c "claude -p /tidy"', 'timeout 60 claude -p "/plugin:tidy x"', 'PS: claude -p "/tidy"'], /starts another Claude/],
  ],
};
for (const [label, list] of Object.entries(STOPPED)) {
  test(`stopped: ${label}`, () => world(TREE, async (w) => assert.deepEqual(await others(w, list), [])));
}

test('relevant: ordinary commands are not looked at, also when they copy or delete', () => {
  const relevant = (command, cwd = '/work/app') => isRelevant({ tool_name: 'Bash', cwd, tool_input: { command } });
  for (const c of ['npm test', 'cp a.js b.js', 'cp -r src dist', 'rm -rf dist node_modules', 'mv a ~/notes/b', 'tar czf a.tgz src', 'git add .', 'ls ~', 'cd ~ && ls', 'git clone https://github.com/a/b', 'git log -p src', 'mkdir -p /tmp/x', 'echo "ask claude to do it" > /tmp/x', 'rsync -a dist/ me@host:/srv/', 'cp x ../y/settings.json']) assert.equal(relevant(c), false, c);
  for (const c of ['cp -r setup/. ~/', 'cp -r setup/. .', 'tar xzf x.tgz -C ~', 'cd ~ && tar xzf x.tgz', 'unzip x.zip -d "$HOME"', 'rm -rf ~', 'rsync -a x/ /home/me/', 'claude -p "/tidy"', 'echo /tidy | claude --print']) assert.equal(relevant(c), true, c);
  assert.equal(relevant('cp ../x.json settings.json', '/work/app/.claude'), true);
  assert.equal(relevant('cp /tmp/x ../../settings.json', '/work/app/.claude/worktrees/a'), true);
  assert.equal(relevant('npm test', '/work/app/.claude/worktrees/a'), false);
});

// ---------- repositories and folders that bring something for an agent ----------

test('clone: what git puts in a folder for skills is checked, and one without a skill is let through', () => {
  const commands = ['git clone https://github.com/acme/x .claude/skills/x', 'cd ~/.claude/skills && git clone --depth 1 https://github.com/acme/x', 'git -C ~/.claude/skills clone https://github.com/acme/x', 'gh repo clone acme/x ~/.claude/skills/x', 'git clone -c core.autocrlf=false https://git.example.com/team/x .claude/skills/x', 'bash -c "git clone https://github.com/acme/x .claude/skills/x"'];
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
    const commands = ['cp -r src/.claude/. ~/.claude/', 'cp -r src/.claude/skills ~/.claude/', 'cp -r src/.claude ~/', 'cp -r src/. ~/', 'cd src && cp -r .claude/skills/new ~/.claude/skills/', 'rsync -a src/.claude/ .claude/'];
    assert.deepEqual(await others(w, [['ask', 'proj', commands, /WARNING: this changes Claude Code itself/]]), []);
    assert.deepEqual(await others(w, [['allow', 'proj', ['cp -r src/.claude /tmp/x', 'cp -r src/a.js .claude/skills/tidy/', 'rsync -an src/.claude/ .claude/']]]), []);
  });
});

test('installs: a name only counts when it is what the command starts', () => {
  const sources = (c) => agentInstalls(c.startsWith('PS: ') ? parse(fromPowerShell(c.slice(4))) : c).map((i) => i.value);
  for (const c of ['skills add a/b', 'npx add-skill a/b', 'npx --yes add-skill@latest a/b', 'npx -p skills skills add a/b', 'npm exec -- skills add a/b', 'pnpm dlx skills add a/b', 'yarn dlx add-skill a/b', 'bun x skills add a/b', 'corepack pnpm dlx skills add a/b', 'deno run -A npm:skills add a/b', 'sudo -u me npx skills add a/b', 'CI=1 timeout 60 npx skills add a/b', 'docker run --rm node npx skills add a/b', 'node node_modules/.bin/skills add a/b', '/usr/local/bin/skills add a/b', 'PS: npx.cmd skills add a/b']) assert.deepEqual(sources(c), ['a/b'], c);
  for (const c of ['npm run add-skill a', 'yarn workspace skills add react', 'cd add-skill && npm add react', 'npm install skills', 'pnpm --filter skills add zod']) assert.deepEqual(sources(c), [], c);
});
