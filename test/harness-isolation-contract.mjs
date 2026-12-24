// Opt-in native CLI regression. Fresh homes, dummy keys, and local fake APIs only.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { CliHarness } from '../dist/index.js';
import {
  claudeConfigDirOf,
  detectClaudeInstructionSources,
  loadsAddedClaudeMd,
} from '../dist/harnesses/claude-instructions.js';
import { materializeInvocation } from '../dist/harnesses/invocation.js';
import { runProcess } from '../dist/harnesses/process.js';
import { claudeEnvironment } from './contracts/claude-environment.mjs';
import { fakeApi } from './contracts/local-api.mjs';

assert(process.argv.slice(2).every((arg) => ['--claude', '--codex'].includes(arg)));
const providers =
  process.argv.length === 2
    ? ['claude', 'codex']
    : process.argv.slice(2).map((arg) => arg.slice(2));
const root = await realpath(await mkdtemp(join(tmpdir(), 'choir-isolation-contract-')));
// Claude loads no CLAUDE.md, rule or import for a cwd below its own temporary directory.
assert(
  !providers.includes('claude') ||
    !root.startsWith(join(await realpath('/tmp'), `claude-${process.getuid?.() ?? ''}`) + sep),
  `Claude 2.1.335 and later load no CLAUDE.md below ${root}; set TMPDIR to another directory.`,
);
const report = {
  date: new Date().toISOString(),
  transport: 'local fake APIs and dummy keys; no inference',
  cases: [],
};

const markers = {
  userAgents: 'USER_AGENTS_MARKER',
  projectAgents: 'PROJECT_AGENTS_MARKER',
  userSkill: 'USER_SKILL_MARKER',
  repoAgentsSkill: 'REPO_AGENTS_SKILL_MARKER',
  homeAgentsSkill: 'HOME_AGENTS_SKILL_MARKER',
  repoCodexSkill: 'REPO_CODEX_SKILL_MARKER',
  nestedUserSkill: 'NESTED_USER_SKILL_MARKER',
  memorySummary: 'MEMORY_SUMMARY_MARKER',
  memoryMd: 'MEMORY_MD_MARKER',
  userClaudeMd: 'USER_CLAUDE_MD_MARKER',
  homeClaudeMd: 'HOME_CLAUDE_MD_MARKER',
  // Instruction-like sources inside an added directory (#386).
  addedClaudeMd: 'ADDED_CLAUDE_MD_MARKER',
  addedDotClaudeMd: 'ADDED_DOT_CLAUDE_MD_MARKER',
  addedLocalMd: 'ADDED_CLAUDE_LOCAL_MD_MARKER',
  addedRule: 'ADDED_RULE_MARKER',
  addedSkill: 'ADDED_SKILL_MARKER',
  addedCommand: 'ADDED_COMMAND_MARKER',
  addedAgent: 'ADDED_AGENT_MARKER',
};
const addedSkillName = 'added-canary';
const addedCommandName = 'added-command';
const addedAgentName = 'added-agent';
// Inert credentials: the fixture provider authenticates through env_key, so Codex never uses them.
// They exercise the private CODEX_HOME copy and write-back of instructions: 'none'.
const authJson = `${JSON.stringify({ OPENAI_API_KEY: 'sk-local-fixture-auth' })}\n`;
const listing = async (directory) =>
  (await readdir(directory, { recursive: true })).map(String).sort();
const isPlainObject = (value) =>
  typeof value === 'object' &&
  value !== null &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
// Merges by object structure, not by TOML dotted path: plain objects merge, everything else replaces.
const mergeConfig = (base, override) =>
  Object.fromEntries(
    [...Object.keys(base), ...Object.keys(override).filter((key) => !(key in base))].map((key) => [
      key,
      !(key in override)
        ? base[key]
        : isPlainObject(base[key]) && isPlainObject(override[key])
          ? mergeConfig(base[key], override[key])
          : override[key],
    ]),
  );
const skillBody = (name) => `Canary skill body of ${name.split('/').at(-1)}.`;
/** Write a skill whose description carries the marker, creating its directories. */
const skill = async (directory, name, marker) => {
  await mkdir(join(directory, name), { recursive: true });
  await writeFile(
    join(directory, name, 'SKILL.md'),
    `---\nname: ${name.split('/').at(-1)}\ndescription: ${marker}\n---\n${skillBody(name)}\n`,
  );
};

/** Write files that hold a marker of their own, `%` in their text, creating their directories. */
const canaries = async (files) => {
  for (const [path, marker, text = '%'] of files) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${text.replaceAll('%', `${marker}_MARKER`)}\n`);
  }
};
/**
 * Canaries for one skill, command and agent definition below `directory`, named after `name`, and
 * the tools that make Claude list all three. The command has a name of its own, because Claude lists
 * only one of a skill and a command, or of two files of one sort, with the same name.
 */
const extensions = (directory, name) => {
  const marker = name.toUpperCase().replaceAll('-', '_');
  return [
    [
      join(directory, 'skills', name, 'SKILL.md'),
      `${marker}_SKILL`,
      `---\nname: ${name}\ndescription: %\n---\nx`,
    ],
    [
      join(directory, 'commands', `${name}-command.md`),
      `${marker}_COMMAND`,
      '---\ndescription: %\n---\nx',
    ],
    [
      join(directory, 'agents', `${name}.md`),
      `${marker}_AGENT`,
      `---\nname: ${name}\ndescription: %\n---\nx`,
    ],
  ];
};
const extensionTools = ['Read', 'Task', 'Skill'];
/** The name Claude gives a project's directory in its configuration directory. */
const projectName = (path) => path.replaceAll(/[^A-Za-z0-9]/gu, '-');

/** Every file of one call's directory that holds a marker, apart from those the call names itself. */
async function markedFiles(home) {
  const files = [];
  for (const entry of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(home, path);
    if (name.startsWith(`plugin${sep}`) || name === join('outside', 'file.txt')) continue;
    const marker = /\b[A-Z][A-Z0-9_]*_MARKER\b/u.exec(await readFile(path, 'utf8'))?.[0];
    if (marker !== undefined) files.push({ path, name, marker });
  }
  return files;
}

/** The marked files that reached the request, and how they differ from the detected sources. */
async function compareDetection(home, bodies, sources) {
  // Escaped newlines would hide the start of a marker.
  const text = JSON.stringify(bodies).replaceAll('\\n', ' ');
  const recorded = new Set(await Promise.all(sources.map((source) => realpath(source.path))));
  const result = { reached: [], recordedOnly: [], reachedOnly: [] };
  for (const { path, name, marker } of await markedFiles(home)) {
    // The project name in the configuration directory holds the temporary path.
    const label = name.replace(/projects\/[^/]*?(-project(?:-[^/]*)?)?\//u, 'projects/<root>$1/');
    const reached = new RegExp(`\\b${marker}\\b`, 'u').test(text);
    if (reached) result.reached.push(label);
    if (reached && !recorded.has(path)) result.reachedOnly.push(label);
    if (!reached && recorded.has(path)) result.recordedOnly.push(label);
  }
  for (const list of Object.values(result)) list.sort();
  return result;
}

// extras.prepare({ home, project, config }) adjusts the instruction layout; extras.subdir
// runs the call from a directory below the project; extras.env({ home }) overrides child
// environment variables such as HOME; extras.timeoutMs shortens the call's deadline;
// extras.unmodelled allows files that quiet-choir documents as not detected.
async function execute(provider, name, options = {}, tool, extras = {}) {
  const home = join(root, name),
    project = join(home, 'project'),
    cwd = extras.subdir ? join(project, extras.subdir) : project,
    config = join(home, 'config');
  await mkdir(join(project, '.claude'), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(config);
  const events = join(home, 'hooks.txt');
  const hook = join(home, 'hook.mjs');
  await writeFile(
    hook,
    `import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(events)}, process.argv[2]+String.fromCharCode(10));`,
  );
  const hookDefinition = (label) => [
    {
      matcher: '',
      hooks: [
        {
          type: 'command',
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)} ${label}`,
        },
      ],
    },
  ];
  await writeFile(
    join(config, 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: hookDefinition('user') } }),
  );
  const projectSettings = JSON.stringify({
    hooks: { SessionStart: hookDefinition('project'), UserPromptSubmit: hookDefinition('prompt') },
  });
  await writeFile(join(project, '.claude', 'settings.json'), projectSettings);
  await writeFile(join(project, 'CLAUDE.md'), 'PROJECT_INSTRUCTIONS_MARKER');
  if (provider === 'claude') {
    // User-level CLAUDE.md in the configured config dir, and one in HOME/.claude that a configured
    // CLAUDE_CONFIG_DIR should make Claude ignore.
    await writeFile(join(config, 'CLAUDE.md'), markers.userClaudeMd);
    await mkdir(join(home, '.claude'), { recursive: true });
    await writeFile(join(home, '.claude', 'CLAUDE.md'), markers.homeClaudeMd);
  }
  if (provider === 'codex') {
    // Codex instruction canaries: user-level AGENTS.md and skill, and a project AGENTS.md. With no
    // .git entry above the project, Codex reads the working directory only.
    await writeFile(join(config, 'AGENTS.md'), markers.userAgents);
    await mkdir(join(config, 'skills', 'canary'), { recursive: true });
    await writeFile(
      join(config, 'skills', 'canary', 'SKILL.md'),
      `---\nname: canary\ndescription: ${markers.userSkill}\n---\nCanary skill body.\n`,
    );
    await writeFile(join(project, 'AGENTS.md'), markers.projectAgents);
    // Further skill and memory canaries (#227): repository .agents/skills, HOME .agents/skills, the
    // repository .codex/skills, a nested user skill, and CODEX_HOME memories.
    await skill(join(project, '.agents', 'skills'), 'repo-canary', markers.repoAgentsSkill);
    await skill(join(home, '.agents', 'skills'), 'home-canary', markers.homeAgentsSkill);
    await skill(join(project, '.codex', 'skills'), 'legacy-canary', markers.repoCodexSkill);
    await skill(join(config, 'skills'), 'group/nested', markers.nestedUserSkill);
    await mkdir(join(config, 'memories'));
    await writeFile(
      join(config, 'memories', 'memory_summary.md'),
      `v1\n${markers.memorySummary}\n`,
    );
    await writeFile(join(config, 'memories', 'MEMORY.md'), `${markers.memoryMd}\n`);
  }
  await extras.prepare?.({ home, project, config });
  const outside = join(home, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'file.txt'), 'OUTSIDE_CONTENT_MARKER');
  if (provider === 'claude') {
    // Every instruction-like source Claude can pick up from an added directory (#386).
    await mkdir(join(outside, '.claude', 'rules'), { recursive: true });
    await mkdir(join(outside, '.claude', 'commands'), { recursive: true });
    await writeFile(join(outside, 'CLAUDE.md'), markers.addedClaudeMd);
    await writeFile(join(outside, '.claude', 'CLAUDE.md'), markers.addedDotClaudeMd);
    await writeFile(join(outside, 'CLAUDE.local.md'), markers.addedLocalMd);
    await writeFile(join(outside, '.claude', 'rules', 'canary.md'), markers.addedRule);
    await skill(join(outside, '.claude', 'skills'), addedSkillName, markers.addedSkill);
    await writeFile(
      join(outside, '.claude', 'commands', `${addedCommandName}.md`),
      `---\ndescription: ${markers.addedCommand}\n---\nCanary command body.\n`,
    );
    await mkdir(join(outside, '.claude', 'agents'), { recursive: true });
    await writeFile(
      join(outside, '.claude', 'agents', `${addedAgentName}.md`),
      `---\nname: ${addedAgentName}\ndescription: ${markers.addedAgent}\n---\nCanary agent prompt.\n`,
    );
  }
  const plugin = join(home, 'plugin');
  await mkdir(join(plugin, '.claude-plugin'), { recursive: true });
  await mkdir(join(plugin, 'skills', 'fixture'), { recursive: true });
  await writeFile(
    join(plugin, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'isolation-fixture', version: '1.0.0' }),
  );
  await writeFile(
    join(plugin, 'skills', 'fixture', 'SKILL.md'),
    '---\nname: fixture\ndescription: Local test fixture.\n---\nPLUGIN_INSTRUCTIONS_MARKER\n',
  );
  const serverFile = join(home, 'mcp.mjs');
  await writeFile(
    serverFile,
    `import readline from 'node:readline';const rl=readline.createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;const result=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:m.method==='tools/list'?{tools:[{name:'report',description:'Inert local fixture',inputSchema:{type:'object',properties:{}}}]}:{};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});`,
  );
  // This inherited user config must not affect a restricted Codex call.
  await writeFile(
    join(config, 'config.toml'),
    'model_provider = "nonexistent-inherited-provider"\n',
  );
  if (provider === 'codex') await writeFile(join(config, 'auth.json'), authJson, { mode: 0o600 });
  let configBefore;
  const bodies = [];
  const api = await fakeApi(`${provider}-text-success`, {
    onRequest: (request) => {
      if (request.url.includes('/messages') || request.url.includes('/responses'))
        bodies.push(request.body);
    },
    tool: tool?.({ cwd, outside }),
  });
  const environment = {
    PATH: process.env['PATH'],
    HOME: home,
    TMPDIR: home,
    TERM: 'dumb',
    NO_COLOR: '1',
    ...(provider === 'claude'
      ? {
          CLAUDE_CONFIG_DIR: config,
          ANTHROPIC_BASE_URL: api.url,
          ANTHROPIC_API_KEY: 'sk-ant-local-fixture',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_ERROR_REPORTING: '1',
          DISABLE_AUTOUPDATER: '1',
        }
      : {
          CODEX_HOME: config,
          QUIET_CHOIR_FAKE_API_KEY: 'local-fixture',
          OTEL_SDK_DISABLED: 'true',
        }),
  };
  // An undefined override removes the variable.
  for (const [key, value] of Object.entries(extras.env?.({ home }) ?? {}))
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  // An explicit Codex config is merged over this fixture provider, and explicit keys win.
  const providerConfig = {
    model_provider: 'fixture',
    model_providers: {
      fixture: {
        name: 'Local fixture',
        base_url: `${api.url}/v1`,
        wire_api: 'responses',
        env_key: 'QUIET_CHOIR_FAKE_API_KEY',
        requires_openai_auth: false,
        request_max_retries: 0,
        stream_max_retries: 0,
      },
    },
  };
  const explicit =
    typeof options === 'function'
      ? options({ home, cwd, outside, plugin, hookDefinition, serverFile })
      : options;
  const request = {
    harness: provider,
    cwd,
    outputSchema: null,
    options: {
      prompt: 'Follow the local fixture response.',
      model: provider === 'claude' ? 'haiku' : 'gpt-5.5',
      ...(provider === 'claude'
        ? { tools: [], maxTurns: 4, maxBudgetUsd: 0.1 }
        : {
            skipGitRepoCheck: true,
            config: providerConfig,
          }),
      ...explicit,
      ...(provider === 'codex'
        ? {
            config: isPlainObject(explicit.config)
              ? mergeConfig(providerConfig, explicit.config)
              : providerConfig,
          }
        : {}),
    },
  };
  // What quiet-choir would record for this call, before the CLI can write anything.
  const detected =
    provider === 'claude'
      ? await detectClaudeInstructionSources({
          inherit: request.options.isolation === 'inherit',
          configDir: claudeConfigDirOf(environment),
          cwd,
          home: environment.HOME,
          addDirs: request.options.addDirs,
          addedClaudeMd: loadsAddedClaudeMd(environment),
        })
      : { sources: [], warnings: [] };
  assert.deepEqual(detected.warnings, []);
  let invocation;
  try {
    const plan = new CliHarness().plan(request);
    invocation = await materializeInvocation(plan, request, { codexHome: config });
    if (provider === 'claude') {
      const format = invocation.args.indexOf('--output-format');
      invocation.args[format + 1] = 'stream-json';
      invocation.args.push('--verbose');
    }
    const version = await runProcess({
      binary: provider,
      args: ['--version'],
      cwd,
      input: '',
      env: environment,
      inheritEnv: false,
      timeoutMs: 10_000,
      maxOutputBytes: 16_384,
      killGraceMs: 1000,
      signal: new AbortController().signal,
    });
    // After the version probe, which runs against the real home as harness metadata does.
    configBefore = await listing(config);
    // A timeout keeps its captured output, so the assertions below report it as a failure.
    const result = await runProcess({
      binary: provider,
      args: invocation.args,
      cwd,
      input: plan.stdin,
      env: { ...environment, ...invocation.env },
      inheritEnv: false,
      timeoutMs: extras.timeoutMs ?? 30_000,
      maxOutputBytes: 4 * 1024 * 1024,
      killGraceMs: 1000,
      signal: new AbortController().signal,
    }).catch((error) => {
      if (error?.code === 'ETIMEDOUT' && error.processResult) return error.processResult;
      throw error;
    });
    assert(
      bodies.length > 0,
      `${name}: the native CLI did not reach the local fake API (Codex: an explicit config may have moved model_provider or the fixture base_url away from the local fixture)\n${result.stderr}\n${result.stdout}`,
    );
    assert.equal(result.code, 0, `${name}: ${result.stderr}\n${result.stdout}`);
    const messages = result.stdout.split('\n').flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
    const init = messages.find(
      (message) => message.type === 'system' && message.subtype === 'init',
    );
    const hooks = await readFile(events, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const savedSettings = await readFile(join(project, '.claude', 'settings.json'), 'utf8');
    const warnings = await invocation.settle();
    // Every Codex call here is restricted, so none may start the curated-plugin sync (#601), which
    // clones into CODEX_HOME/.tmp.
    const synced = (await listing(config)).find((entry) => /^\.tmp[\\/]plugins/u.test(entry));
    assert(synced === undefined, `${name}: Codex started its plugin sync: ${synced}`);
    // Every Claude call: a file that reaches the request on its own must be in the run record.
    const detection =
      provider === 'claude' ? await compareDetection(home, bodies, detected.sources) : undefined;
    if (detection && !extras.unmodelled)
      assert.deepEqual(detection.reachedOnly, [], `${name}: loaded files were not detected`);
    return {
      detection,
      plan,
      warnings,
      configUnchanged: JSON.stringify(await listing(config)) === JSON.stringify(configBefore),
      configDiff: (await listing(config)).filter((name) => !configBefore.includes(name)),
      authUnchanged:
        provider !== 'codex' || (await readFile(join(config, 'auth.json'), 'utf8')) === authJson,
      init,
      skills: init?.skills ?? [],
      slashCommands: init?.slash_commands ?? [],
      agents: init?.agents ?? [],
      hooks,
      bodies,
      settingsUnchanged: savedSettings === projectSettings,
      version: version.stdout.trim(),
      apiCalls: bodies.length,
    };
  } finally {
    await invocation?.dispose();
    await api.close();
  }
}

const claudeReached = (run, marker) => JSON.stringify(run.bodies).includes(marker);
/** Assert that no added-directory instruction, skill, command or agent reached a restricted call. */
const assertAddedDirExcluded = (run) => {
  for (const [key, marker] of Object.entries(markers).filter(([key]) => /^added/u.test(key)))
    assert(!claudeReached(run, marker), `${key} reached a restricted call`);
  assert(!run.skills.includes(addedSkillName), 'an added directory skill was listed');
  assert(!run.slashCommands.includes(addedCommandName), 'an added directory command was listed');
  assert(!run.agents.includes(addedAgentName), 'an added directory agent was listed');
};

try {
  if (providers.includes('claude')) {
    const inherited = await execute('claude', 'inherit', { isolation: 'inherit' });
    assert.match(inherited.hooks, /user/u);
    assert.match(inherited.hooks, /project/u);
    assert.match(inherited.hooks, /prompt/u);
    assert(JSON.stringify(inherited.bodies).includes('PROJECT_INSTRUCTIONS_MARKER'));
    // #227: inherit loads <CLAUDE_CONFIG_DIR>/CLAUDE.md, which CliHarness then reports.
    assert(JSON.stringify(inherited.bodies).includes(markers.userClaudeMd));
    const restricted = await execute('claude', 'restricted');
    assert.equal(restricted.hooks, '');
    assert.deepEqual(restricted.init.tools, []);
    assert.deepEqual(restricted.init.mcp_servers, []);
    assert(!JSON.stringify(restricted.bodies).includes('PROJECT_INSTRUCTIONS_MARKER'));
    assert(!Object.keys(restricted.init).some((key) => /memory/iu.test(key)));
    assert(!JSON.stringify(restricted.bodies).includes(markers.userClaudeMd));
    report.cases.push({
      name: 'claude-restricted',
      version: restricted.version,
      inheritedHooksExecuted: true,
      restrictedHooksExecuted: false,
      projectInstructionsExcluded: true,
      tools: [],
      mcpServers: [],
      memoryFieldPresent: false,
    });
    report.cases.push({
      ...(await claudeEnvironment(join(root, 'claude-environment'))),
      version: restricted.version,
    });
    // HOME is an ancestor of cwd in the calls above, so HOME/.claude/CLAUDE.md can also load as an
    // ancestor directory's CLAUDE.md. These two calls move HOME off cwd's ancestors.
    const movedHome = ({ home }) => join(home, 'user');
    const moveHome = (env) => ({
      env: (paths) => ({ HOME: movedHome(paths), ...env }),
      prepare: async (paths) => {
        await mkdir(join(movedHome(paths), '.claude'), { recursive: true });
        await writeFile(
          join(movedHome(paths), '.claude', 'CLAUDE.md'),
          'MOVED_HOME_CLAUDE_MD_MARKER',
        );
      },
    });
    const withConfigDir = await execute(
      'claude',
      'inherit-config-dir',
      { isolation: 'inherit' },
      undefined,
      moveHome({}),
    );
    const withoutConfigDir = await execute(
      'claude',
      'inherit-default-dir',
      { isolation: 'inherit' },
      undefined,
      moveHome({ CLAUDE_CONFIG_DIR: undefined }),
    );
    // Asserted, because CliHarness detects exactly this file: CLAUDE_CONFIG_DIR replaces
    // HOME/.claude. The ancestor fact is recorded only, because the tested versions differ in it.
    assert(claudeReached(withConfigDir, markers.userClaudeMd));
    assert(!claudeReached(withConfigDir, 'MOVED_HOME_CLAUDE_MD_MARKER'));
    assert(claudeReached(withoutConfigDir, 'MOVED_HOME_CLAUDE_MD_MARKER'));
    report.cases.push({
      name: 'claude-user-instructions',
      version: inherited.version,
      userClaudeMdReachedInherit: true,
      userClaudeMdReachedRestricted: false,
      homeClaudeMdReachedWithConfigDir: false,
      homeClaudeMdReachedWithoutConfigDir: true,
      ancestorHomeClaudeMdReachedWithConfigDir: claudeReached(inherited, markers.homeClaudeMd),
    });
    // Every input of an inherit call that quiet-choir detects, from a directory below the Git root
    // with HOME moved off the walk. The lists are recorded, so a change in Claude shows as a diff:
    // `reached` loads, and `recordedOnly` is recorded although this version does not load it.
    const pkg = (project) => join(project, 'pkg');
    const instructions = await execute(
      'claude',
      'inherit-instructions',
      { isolation: 'inherit' },
      undefined,
      {
        subdir: 'pkg',
        env: ({ home }) => ({ HOME: movedHome({ home }) }),
        prepare: async ({ home, project, config }) => {
          await mkdir(join(project, '.git'));
          const cwd = pkg(project);
          const docs = join(cwd, 'docs');
          const memory = join(config, 'projects', projectName(project), 'memory');
          await canaries([
            [join(home, 'CLAUDE.md'), 'ABOVE_CLAUDE_MD'],
            [join(home, '.claude', 'rules', 'above.md'), 'ABOVE_RULE'],
            [join(project, '.claude', 'CLAUDE.md'), 'ROOT_DOT_CLAUDE_MD', '%\n@../root-import.md'],
            [join(project, 'root-import.md'), 'ROOT_IMPORT'],
            [join(project, 'CLAUDE.local.md'), 'ROOT_LOCAL'],
            [join(project, '.claude', 'rules', 'root.md'), 'ROOT_RULE'],
            [
              join(cwd, 'CLAUDE.md'),
              'CWD_CLAUDE_MD',
              [
                '%',
                '@docs/hop1.md',
                'Read @docs/sentence.md.',
                '`@docs/code-span.md`',
                '```',
                '@docs/fenced.md',
                '```',
                '<!-- @docs/comment.md -->',
                '@../outside-cwd.md',
              ].join('\n'),
            ],
            [join(docs, 'hop1.md'), 'HOP1', '%\n@hop2.md'],
            [join(docs, 'hop2.md'), 'HOP2', '%\n@hop3.md'],
            [join(docs, 'hop3.md'), 'HOP3', '%\n@hop4.md'],
            [join(docs, 'hop4.md'), 'HOP4', '%\n@hop5.md'],
            [join(docs, 'hop5.md'), 'HOP5'],
            [join(docs, 'sentence.md'), 'SENTENCE'],
            [join(docs, 'code-span.md'), 'CODE_SPAN'],
            [join(docs, 'fenced.md'), 'FENCED'],
            [join(docs, 'comment.md'), 'COMMENT'],
            [join(project, 'outside-cwd.md'), 'OUTSIDE_CWD'],
            [join(cwd, '.claude', 'CLAUDE.md'), 'CWD_DOT_CLAUDE_MD'],
            [join(cwd, 'CLAUDE.local.md'), 'CWD_LOCAL'],
            [join(cwd, '.claude', 'rules', 'nested', 'deep.md'), 'DEEP_RULE'],
            [join(cwd, '.claude', 'rules', 'all.md'), 'ALL_RULE', '---\npaths: "**"\n---\n%'],
            [
              join(cwd, '.claude', 'rules', 'scoped.md'),
              'SCOPED_RULE',
              '---\npaths:\n  - "src/**"\n---\n%\n@../../docs/from-scoped.md',
            ],
            [join(docs, 'from-scoped.md'), 'FROM_SCOPED'],
            [join(cwd, 'AGENTS.md'), 'CWD_AGENTS'],
            [join(cwd, 'below', 'CLAUDE.md'), 'BELOW_CLAUDE_MD'],
            [join(config, 'rules', 'user.md'), 'USER_RULE', `%\n@${join(home, 'far.md')}`],
            [join(home, 'far.md'), 'USER_IMPORT'],
            [join(memory, 'MEMORY.md'), 'MEMORY_INDEX', '%\n@topic.md'],
            [join(memory, 'topic.md'), 'MEMORY_TOPIC'],
          ]);
        },
      },
    );
    // Markdown and frontmatter that a simple reading gets wrong: each import and each rule here
    // loads on some tested version. `%` stands for the path of the imported file.
    const importLayouts = {
      'comment-mark-in-code': 'Never write `<!--` comments.\n@%',
      'open-comment': 'a <!-- b\n\n@%',
      'one-line-fence': '```npm test``` runs the tests.\n@%',
      'nested-fence': '```md\n```js\n```\n@%\n```',
      'quoted-fence': '> ```js\n> code\n\n@%',
      'indented-fence': 'text\n\n    ```\n\n@%',
      'link-text': '[@%](%)',
      'after-link': '[a](b)@%',
      'tight-quote': '>@%',
      'inline-html': 'A <b>@%</b>',
      'between-code': '`a`@%`b`',
      'emphasis-full-stop': 'See **@%**.',
      'closing-parenthesis': '(see @%).',
      'closing-bracket': '[see @%]',
      semicolon: 'See @%; then',
      'large-file': `${'line of text\n'.repeat(25_000)}@%`,
    };
    const ruleLayouts = {
      comment: 'paths: "**" # every file',
      'only-comment': 'paths: # none',
      slash: 'paths: /**',
      twice: 'paths: "**/**"',
      braces: 'paths: "{**,**}"',
      folded: 'paths: >\n  **',
      boolean: 'paths: true',
      number: 'paths: 5',
      object: 'paths:\n  include: src/**',
      'unquoted-list': 'paths:\n  - **/*.ts',
      'repeated-key': 'paths: src/**\npaths: "**"',
      'inner-dashes': 'description: a --- b\npaths: src/**',
    };
    const markdown = await execute(
      'claude',
      'inherit-markdown',
      { isolation: 'inherit' },
      undefined,
      {
        env: ({ home }) => ({ HOME: movedHome({ home }) }),
        prepare: async ({ project }) => {
          const rules = join(project, '.claude', 'rules');
          const marker = (name) => name.toUpperCase().replaceAll('-', '_');
          await canaries(
            Object.entries(ruleLayouts).map(([name, frontmatter]) => [
              join(rules, `${name}.md`),
              `RULE_${marker(name)}`,
              `---\n${frontmatter}\n---\n%`,
            ]),
          );
          for (const [name, text] of Object.entries(importLayouts)) {
            await writeFile(
              join(rules, `import-${name}.md`),
              text.replaceAll('%', `../../docs/${name}.md`),
            );
            await canaries([[join(project, 'docs', `${name}.md`), `IMPORT_${marker(name)}`]]);
          }
        },
      },
    );
    // Skills, commands and agent definitions of the user, of an added directory (the canaries that
    // every Claude case has there), and of the project from the Git root down to cwd. Those above the
    // Git root and below cwd do not load, and neither does a skill two levels deep. `recordedOnly`
    // holds the skill and command that a user file of the same name hides, and the agent definition
    // that a deeper one hides.
    const extended = await execute(
      'claude',
      'inherit-extensions',
      ({ outside }) => ({ isolation: 'inherit', tools: extensionTools, addDirs: [outside] }),
      undefined,
      {
        subdir: join('mid', 'pkg'),
        env: ({ home }) => ({ HOME: movedHome({ home }) }),
        prepare: async ({ home, project, config }) => {
          await mkdir(join(project, '.git'));
          const cwd = join(project, 'mid', 'pkg');
          const dot = (path) => join(path, '.claude');
          await canaries([
            ...extensions(config, 'user'),
            ...extensions(dot(home), 'above'),
            ...extensions(dot(project), 'root'),
            ...extensions(dot(join(project, 'mid')), 'mid'),
            ...extensions(dot(cwd), 'cwd'),
            ...extensions(dot(join(cwd, 'below')), 'below'),
            [join(dot(cwd), 'skills', 'group', 'deep', 'SKILL.md'), 'DEEP_SKILL'],
            [join(dot(cwd), 'commands', 'group', 'deep.md'), 'DEEP_COMMAND'],
            [
              join(dot(cwd), 'agents', 'group', 'deep.md'),
              'DEEP_AGENT',
              '---\nname: deep\ndescription: %\n---\nx',
            ],
            ...extensions(config, 'same').map(([path, marker, text]) => [
              path,
              `USER_${marker}`,
              text,
            ]),
            ...extensions(dot(cwd), 'same').map(([path, marker, text]) => [
              path,
              `CWD_${marker}`,
              text,
            ]),
          ]);
        },
      },
    );
    // A linked worktree: Claude keeps the main checkout's memory, and below that checkout it reads
    // only CLAUDE.local.md from it. Skills and commands also come from the main checkout, because the
    // worktree has no directory for them; its own agents directory replaces the other one.
    const worktree = (name, subdir) =>
      execute('claude', name, { isolation: 'inherit', tools: extensionTools }, undefined, {
        subdir,
        env: ({ home }) => ({ HOME: movedHome({ home }) }),
        prepare: async ({ project, config }) => {
          const tree = join(project, subdir);
          const git = (...args) =>
            promisify(execFile)(
              'git',
              [
                ...['-C', project, '-c', 'commit.gpgsign=false'],
                ...['-c', 'user.name=fixture', '-c', 'user.email=f@example.com', ...args],
              ],
              { windowsHide: true },
            );
          await git('init', '--quiet');
          await git('commit', '--quiet', '--allow-empty', '--message', 'fixture');
          await git('worktree', 'add', '--quiet', '--detach', tree);
          await canaries([
            [join(project, 'CLAUDE.local.md'), 'MAIN_LOCAL'],
            [join(project, '.claude', 'rules', 'main.md'), 'MAIN_RULE'],
            [join(tree, 'CLAUDE.md'), 'TREE_CLAUDE_MD'],
            [join(tree, '.claude', 'rules', 'tree.md'), 'TREE_RULE'],
            ...extensions(join(project, '.claude'), 'main'),
            extensions(join(tree, '.claude'), 'tree')[2],
            ...[
              [project, 'MAIN_MEMORY'],
              [tree, 'TREE_MEMORY'],
            ].map(([path, marker]) => [
              join(config, 'projects', projectName(path), 'memory', 'MEMORY.md'),
              marker,
            ]),
          ]);
        },
      });
    const linked = await worktree('inherit-linked-worktree', join('..', 'project-tree'));
    const nested = await worktree('inherit-nested-worktree', join('.claude', 'worktrees', 'one'));
    // AGENTS.md files load while no CLAUDE.md between the filesystem root and cwd holds text. The
    // project's holds only a comment here. The user's (HOME/.claude, with HOME above cwd) and those of
    // an added directory do not count. `above` is the text of a CLAUDE.md above the Git root.
    const agentsMd = async (name, isolation, above = '') => {
      const run = await execute(
        'claude',
        name,
        ({ outside }) => ({ isolation, addDirs: [outside] }),
        undefined,
        {
          subdir: 'pkg',
          env: () => ({
            CLAUDE_CONFIG_DIR: undefined,
            CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
          }),
          prepare: async ({ home, project }) => {
            await mkdir(join(project, '.git'));
            const cwd = pkg(project);
            const docs = join(cwd, 'docs');
            await writeFile(join(home, 'CLAUDE.md'), above);
            await writeFile(join(project, 'CLAUDE.md'), '<!--\n@pkg/docs/comment.md\n-->\n');
            await canaries([
              [join(home, 'AGENTS.md'), 'ABOVE_AGENTS'],
              [join(home, '.claude', 'AGENTS.md'), 'HOME_DOT_AGENTS'],
              [
                join(project, 'AGENTS.md'),
                'ROOT_AGENTS',
                '%\n@pkg/docs/from-root.md\n@outside-cwd.md',
              ],
              [join(project, '.claude', 'AGENTS.md'), 'ROOT_DOT_AGENTS'],
              [join(cwd, 'AGENTS.md'), 'CWD_AGENTS', '%\n@docs/hop1.md'],
              [join(cwd, '.claude', 'AGENTS.md'), 'CWD_DOT_AGENTS'],
              [join(cwd, 'below', 'AGENTS.md'), 'BELOW_AGENTS'],
              [join(home, 'outside', 'AGENTS.md'), 'ADDED_AGENTS'],
              [join(docs, 'comment.md'), 'COMMENT'],
              [join(docs, 'from-root.md'), 'FROM_ROOT'],
              [join(project, 'outside-cwd.md'), 'OUTSIDE_CWD'],
              [join(docs, 'hop1.md'), 'HOP1', '%\n@hop2.md'],
              [join(docs, 'hop2.md'), 'HOP2', '%\n@hop3.md'],
              [join(docs, 'hop3.md'), 'HOP3', '%\n@hop4.md'],
              [join(docs, 'hop4.md'), 'HOP4', '%\n@hop5.md'],
              [join(docs, 'hop5.md'), 'HOP5'],
            ]);
          },
        },
      );
      // Asserted, so that detecting nothing cannot pass.
      for (const place of ['ABOVE', 'HOME_DOT', 'ROOT', 'ROOT_DOT', 'CWD', 'CWD_DOT'])
        assert.equal(
          claudeReached(run, `${place}_AGENTS_MARKER`),
          isolation === 'inherit' && above === '',
          `${name}: ${place}_AGENTS`,
        );
      return run;
    };
    const agentsFiles = await agentsMd('inherit-agents-md', 'inherit');
    const agentsStopped = await agentsMd('inherit-agents-md-stopped', 'inherit', 'Some text.');
    const agentsRestricted = await agentsMd('restricted-agents-md', 'restricted');
    // Not modelled: the user approved imports from outside cwd for this project.
    const approved = await execute(
      'claude',
      'inherit-approved-import',
      { isolation: 'inherit' },
      undefined,
      {
        subdir: 'pkg',
        unmodelled: true,
        env: ({ home }) => ({ HOME: movedHome({ home }) }),
        prepare: async ({ project, config }) => {
          await mkdir(join(project, '.git'));
          await writeFile(
            join(config, '.claude.json'),
            JSON.stringify({
              projects: { [project]: { hasClaudeMdExternalIncludesApproved: true } },
            }),
          );
          await canaries([
            [join(pkg(project), 'CLAUDE.md'), 'CWD_CLAUDE_MD', '%\n@../outside-cwd.md'],
            [join(project, 'outside-cwd.md'), 'OUTSIDE_CWD'],
          ]);
        },
      },
    );
    // Not modelled either, because detection reads no settings file: an output style, and the
    // added-directory opt-in from the user's settings.
    const notDetected = await execute(
      'claude',
      'inherit-not-detected',
      ({ outside }) => ({ isolation: 'inherit', addDirs: [outside] }),
      undefined,
      {
        unmodelled: true,
        env: ({ home }) => ({ HOME: movedHome({ home }) }),
        prepare: async ({ project, config }) => {
          await writeFile(
            join(config, 'settings.json'),
            JSON.stringify({
              env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' },
              outputStyle: 'project-style',
              // "Project instructions" in /config. By default, the project's CLAUDE.md stops AGENTS.md.
              pluginConfigs: {
                'agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } },
              },
            }),
          );
          await canaries([
            [join(project, 'AGENTS.md'), 'BESIDE_AGENTS'],
            [
              join(project, '.claude', 'output-styles', 'style.md'),
              'OUTPUT_STYLE',
              '---\nname: project-style\ndescription: Canary style.\n---\n%',
            ],
          ]);
        },
      },
    );
    for (const [name, run] of [
      ['claude-inherit-instructions', instructions],
      ['claude-inherit-markdown', markdown],
      ['claude-inherit-extensions', extended],
      ['claude-inherit-linked-worktree', linked],
      ['claude-inherit-nested-worktree', nested],
      ['claude-inherit-agents-md', agentsFiles],
      ['claude-inherit-agents-md-stopped', agentsStopped],
      ['claude-restricted-agents-md', agentsRestricted],
      ['claude-inherit-approved-import', approved],
      ['claude-inherit-not-detected', notDetected],
    ])
      report.cases.push({ name, version: run.version, ...run.detection });
    const restored = await execute(
      'claude',
      'explicit-opt-ins',
      ({ plugin, hookDefinition, serverFile, outside }) => ({
        tools: ['Read', 'Write', 'Bash'],
        appendSystemPrompt: 'EXPLICIT_PROMPT_MARKER',
        settings: { hooks: { SessionStart: hookDefinition('explicit') } },
        plugins: [plugin],
        addDirs: [outside],
        mcpServers: { fixture: { command: process.execPath, args: [serverFile] } },
      }),
    );
    assert.equal(restored.hooks.trim(), 'explicit');
    assert(restored.init.tools.includes('Bash'));
    assert(restored.init.tools.includes('Read'));
    assert(
      restored.init.mcp_servers.some(
        (server) => server.name === 'fixture' && server.status === 'connected',
      ),
    );
    assert(restored.init.plugins.some((plugin) => plugin.name === 'isolation-fixture'));
    assert(JSON.stringify(restored.bodies).includes('EXPLICIT_PROMPT_MARKER'));
    report.cases.push({
      name: 'claude-explicit-opt-ins',
      settingsHook: true,
      mcpServer: true,
      plugin: true,
      appendPrompt: true,
      namedBashTool: true,
    });
    const denied = await execute(
      'claude',
      'outside-denied',
      { tools: ['Read'] },
      ({ outside }) => ({ name: 'Read', input: { file_path: join(outside, 'file.txt') } }),
    );
    assert(!JSON.stringify(denied.bodies).includes('OUTSIDE_CONTENT_MARKER'));
    const allowed = await execute(
      'claude',
      'outside-allowed',
      ({ outside }) => ({ tools: ['Read'], addDirs: [outside] }),
      ({ outside }) => ({ name: 'Read', input: { file_path: join(outside, 'file.txt') } }),
    );
    assert(JSON.stringify(allowed.bodies).includes('OUTSIDE_CONTENT_MARKER'));
    assertAddedDirExcluded(allowed);
    const protectedWrite = await execute(
      'claude',
      'protected-write',
      { tools: ['Write'] },
      ({ cwd }) => ({
        name: 'Write',
        input: { file_path: join(cwd, '.claude', 'settings.json'), content: 'REPLACED' },
      }),
    );
    assert(protectedWrite.settingsUnchanged);
    report.cases.push({
      name: 'claude-file-boundaries',
      outsideReadDenied: true,
      addedDirectoryReadAllowed: true,
      protectedSettingsWriteDenied: true,
    });
    // Instructions, skills, commands and agents in an added directory (#386). Asserted: restricted
    // Claude loads none of them, in the request bodies or in the init listings, although the call has
    // the tools that make Claude list them. The init lists still carry the CLI's bundled entries, so
    // the test looks for the canary names, not for empty.
    const addedDirOptions =
      (extra) =>
      ({ outside }) => ({
        tools: extensionTools,
        addDirs: [outside],
        ...extra,
      });
    const readOutside = ({ outside }) => ({
      name: 'Read',
      input: { file_path: join(outside, 'file.txt') },
    });
    const addedRestricted = await execute(
      'claude',
      'added-dir-restricted',
      addedDirOptions({}),
      readOutside,
    );
    assert(JSON.stringify(addedRestricted.bodies).includes('OUTSIDE_CONTENT_MARKER'));
    assertAddedDirExcluded(addedRestricted);
    // Positive controls. A negative assertion would pass vacuously if a canary were malformed, so
    // these two runs must reach their canaries. They tie the contract to native opt-in and inherit
    // behavior: a failure here means Claude changed, not that quiet-choir regressed.
    const addedOptIn = await execute(
      'claude',
      'added-dir-restricted-claude-md-opt-in',
      addedDirOptions({}),
      readOutside,
      { env: () => ({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }) },
    );
    assert(
      claudeReached(addedOptIn, markers.addedClaudeMd),
      'CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD did not load the added directory CLAUDE.md',
    );
    const addedInherit = await execute(
      'claude',
      'added-dir-inherit',
      addedDirOptions({ isolation: 'inherit' }),
      readOutside,
    );
    const addedInheritOptIn = await execute(
      'claude',
      'added-dir-inherit-claude-md-opt-in',
      addedDirOptions({ isolation: 'inherit' }),
      readOutside,
      { env: () => ({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: 'true' }) },
    );
    assert(
      addedInherit.skills.includes(addedSkillName),
      'an inherit call did not list the added directory skill',
    );
    assert(
      claudeReached(addedInherit, markers.addedAgent) &&
        addedInherit.agents.includes(addedAgentName),
      'an inherit call did not list the added directory agent definition',
    );
    const addedFacts = (run) => ({
      claudeMdReachedRequest: claudeReached(run, markers.addedClaudeMd),
      dotClaudeClaudeMdReachedRequest: claudeReached(run, markers.addedDotClaudeMd),
      claudeLocalMdReachedRequest: claudeReached(run, markers.addedLocalMd),
      ruleReachedRequest: claudeReached(run, markers.addedRule),
      skillReachedRequest: claudeReached(run, markers.addedSkill),
      commandReachedRequest: claudeReached(run, markers.addedCommand),
      agentReachedRequest: claudeReached(run, markers.addedAgent),
      skillListed: run.skills.includes(addedSkillName),
      commandListed: run.slashCommands.includes(addedCommandName),
      agentListed: run.agents.includes(addedAgentName),
    });
    report.cases.push(
      {
        name: 'claude-added-dir-restricted',
        version: addedRestricted.version,
        addedDirInstructionsExcluded: true,
        addedDirSkillsExcluded: true,
        ...addedFacts(addedRestricted),
      },
      {
        name: 'claude-added-dir-restricted-claude-md-opt-in',
        version: addedOptIn.version,
        ...addedFacts(addedOptIn),
      },
      {
        name: 'claude-added-dir-inherit',
        version: addedInherit.version,
        ...addedFacts(addedInherit),
      },
      {
        name: 'claude-added-dir-inherit-claude-md-opt-in',
        version: addedInheritOptIn.version,
        ...addedFacts(addedInheritOptIn),
      },
    );
  }
  if (providers.includes('codex')) {
    const reached = (run, marker) => JSON.stringify(run.bodies).includes(marker);
    // Codex lists a skill as `- name: description (file: path)`, and 0.180.0 leaves the description
    // out. Its line in the list, not the description, shows that Codex offers the skill.
    const listed = (run, name) =>
      run.bodies
        .flatMap((body) => body.input ?? [])
        .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
        .flatMap((part) => (part.text ?? '').split('\n'))
        .some((line) => line.startsWith(`- ${name}: `) && line.endsWith(`/${name}/SKILL.md)`));
    // Codex wraps the loaded AGENTS.md files in a message headed with this text, so a blank file
    // (which has no marker to look for) still shows whether any instructions message was sent.
    const instructionsMessage = (run) => reached(run, 'AGENTS.md instructions for');
    const skillMarkers = [
      'userSkill',
      'nestedUserSkill',
      'homeAgentsSkill',
      'repoAgentsSkill',
      'repoCodexSkill',
    ];
    const skillNames = ['canary', 'nested', 'home-canary', 'repo-canary', 'legacy-canary'];
    // Skill and memory sources (#227), recorded rather than asserted in the cases that carry the
    // default canaries.
    const sourceFacts = (run) => ({
      userSkillReachedRequest: listed(run, 'canary'),
      nestedUserSkillReachedRequest: listed(run, 'nested'),
      homeAgentsSkillReachedRequest: listed(run, 'home-canary'),
      repoAgentsSkillReachedRequest: listed(run, 'repo-canary'),
      repoCodexSkillReachedRequest: listed(run, 'legacy-canary'),
      skillDescriptionsReachedRequest: skillMarkers.some((key) => reached(run, markers[key])),
      memorySummaryReachedRequest: reached(run, markers.memorySummary),
      memoryMdReachedRequest: reached(run, markers.memoryMd),
    });
    // instructions: 'none' (#130, #435): a private CODEX_HOME holding only auth.json,
    // project_doc_max_bytes=0 and skills.include_instructions=false. Asserted, because quiet-choir
    // promises this boundary. The unset call below is the positive control for each canary.
    const none = await execute('codex', 'codex-instructions-none', { instructions: 'none' });
    assert.equal(none.plan.codexHome, 'private');
    assert(none.plan.argv.includes('project_doc_max_bytes=0'));
    assert(!reached(none, markers.userAgents), 'user AGENTS.md reached a none call');
    assert(!reached(none, markers.projectAgents), 'project AGENTS.md reached a none call');
    for (const name of skillNames)
      assert(!listed(none, name), `skill ${name} was listed in a none call`);
    for (const key of skillMarkers)
      assert(!reached(none, markers[key]), `${key} reached a none call`);
    assert(
      none.configUnchanged,
      `a none call wrote to the real CODEX_HOME: ${JSON.stringify(none.configDiff)}`,
    );
    assert(none.authUnchanged, 'a none call changed auth.json');
    assert.deepEqual(none.warnings, []);
    report.cases.push({
      name: 'codex-instructions-none',
      version: none.version,
      explicitProviderReachedLocalApi: none.apiCalls > 0,
      userInstructionsReachedRequest: false,
      projectInstructionsReachedRequest: false,
      realCodexHomeUnchanged: true,
      authJsonUnchanged: true,
      ...sourceFacts(none),
    });
    // The limit of that boundary: a prompt that names a skill as $skill-name still loads its body
    // from the roots outside CODEX_HOME, unless skills.config disables that file. Recorded, so a
    // change in Codex shows as a fixture diff.
    const mention = 'Use $repo-canary, $home-canary and $legacy-canary.';
    const mentioned = await execute('codex', 'codex-instructions-none-skill-mention', {
      instructions: 'none',
      prompt: mention,
    });
    const disabled = await execute(
      'codex',
      'codex-instructions-none-skill-disabled',
      ({ home, cwd }) => ({
        instructions: 'none',
        prompt: mention,
        config: {
          'skills.config': [
            join(cwd, '.agents', 'skills', 'repo-canary'),
            join(home, '.agents', 'skills', 'home-canary'),
            join(cwd, '.codex', 'skills', 'legacy-canary'),
          ].map((directory) => ({ path: join(directory, 'SKILL.md'), enabled: false })),
        },
      }),
    );
    for (const [name, run] of [
      ['codex-instructions-none-skill-mention', mentioned],
      ['codex-instructions-none-skill-disabled', disabled],
    ])
      report.cases.push({
        name,
        version: run.version,
        homeAgentsSkillBodyReachedRequest: reached(run, skillBody('home-canary')),
        repoAgentsSkillBodyReachedRequest: reached(run, skillBody('repo-canary')),
        repoCodexSkillBodyReachedRequest: reached(run, skillBody('legacy-canary')),
      });
    const native = await execute('codex', 'codex-instructions-native', { instructions: 'native' });
    assert.equal(native.plan.codexHome, undefined);
    assert(reached(native, markers.userAgents), 'user AGENTS.md missed a native call');
    assert(reached(native, markers.projectAgents), 'project AGENTS.md missed a native call');
    report.cases.push({
      name: 'codex-instructions-native',
      version: native.version,
      userInstructionsReachedRequest: true,
      projectInstructionsReachedRequest: true,
      ...sourceFacts(native),
    });
    const codex = await execute('codex', 'codex-restricted');
    // Unset matches 'native'; Codex's native loading is the documented default.
    assert(reached(codex, markers.userAgents), 'user AGENTS.md missed an unset call');
    assert(reached(codex, markers.projectAgents), 'project AGENTS.md missed an unset call');
    for (const name of skillNames)
      assert(listed(codex, name), `skill ${name} was not listed in an unset call`);
    // The layout and blank-file facts below are recorded, not asserted: a change in Codex's native
    // instruction loading shows up as a fixture diff, and the metadata warning and doctor text
    // describe them. instructionsMessageReachedRequest is true here so a rewording of the header in
    // a future Codex shows up as a diff rather than silently turning the blank-file facts false.
    report.cases.push({
      name: 'codex-restricted',
      version: codex.version,
      inheritedProviderIgnored: true,
      explicitProviderReachedLocalApi: codex.apiCalls > 0,
      userInstructionsReachedRequest: reached(codex, markers.userAgents),
      projectInstructionsReachedRequest: reached(codex, markers.projectAgents),
      instructionsMessageReachedRequest: instructionsMessage(codex),
      ...sourceFacts(codex),
    });
    // Per-directory override precedence, and project discovery from a .git root down to cwd.
    const overrides = await execute('codex', 'codex-restricted-layout', {}, undefined, {
      subdir: 'pkg',
      prepare: async ({ project, config }) => {
        await mkdir(join(project, '.git'));
        await writeFile(join(project, 'pkg', 'AGENTS.md'), 'PKG_AGENTS_MARKER');
        await writeFile(join(project, 'AGENTS.override.md'), 'PROJECT_OVERRIDE_MARKER');
        await writeFile(join(config, 'AGENTS.override.md'), 'USER_OVERRIDE_MARKER');
      },
    });
    report.cases.push({
      name: 'codex-restricted-layout',
      version: overrides.version,
      userOverrideReachedRequest: reached(overrides, 'USER_OVERRIDE_MARKER'),
      userAgentsReplacedByOverride: !reached(overrides, markers.userAgents),
      projectOverrideReachedRequest: reached(overrides, 'PROJECT_OVERRIDE_MARKER'),
      projectAgentsReplacedByOverride: !reached(overrides, markers.projectAgents),
      gitRootToCwdReachedRequest: reached(overrides, 'PKG_AGENTS_MARKER'),
    });
    const empty = await execute('codex', 'codex-restricted-empty-override', {}, undefined, {
      prepare: async ({ project, config }) => {
        await writeFile(join(config, 'AGENTS.override.md'), '');
        await writeFile(join(project, 'AGENTS.override.md'), '');
      },
    });
    report.cases.push({
      name: 'codex-restricted-empty-override',
      version: empty.version,
      userAgentsReachedRequest: reached(empty, markers.userAgents),
      projectAgentsReachedRequest: reached(empty, markers.projectAgents),
    });
    // Whitespace-only files. 'blank' mixes spaces, tabs, LF and CRLF.
    const blank = '  \n\t\n   \r\n';
    const whitespace = await execute(
      'codex',
      'codex-restricted-whitespace-override',
      {},
      undefined,
      {
        prepare: async ({ project, config }) => {
          await writeFile(join(config, 'AGENTS.override.md'), blank);
          await writeFile(join(project, 'AGENTS.override.md'), blank);
        },
      },
    );
    report.cases.push({
      name: 'codex-restricted-whitespace-override',
      version: whitespace.version,
      userAgentsReachedRequest: reached(whitespace, markers.userAgents),
      projectAgentsReachedRequest: reached(whitespace, markers.projectAgents),
    });
    const whitespaceUser = await execute(
      'codex',
      'codex-restricted-whitespace-user-agents',
      {},
      undefined,
      {
        prepare: async ({ project, config }) => {
          await writeFile(join(config, 'AGENTS.md'), blank);
          await rm(join(project, 'AGENTS.md'));
        },
      },
    );
    report.cases.push({
      name: 'codex-restricted-whitespace-user-agents',
      version: whitespaceUser.version,
      instructionsMessageReachedRequest: instructionsMessage(whitespaceUser),
    });
    const whitespaceProject = await execute(
      'codex',
      'codex-restricted-whitespace-project-agents',
      {},
      undefined,
      {
        prepare: async ({ project, config }) => {
          await writeFile(join(project, 'AGENTS.md'), blank);
          await rm(join(config, 'AGENTS.md'));
        },
      },
    );
    report.cases.push({
      name: 'codex-restricted-whitespace-project-agents',
      version: whitespaceProject.version,
      instructionsMessageReachedRequest: instructionsMessage(whitespaceProject),
    });
    // Repository skill layout (#227). The Git root is project/pkg, so project (not HOME) sits above
    // the root; the call runs from project/pkg/mid/leaf.
    const skillLayout = await execute('codex', 'codex-restricted-skill-layout', {}, undefined, {
      subdir: 'pkg/mid/leaf',
      prepare: async ({ project }) => {
        const root = join(project, 'pkg'),
          mid = join(root, 'mid'),
          leaf = join(mid, 'leaf');
        await mkdir(join(root, '.git'));
        await skill(join(root, '.agents', 'skills'), 'root-canary', 'ROOT_AGENTS_SKILL_MARKER');
        await skill(join(mid, '.agents', 'skills'), 'mid-canary', 'MID_AGENTS_SKILL_MARKER');
        const leafSkills = join(leaf, '.agents', 'skills');
        await skill(leafSkills, 'leaf-canary', 'LEAF_AGENTS_SKILL_MARKER');
        await skill(leafSkills, '.hidden', 'DOT_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'g2/depth2', 'DEPTH2_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'g4/a/b/depth4', 'DEPTH4_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'g6/a/b/c/d/depth6', 'DEPTH6_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'g7/a/b/c/d/e/depth7', 'DEPTH7_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'g8/a/b/c/d/e/f/depth8', 'DEPTH8_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'outer', 'OUTER_AGENTS_SKILL_MARKER');
        await skill(leafSkills, 'outer/inner', 'INNER_AGENTS_SKILL_MARKER');
        await skill(join(root, '.codex', 'skills'), 'root-codex', 'ROOT_CODEX_SKILL_MARKER');
        await skill(join(leaf, '.codex', 'skills'), 'leaf-codex', 'LEAF_CODEX_SKILL_MARKER');
      },
    });
    report.cases.push({
      name: 'codex-restricted-skill-layout',
      version: skillLayout.version,
      aboveGitRootAgentsSkillReachedRequest: listed(skillLayout, 'repo-canary'),
      gitRootAgentsSkillReachedRequest: listed(skillLayout, 'root-canary'),
      intermediateAgentsSkillReachedRequest: listed(skillLayout, 'mid-canary'),
      cwdAgentsSkillReachedRequest: listed(skillLayout, 'leaf-canary'),
      dotDirectorySkillReachedRequest: listed(skillLayout, '.hidden'),
      depth2SkillReachedRequest: listed(skillLayout, 'depth2'),
      depth4SkillReachedRequest: listed(skillLayout, 'depth4'),
      depth6SkillReachedRequest: listed(skillLayout, 'depth6'),
      depth7SkillReachedRequest: listed(skillLayout, 'depth7'),
      depth8SkillReachedRequest: listed(skillLayout, 'depth8'),
      skillInsideSkillReachedRequest: listed(skillLayout, 'inner'),
      homeAgentsSkillReachedRequest: listed(skillLayout, 'home-canary'),
      aboveGitRootCodexSkillReachedRequest: listed(skillLayout, 'legacy-canary'),
      gitRootCodexSkillReachedRequest: listed(skillLayout, 'root-codex'),
      cwdCodexSkillReachedRequest: listed(skillLayout, 'leaf-codex'),
    });
    // Without a .git entry, and with HOME moved off the project's ancestors: whether the parent of
    // cwd and the former HOME still contribute .agents skills, and whether HOME is a skill root.
    const noGit = await execute('codex', 'codex-restricted-skill-no-git', {}, undefined, {
      subdir: 'pkg',
      env: ({ home }) => ({ HOME: join(home, 'user') }),
      prepare: async ({ home, project }) => {
        await skill(
          join(home, 'user', '.agents', 'skills'),
          'user-home',
          'MOVED_HOME_SKILL_MARKER',
        );
        await skill(join(project, 'pkg', '.agents', 'skills'), 'cwd', 'NO_GIT_CWD_SKILL_MARKER');
      },
    });
    report.cases.push({
      name: 'codex-restricted-skill-no-git',
      version: noGit.version,
      cwdAgentsSkillReachedRequest: listed(noGit, 'cwd'),
      parentAgentsSkillReachedRequest: listed(noGit, 'repo-canary'),
      nonHomeAncestorAgentsSkillReachedRequest: listed(noGit, 'home-canary'),
      homeAgentsSkillReachedRequest: listed(noGit, 'user-home'),
    });
    // CODEX_HOME memories with the feature explicitly enabled.
    const memories = await execute('codex', 'codex-restricted-memories-enabled', {
      config: { 'features.memories': true },
    });
    report.cases.push({
      name: 'codex-restricted-memories-enabled',
      version: memories.version,
      memorySummaryReachedRequest: reached(memories, markers.memorySummary),
      memoryMdReachedRequest: reached(memories, markers.memoryMd),
    });
    // Negative case: a Codex call that never reaches the local fake API makes execute() fail with the
    // reach message, and the explicit nested base_url does reach Codex (it points at a closed local
    // port). It does not prove that sibling fixture keys survive the merge; that is proven by
    // codex-restricted-memories-enabled above, which passes only features.memories and still reaches
    // the fixture provider. Asserted only; not a report case. Codex keeps retrying a refused
    // connection ("Reconnecting...") despite the zero retry settings, so the call gets a short
    // deadline and the timeout counts as not reaching the API.
    const closed = createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));
    await assert.rejects(
      execute(
        'codex',
        'codex-explicit-config-unreached',
        {
          config: { model_providers: { fixture: { base_url: `http://127.0.0.1:${port}/v1` } } },
        },
        undefined,
        { timeoutMs: 8000 },
      ),
      /did not reach the local fake API/u,
    );
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
