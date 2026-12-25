/**
 * How new is the place a skill comes from? Throwaway accounts and hours-old repositories carried
 * the December 2026 campaign, and rewording a skill does not make its repository older.
 */

const DAY_MS = 86_400_000;
const NEW_REPO_DAYS = 14;
const NEW_ACCOUNT_DAYS = 30;
const TIMEOUT_MS = 10_000;

/**
 * The owner and name of a repository on github.com, or null for any other address. The host is
 * compared exactly: `evil.example/github.com/anthropics` and `notgithub.com/anthropics` are not GitHub,
 * and an owner can be trusted.
 * @returns {{ owner: string, repo: string } | null}
 */
export function githubRepo(address) {
  const text = String(address ?? '').replace(/^git\+/, '').replace(/^git@([\w.-]+):(?!\/)/, 'ssh://git@$1/');
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^(?:www\.)?github\.com$/i.test(url.hostname) || !/^(?:https?|ssh|git):$/.test(url.protocol)) return null;
  const [, owner, repo = ''] = url.pathname.split('/');
  const name = repo.replace(/\.git$/, '');
  return /^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(name) ? { owner, repo: name } : null;
}

/**
 * @param {{ type: string, url?: string }} parsed result of parseSource
 * @returns {Promise<{ hold: boolean, facts: string[] }>} `hold` means a person should decide.
 */
export async function sourceAge(parsed, { fetchFn = fetch, now = Date.now(), token = process.env.GITHUB_TOKEN } = {}) {
  if (parsed.type === 'local') return { hold: false, facts: [] };
  const gh = githubRepo(parsed.url);
  if (!gh) return { hold: true, facts: [`${new URL(parsed.url.replace(/^git@([\w.-]+):/, 'https://$1/')).host} does not show how old this is`] };

  const get = async (path) => {
    const resp = await fetchFn(`https://api.github.com/${path}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'node', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (!resp.ok) throw new Error(`GitHub answered ${resp.status}`);
    return resp.json();
  };
  let repo;
  let owner;
  try {
    [repo, owner] = await Promise.all([get(`repos/${gh.owner}/${gh.repo}`), get(`users/${gh.owner}`)]);
  } catch (err) {
    return { hold: true, facts: [`could not check how old this source is (${err.message})`] };
  }
  const repoDays = Math.floor((now - Date.parse(repo.created_at)) / DAY_MS);
  const accountDays = Math.floor((now - Date.parse(owner.created_at)) / DAY_MS);
  // A reply without dates is not a pass.
  if (!Number.isFinite(repoDays) || !Number.isFinite(accountDays)) return { hold: true, facts: ['could not check how old this source is'] };

  const facts = [];
  if (repoDays < NEW_REPO_DAYS) facts.push(`the repository is ${days(repoDays)} old`);
  if (accountDays < NEW_ACCOUNT_DAYS) facts.push(`the account is ${days(accountDays)} old`);
  const hold = facts.length > 0;
  if (hold && repo.stargazers_count >= 100 && repo.forks_count === 0) facts.push(`it has ${repo.stargazers_count} stars but no forks, which is unusual`);
  return { hold, facts };
}

const days = (n) => (n === 0 ? 'less than a day' : n === 1 ? '1 day' : `${n} days`);
