/**
 * Which build of the platform this process is actually running.
 *
 * Until this existed there was no way to answer "is the fix live?" without opening a shell on the host. `/api/health`
 * returned the application's name and the time, and the public status page labelled a field `version` and put the
 * name "BitriPay" in it — so a deploy that silently did not happen looked exactly like one that did. That is the
 * ambiguity this closes: the running process states the commit it was built from, and anybody can check it.
 *
 * Resolution, in order:
 *   1. `BUILD_SHA` in the environment. This is the real one in production: the container has no `.git`, so the
 *      commit is baked in as a build argument by `scripts/deploy.sh` and `deploy/auto-deploy.sh`.
 *   2. The checkout's own `.git/HEAD`, for a process started directly from a working tree (development, or `npm
 *      start` on a host that has not containerised).
 *   3. Nothing, reported as `unknown` rather than guessed. A wrong commit is worse than an absent one: it would be
 *      read as evidence that a deploy landed.
 */
import fs from 'node:fs';
import path from 'node:path';

const SHORT = 7;

function fromGitDir(): string | null {
  // backend/api/src/lib → repo root, and backend/api/dist/lib → the same place.
  const gitDir = path.resolve(__dirname, '..', '..', '..', '..', '.git');
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
    const ref = head.startsWith('ref:') ? head.slice(4).trim() : null;
    if (!ref) return null;
    const direct = path.join(gitDir, ref);
    if (fs.existsSync(direct)) return fs.readFileSync(direct, 'utf8').trim();
    // A freshly cloned or garbage-collected checkout keeps its refs packed rather than as loose files.
    const packed = path.join(gitDir, 'packed-refs');
    if (!fs.existsSync(packed)) return null;
    for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
    return null;
  } catch {
    return null;
  }
}

const resolved = (() => {
  const env = (process.env.BUILD_SHA ?? '').trim();
  if (/^[0-9a-f]{7,40}$/.test(env)) return { sha: env, source: 'environment' as const };
  const git = fromGitDir();
  if (git && /^[0-9a-f]{40}$/.test(git)) return { sha: git, source: 'checkout' as const };
  return { sha: null, source: 'unknown' as const };
})();

export interface BuildInfo {
  /** The full commit, or null when it could not be established. */
  commit: string | null;
  /** The first seven characters, which is what a person compares against `git log`. */
  short: string;
  /** When the image was built, if the build passed it in. */
  builtAt: string | null;
  /** Where the commit came from: a baked-in build argument, the checkout, or nowhere. */
  source: 'environment' | 'checkout' | 'unknown';
}

export const buildInfo: BuildInfo = {
  commit: resolved.sha,
  short: resolved.sha ? resolved.sha.slice(0, SHORT) : 'unknown',
  builtAt: (process.env.BUILD_TIME ?? '').trim() || null,
  source: resolved.source,
};

/**
 * Whether the build stamp appears on the unauthenticated health endpoint.
 *
 * It is on by default, deliberately: the whole value is that somebody can confirm what is deployed without a shell,
 * and a health check is where an operator and a deploy pipeline already look. The cost is version fingerprinting —
 * a commit identifies the build to anyone who also has the source. Set `HEALTH_EXPOSE_BUILD=0` to withhold it from
 * `/api/health`; the administrator console still shows it either way.
 */
export const exposeBuildPublicly = process.env.HEALTH_EXPOSE_BUILD !== '0';
