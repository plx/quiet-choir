import { createHash } from 'node:crypto';
import { testInvocation } from './harness-invocation.js';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, vi } from 'vitest';
import {
  probeHarnessContracts,
  readInheritedCodexConfig,
  testedHarnessVersions,
  CliHarness,
  type DoctorReport,
} from '../src/index.js';
import { doctorVerdictLine } from '../src/application/doctor.js';
import { setCommandLauncher } from '../src/cli/launcher.js';
import ConfigurationDoctor from '../src/commands/configuration/doctor.js';
import * as invocations from '../src/harnesses/invocation.js';
import { it as cliIt, type CapturedCommand, type CliCapture } from './setup/cli-capture.js';
import { cappedHang } from './setup/hang.js';

// Passes through to the real adapter, so one test can edit the argv the doctor receives.
vi.mock('../src/harnesses/invocation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof invocations>();
  return { ...actual, prepareInvocation: vi.fn(actual.prepareInvocation) };
});

const it = cliIt.extend<{
  /** Holds the fake executables, their call log and the Codex home. */
  directory: string;
}>({
  directory: async ({ stateDir }, use) => {
    await use(stateDir);
  },
});
afterEach(() => {
  vi.unstubAllEnvs();
});
const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const codexHelp =
  '--json --output-schema --ephemeral --config --image --profile --add-dir --ignore-user-config --ignore-rules';
const claudeHelp =
  '--effort <level> effort (choices: "low", "medium", "high", "xhigh", "max")\n  --permission-mode <mode> permissions (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")';
/** The first untested patch above the tested maximum, on the same major.minor. */
const untestedPatch = (provider: 'claude' | 'codex'): string => {
  const [major = '', minor = '', patch = ''] = testedHarnessVersions[provider].maximum.split('.');
  return `${major}.${minor}.${String(Number(patch) + 1)}`;
};
/** What codex-cli 0.180.0 and 0.160.0 print on stderr in the argv probe of a working installation. */
const codexNotices = [
  'WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries because CODEX_HOME resolves to "/tmp/probe/codex-home" under the system temporary directory "/tmp". Set CODEX_HOME to an existing writable directory outside the system temporary directory.',
  'WARNING: proceeding, even though we could not create PATH aliases: Refusing to create helper binaries under temporary dir "/tmp" (codex_home: AbsolutePathBuf("/tmp/probe/codex-home"))',
  'Warning: -c/--config for web_search is deprecated. Use --web-search <MODE>.',
  'Warning: -c/--config for model_reasoning_effort is deprecated. Use --effort <LEVEL>.',
].join('\n');
async function binary(
  directory: string,
  provider: 'claude' | 'codex',
  mode = 'ok',
): Promise<string> {
  const fixture = JSON.parse(
    await readFile(
      join(
        projectRoot,
        'test/fixtures/harness',
        provider === 'claude' ? 'claude-unknown-model.json' : 'codex-invalid-effort.json',
      ),
      'utf8',
    ),
  ) as { stdout: string };
  const path = join(directory, provider);
  await writeFile(
    path,
    `#!${process.execPath}
const fs = require('node:fs');
const a=process.argv.slice(2), parts=${JSON.stringify(mode)}.split('+'), mode=parts[0], provider=${JSON.stringify(provider)};
const has=(part)=>parts.includes(part), model=parts.find((part)=>part.startsWith('model-'));
fs.appendFileSync(${JSON.stringify(join(directory, 'calls'))},JSON.stringify({harness:provider,args:a})+'\\n');
if(mode==='hang') {${cappedHang}return;}
if(a.includes('--version')) {if(mode==='cleanup')require('node:child_process').spawn('/bin/sleep',['30'],{stdio:'ignore'}).unref();console.log(mode==='version'?'9.9.9':mode==='garbage'?'no version here':has('patch')?${JSON.stringify(untestedPatch(provider))}:${JSON.stringify(testedHarnessVersions[provider].minimum)});process.exit(0);}
if(a.includes('--help')) {console.log(${JSON.stringify(provider === 'claude' ? claudeHelp : codexHelp)}.replace(mode==='enums'?'xhigh':'not-found', 'ultra'));process.exit(0);}
if(a.includes('abc')) {console.error(mode==='hidden'?'unknown option --max-turns':"argument 'abc' is invalid. must be a number");process.exit(1);}
if(a.some(v=>v.includes('quiet-choir-missing-'))) {console.error('System prompt file not found');process.exit(1);}
const paths = a.filter(v=>v.startsWith('--image=')).map(v=>v.slice(8));
for(let i=0;i<a.length;i++) if(['--system-prompt-file','--append-system-prompt-file','--agents','--settings','--mcp-config'].includes(a[i])) paths.push(a[i+1]);
// The real programs start the server of the report tool and list its tools before the first request.
const tools=(provider==='claude'?JSON.parse(fs.readFileSync(a[a.indexOf('--mcp-config')+1],'utf8')).mcpServers['quiet-choir'].args:JSON.parse(a.find(v=>v.startsWith('mcp_servers.quiet-choir.args=')).slice(29)))[1];
paths.push(tools,tools+'/tools.json');
if(!has('no-tool')) fs.writeFileSync(tools+'/listed','');
if(provider==='codex') {paths.push(process.env.CODEX_HOME,process.env.CODEX_HOME+'/quiet-choir-probe.config.toml');if(fs.existsSync(process.env.CODEX_HOME+'/auth.json')) paths.push(process.env.CODEX_HOME+'/auth.json');}
fs.writeFileSync(${JSON.stringify(join(directory, `${provider}-paths`))},JSON.stringify(paths.map(path=>({path, mode:fs.statSync(path).mode&511}))));
if(provider==='codex'&&!(a.includes('model_reasoning_effort="bogus"')&&a.includes('--model')&&a[a.indexOf('--model')+1].startsWith('quiet-choir-nonexistent-'))) throw Error('probe could run inference');
if(provider==='claude'&&!a[a.indexOf('--model')+1].startsWith('claude-quiet-choir-nonexistent-')) throw Error('probe could run inference');
if(mode==='unknown') {console.error('unknown option --agents');process.exit(1);}
let out=${JSON.stringify(fixture.stdout)};
if(provider==='claude') out=out.replaceAll('claude-nonexistent-model-xyz',a[a.indexOf('--model')+1]);
if(mode==='auth') out=JSON.stringify({type:'result',is_error:true,subtype:'error',api_error_status:401,result:'Authentication failed',total_cost_usd:0});
if(mode==='cost') out=out.replace('"total_cost_usd":0','"total_cost_usd":0.25');
if(mode==='tokens') out=out.replace('"input_tokens":0','"input_tokens":1');
if(mode==='cache') out=out.replace('"cache_read_input_tokens":0','"cache_read_input_tokens":1');
if(has('warning')) console.error('Warning: unknown value ignored');
if(has('notices')) console.error(${JSON.stringify(codexNotices)});
if(mode==='enums'&&provider==='codex') out=out.replaceAll("'xhigh'", "'ultra'");
if(provider==='codex'&&model){
  // The server rejects the unknown model before the effort. model-first and model-other mirror
  // codex-cli 0.160.0 against the local fake API (test/doctor-contract.mjs), which prints a 404 as
  // prose without a parsed status, and the model-bare modes mirror 0.180.0, which prints only the
  // server's sentence; model-envelope is a synthetic JSON envelope carrying status 404.
  const q=String.fromCharCode(96), sent=a[a.indexOf('--model')+1], named=model==='model-other'||model==='model-bare-other'?'quiet-choir-nonexistent-other':sent;
  const text=model==='model-echo'||model==='model-echo-code'||model==='model-bare-echo'?'Invalid image for model '+q+named+q:model==='model-code'?'Unknown model: '+named:'The model '+q+named+q+' does not exist or you do not have access to it.';
  // model-chatgpt modes mirror how codex-cli 0.160.0 prints the ChatGPT-account refusal: the bare
  // server body has no status, an error envelope keeps its own.
  const account="The '"+(model==='model-chatgpt-other'?'quiet-choir-nonexistent-other':sent)+"' model is not supported when using Codex with a ChatGPT account.";
  const refusal=model==='model-chatgpt-envelope'||model==='model-chatgpt-401'?{type:'error',status:model==='model-chatgpt-401'?401:400,error:{type:'invalid_request_error',message:account}}:{detail:account};
  const error=model.startsWith('model-chatgpt')?JSON.stringify(refusal):model==='model-envelope'||model==='model-code'||model==='model-echo-code'?JSON.stringify({type:'error',error:{type:'invalid_request_error',code:model==='model-echo-code'?'invalid_image':'model_not_found',message:text,param:null},status:404}):model.startsWith('model-bare')?text:'unexpected status 404 Not Found: '+text+', url: http://127.0.0.1:12345/v1/responses';
  out=[{type:'thread.started',thread_id:'00000000-0000-4000-8000-000000000000'},{type:'item.completed',item:{id:'item_0',type:'error',message:'Model metadata for '+q+sent+q+' not found. Defaulting to fallback metadata; this can degrade performance and cause issues.'}},{type:'turn.started'},{type:'error',message:error},{type:'turn.failed',error:{message:error}}].map((line)=>JSON.stringify(line)).join('\\n')+'\\n';
}
if(provider==='codex'&&(has('tokens')||has('output'))) out=out.replace('{"type":"turn.failed",','{"type":"turn.failed","usage":{"input_tokens":'+(has('tokens')?1:0)+',"cached_input_tokens":0,"output_tokens":'+(has('output')?1:0)+'},');
if(provider==='codex'&&a.includes('exec')&&(mode==='linger'||(mode==='plugin-sync'&&!a.includes('features.plugins=false')))) require('node:child_process').spawn('/bin/sleep',['5'],{stdio:'ignore'}).unref();
process.stdout.write(out);process.exit(1);
`,
    { mode: 0o700 },
  );
  return path;
}

it('runs five checks per harness using full adapter argv and proves zero inference before cleanup', async ({
  directory,
}) => {
  await writeFile(
    join(directory, 'config.toml'),
    'model="configured-model"\nmodel_reasoning_effort="xhigh"\n',
  );
  await writeFile(join(directory, 'auth.json'), 'private-auth-copy', { mode: 0o600 });
  const report = await probeHarnessContracts({
    claudeBinary: await binary(directory, 'claude'),
    codexBinary: await binary(directory, 'codex'),
    codexHome: directory,
  });
  expect(report.ok, JSON.stringify(report.checks)).toBe(true);
  expect(report.zeroInference).toBe(true);
  expect(report.checks).toHaveLength(10);
  expect(report.inherited).toMatchObject({
    model: 'configured-model',
    effort: 'xhigh',
    profile: null,
  });
  const calls = (await readFile(join(directory, 'calls'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { harness: string; args: string[] });
  const claude = calls.find(
    (call) => call.harness === 'claude' && call.args.includes('--mcp-config'),
  )?.args;
  const codex = calls.find(
    (call) =>
      call.harness === 'codex' && call.args.includes('mcp_servers.quiet-choir.required=true'),
  )?.args;
  expect(claude).toEqual(
    expect.arrayContaining([
      '--model',
      '--effort',
      '--agent',
      '--agents',
      '--restricted',
      '--strict-mcp-config',
      '--settings',
      '--fallback-model',
      '--add-dir',
      '--no-chrome',
    ]),
  );
  // The probe sends a fresh nonexistent model, never the configured one, beside the bogus effort.
  const codexArgs = codex ?? [];
  expect(codexArgs[codexArgs.indexOf('--model') + 1]).toMatch(/^quiet-choir-nonexistent-/u);
  expect(codex).not.toContain('configured-model');
  expect(codex).toContain('model_reasoning_effort="bogus"');
  expect(codex).toEqual(
    expect.arrayContaining([
      '--model',
      '--profile',
      'quiet-choir-probe',
      '--strict-config',
      'sandbox_workspace_write.network_access=false',
      'features.plugins=false',
    ]),
  );
  // The profile probe needs the inherited role restricted isolation would skip.
  expect(codex).not.toContain('--ignore-user-config');
  expect(codex).not.toContain('--ignore-rules');
  expect(codex?.slice(-2)).toEqual(['--', '-']);
  for (const provider of ['claude', 'codex']) {
    const files = JSON.parse(await readFile(join(directory, `${provider}-paths`), 'utf8')) as {
      path: string;
      mode: number;
    }[];
    for (const file of files) {
      expect([0o600, 0o700]).toContain(file.mode);
      await expect(stat(file.path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }
  expect(await readFile(join(directory, 'auth.json'), 'utf8')).toBe('private-auth-copy');
  expect(JSON.stringify(report)).not.toContain('private-auth-copy');
});

it.for(['auth', 'cost', 'tokens', 'cache', 'unknown', 'warning'])(
  'fails the exact-argv check for %s',
  async (mode, { directory }) => {
    const report = await probeHarnessContracts({
      harness: 'claude',
      claudeBinary: await binary(directory, 'claude', mode),
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.check === 'argv')?.ok).toBe(false);
    expect(report.zeroInference).toBe(mode === 'warning');
  },
);
it.for(['claude', 'codex'] as const)(
  'fails the exact-argv check when %s does not start the report tool',
  async (provider, { directory }) => {
    const report = await probeHarnessContracts(
      await probeOptions(directory, provider, 'ok+no-tool'),
    );
    expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
    expect(argv(report)?.message).toMatch(
      /^The program did not start the report tool, through which a typed call answers\. Verified/u,
    );
    // It still spent nothing.
    expect(report.zeroInference).toBe(true);
  },
);
it.for(['claude', 'codex'] as const)('detects %s enum drift', async (provider, { directory }) => {
  const path = await binary(directory, provider, 'enums');
  const report = await probeHarnessContracts({
    harness: provider,
    claudeBinary: path,
    codexBinary: path,
    codexHome: directory,
  });
  expect(report.checks.find((check) => check.check === 'enums')?.ok).toBe(false);
  expect(report.ok).toBe(false);
});
it('detects hidden flag drift', async ({ directory }) => {
  const report = await probeHarnessContracts({
    harness: 'claude',
    claudeBinary: await binary(directory, 'claude', 'hidden'),
  });
  expect(report.checks.find((check) => check.check === 'hidden-flags')?.ok).toBe(false);
});
const callsLog = async (directory: string): Promise<string> =>
  readFile(join(directory, 'calls'), 'utf8');
const probeArgv = {
  claude: '--mcp-config',
  codex: 'mcp_servers.quiet-choir.required=true',
} as const;
const version = (report: DoctorReport) => report.checks.find((check) => check.check === 'version');
const argv = (report: DoctorReport) => report.checks.find((check) => check.check === 'argv');
const probeOptions = async (directory: string, provider: 'claude' | 'codex', mode: string) => ({
  harness: provider,
  claudeBinary: await binary(directory, 'claude', mode),
  codexBinary: await binary(directory, 'codex', mode),
  codexHome: directory,
});
it.for(['claude', 'codex'] as const)(
  'warns for an untested %s patch version, still runs the argv probe and stays usable',
  async (provider, { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, provider, 'patch'));
    expect(version(report)).toMatchObject({ status: 'warn', ok: true });
    expect(version(report)?.message).toContain('untested patch version');
    expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
    expect(await callsLog(directory)).toContain(probeArgv[provider]);
    expect(report).toMatchObject({
      ok: true,
      zeroInference: true,
      verdict: 'usable-with-warnings',
    });
    expect(report.warnings).toEqual([expect.stringContaining(`${provider} version:`)]);
    expect(report.harnesses[provider]?.version).toBe(untestedPatch(provider));
  },
);
it.for(['claude', 'codex'] as const)(
  'fails an untested %s patch version under strict and keeps the probe result',
  async (provider, { directory }) => {
    const report = await probeHarnessContracts({
      ...(await probeOptions(directory, provider, 'patch')),
      strict: true,
    });
    expect(version(report)).toMatchObject({ status: 'fail', ok: false });
    expect(version(report)?.message).toContain('--strict treats an untested patch version');
    expect(argv(report)?.status).toBe('pass');
    expect(report).toMatchObject({ ok: false, verdict: 'blocked', warnings: [] });
    expect(report.zeroInference).toBe(true);
  },
);
it.for([
  ['version', 'outside the tested range'],
  ['garbage', 'unparseable or prerelease version'],
] as const)(
  'blocks a %s mismatch but still runs the argv probe',
  async ([mode, phrase], { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', mode));
    expect(version(report)).toMatchObject({ status: 'fail', ok: false });
    expect(version(report)?.message).toContain(phrase);
    expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
    expect(await callsLog(directory)).toContain(probeArgv.codex);
    expect(report).toMatchObject({ ok: false, verdict: 'blocked', zeroInference: true });
  },
);
const enums = (report: DoctorReport) => report.checks.find((check) => check.check === 'enums');
it('passes the Codex invalid-effort rejection and compares the reported effort values', async ({
  directory,
}) => {
  const report = await probeHarnessContracts(await probeOptions(directory, 'codex', 'ok'));
  expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
  expect(argv(report)?.message).toContain('(invalid effort)');
  expect(enums(report)).toMatchObject({ status: 'pass', ok: true });
  expect(report).toMatchObject({ ok: true, zeroInference: true, verdict: 'ok' });
});
it.for(['model-first', 'model-bare', 'model-envelope', 'model-code'])(
  'accepts a %s rejection of the sentinel model and warns that effort values are unverified',
  async (mode, { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', mode));
    expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
    expect(argv(report)?.message).toContain('(sentinel model)');
    expect(enums(report)).toMatchObject({ status: 'warn', ok: true });
    expect(enums(report)?.message).toContain('enum drift unverified');
    expect(report).toMatchObject({
      ok: true,
      zeroInference: true,
      verdict: 'usable-with-warnings',
    });
    expect(report.warnings).toEqual([
      expect.stringContaining('codex enums: Effort values unavailable'),
    ]);
  },
);
it.for(['model-chatgpt', 'model-chatgpt-envelope'])(
  'accepts a %s refusal of the sentinel model and names the ChatGPT-account sign-in',
  async (mode, { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', mode));
    expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
    expect(argv(report)?.message).toContain('(sentinel model; ChatGPT-account sign-in)');
    expect(enums(report)).toMatchObject({ status: 'warn', ok: true });
    expect(enums(report)?.message).toContain('enum drift unverified');
    expect(report).toMatchObject({
      ok: true,
      zeroInference: true,
      verdict: 'usable-with-warnings',
    });
  },
);
it.for(['model-chatgpt-other', 'model-chatgpt-401', 'model-chatgpt+tokens'])(
  'fails a ChatGPT-account refusal that does not prove a free rejection (%s)',
  async (mode, { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', mode));
    expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
    expect(report).toMatchObject({ ok: false, zeroInference: false, verdict: 'blocked' });
  },
);
it('fails unverified Codex effort values under strict', async ({ directory }) => {
  const report = await probeHarnessContracts({
    ...(await probeOptions(directory, 'codex', 'model-first')),
    strict: true,
  });
  expect(argv(report)?.status).toBe('pass');
  expect(enums(report)).toMatchObject({ status: 'fail', ok: false });
  expect(enums(report)?.message).toContain('--strict treats unverified effort values');
  expect(report).toMatchObject({ ok: false, zeroInference: true, verdict: 'blocked' });
});
it.for(['model-other', 'model-bare-other'])(
  'fails a Codex model rejection that names a different model (%s)',
  async (mode, { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', mode));
    expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
    expect(argv(report)?.message).toContain(
      'Expected zero-cost 400 invalid effort or 400/404 unknown sentinel model',
    );
    expect(enums(report)?.status).toBe('fail');
    expect(report).toMatchObject({ ok: false, zeroInference: false, verdict: 'blocked' });
  },
);
it.for(['model-echo', 'model-bare-echo'])(
  'fails a Codex rejection that only echoes the sentinel model (%s)',
  async (mode, { directory }) => {
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', mode));
    expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
    expect(enums(report)?.status).toBe('fail');
    expect(report.warnings).toEqual([]);
    expect(report).toMatchObject({ ok: false, zeroInference: false, verdict: 'blocked' });
  },
);
it('fails a Codex envelope that echoes the sentinel model under a different error code', async ({
  directory,
}) => {
  const report = await probeHarnessContracts(
    await probeOptions(directory, 'codex', 'model-echo-code'),
  );
  expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
  expect(report).toMatchObject({ ok: false, zeroInference: false, verdict: 'blocked' });
});
it.for([
  ['ok', 'tokens'],
  ['ok', 'output'],
  ['model-first', 'tokens'],
  ['model-first', 'output'],
  ['model-envelope', 'tokens'],
] as const)(
  'fails zero inference for a Codex %s rejection that reports %s',
  async ([mode, spend], { directory }) => {
    const report = await probeHarnessContracts(
      await probeOptions(directory, 'codex', `${mode}+${spend}`),
    );
    expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
    expect(report).toMatchObject({ ok: false, zeroInference: false });
  },
);
it('rejects invalid Codex config with a redacted error before spawning the argv probe', async ({
  directory,
}) => {
  const secret = 'sk-secret-doctor-preflight';
  await writeFile(join(directory, 'config.toml'), `experimental_bearer_token = "${secret}`);
  const report = await probeHarnessContracts(await probeOptions(directory, 'codex', 'ok'));
  expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
  expect(argv(report)?.message).toContain('Invalid TOML in Codex configuration');
  expect(JSON.stringify(report)).not.toContain(secret);
  expect(report.checks.map((check) => check.message).join('\n')).not.toContain(secret);
  expect(await callsLog(directory)).not.toContain(probeArgv.codex);
});
it.for([
  {
    argument: 'model',
    drop: (args: string[]) => args.splice(args.indexOf('--model'), 2),
  },
  {
    argument: 'effort',
    drop: (args: string[]) =>
      args.splice(
        args.findIndex((arg) => arg.startsWith('model_reasoning_effort=')),
        1,
      ),
  },
])(
  'probes nothing when the Codex adapter drops its $argument argument',
  async (row, { directory }) => {
    const actual = await vi.importActual<typeof invocations>('../src/harnesses/invocation.js');
    vi.mocked(invocations.prepareInvocation).mockImplementationOnce(async (...request) => {
      const invocation = await actual.prepareInvocation(...request);
      expect(row.drop(invocation.args).join(' ')).toMatch(/model/u);
      return invocation;
    });
    const report = await probeHarnessContracts(await probeOptions(directory, 'codex', 'ok'));
    expect(argv(report)).toMatchObject({
      status: 'fail',
      ok: false,
      message: `Doctor could not locate the adapter ${row.argument} argument.`,
    });
    // The other checks still report, and no call that could reach inference was made.
    expect(report.checks.map(({ check }) => check).sort()).toEqual([
      'argv',
      'enums',
      'hidden-flags',
      'inherited-defaults',
      'version',
    ]);
    expect(version(report)).toMatchObject({ status: 'pass', ok: true });
    expect(await callsLog(directory)).not.toContain(probeArgv.codex);
    expect(report).toMatchObject({ ok: false, zeroInference: false, verdict: 'blocked' });
  },
);
it('fails the Codex argv check on a stderr warning but keeps zero inference', async ({
  directory,
}) => {
  const report = await probeHarnessContracts(
    await probeOptions(directory, 'codex', 'model-first+warning'),
  );
  expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
  expect(report.zeroInference).toBe(true);
});
it('passes the Codex argv check despite the stderr notices of a working installation', async ({
  directory,
}) => {
  const report = await probeHarnessContracts(
    await probeOptions(directory, 'codex', 'model-bare+notices'),
  );
  expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
  expect(argv(report)?.message).not.toMatch(/warning/iu);
  const other = await probeHarnessContracts(
    await probeOptions(directory, 'codex', 'ok+notices+warning'),
  );
  expect(argv(other)).toMatchObject({ status: 'fail', ok: false });
  expect(argv(other)?.message).toContain('process/stderr warning: Warning: unknown value ignored');
  expect(argv(other)?.message).not.toContain('deprecated');
});
it('passes the Codex argv check when disabling plugins leaves no process group member', async ({
  directory,
}) => {
  // plugin-sync emulates codex-cli 0.160.0: a detached-in-group curated-plugin sync outlives the
  // leader unless the plugins feature is off.
  const report = await probeHarnessContracts(await probeOptions(directory, 'codex', 'plugin-sync'));
  expect(argv(report)).toMatchObject({ status: 'pass', ok: true });
  expect(argv(report)?.message).not.toContain('Reaping');
  expect(report.zeroInference).toBe(true);
});
it('fails the Codex argv check on a leftover process group member but keeps zero inference', async ({
  directory,
}) => {
  const report = await probeHarnessContracts({
    ...(await probeOptions(directory, 'codex', 'linger')),
    killGraceMs: 200,
  });
  expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
  expect(argv(report)?.message).toContain(
    'process/stderr warning: Reaping leftover process group after leader exit.',
  );
  expect(report.zeroInference).toBe(true);
});
it('blocks an argv probe failure and still reports the probe check', async ({ directory }) => {
  const report = await probeHarnessContracts(await probeOptions(directory, 'claude', 'auth'));
  expect(argv(report)).toMatchObject({ status: 'fail', ok: false });
  expect(report).toMatchObject({ ok: false, verdict: 'blocked' });
  expect(await callsLog(directory)).toContain(probeArgv.claude);
});
it('retains an earlier cost failure across a later zero-cost provider', async ({ directory }) => {
  const report = await probeHarnessContracts({
    claudeBinary: await binary(directory, 'claude', 'cost'),
    codexBinary: await binary(directory, 'codex'),
    codexHome: directory,
  });
  expect(report.zeroInference).toBe(false);
  expect(
    report.checks.find((check) => check.harness === 'codex' && check.check === 'argv')?.ok,
  ).toBe(true);
});
it('bounds missing executables, timeouts, invalid deadlines, and cancellation', async ({
  directory,
}) => {
  const missing = await probeHarnessContracts({
    harness: 'codex',
    codexBinary: join(directory, 'missing'),
    codexHome: directory,
  });
  expect(missing.ok).toBe(false);
  expect(missing.zeroInference).toBe(false);
  expect(missing.checks).toHaveLength(5);
  expect(missing.verdict).toBe('blocked');
  expect(argv(missing)).toMatchObject({ status: 'fail', ok: false });
  expect(argv(missing)?.message).toContain('skipped');
  expect(argv(missing)?.message).toContain('did not answer --version');
  const timeout = await probeHarnessContracts({
    harness: 'codex',
    codexBinary: await binary(directory, 'codex', 'hang'),
    codexHome: directory,
    timeoutMs: 40,
  });
  expect(timeout.ok).toBe(false);
  await expect(probeHarnessContracts({ timeoutMs: 0 })).rejects.toThrow('positive bounded');
  await expect(probeHarnessContracts({ killGraceMs: 0 })).rejects.toThrow('positive bounded');
  await expect(
    probeHarnessContracts({ signal: AbortSignal.abort(new Error('stop')) }),
  ).rejects.toThrow('stop');
});

it('reads TOML strings, comments, native profiles, and legacy profile precedence without leaking other values', async ({
  directory,
}) => {
  await writeFile(
    join(directory, 'config.toml'),
    `model = 'base#model' # comment\nmodel_reasoning_effort="low"\nprofile="review"\nsecret="never-print"\n[profiles.review]\nmodel="legacy-model"\nmodel_reasoning_effort="max"\n`,
  );
  expect(await readInheritedCodexConfig(directory)).toMatchObject({
    model: 'legacy-model',
    effort: 'max',
    profile: 'review',
  });
  await writeFile(join(directory, 'review.config.toml'), 'model="native\\tmodel"\n');
  const native = await readInheritedCodexConfig(directory);
  expect(native).toMatchObject({
    model: 'native\tmodel',
    effort: 'low',
    files: [join(directory, 'config.toml'), join(directory, 'review.config.toml')],
  });
  expect(JSON.stringify(native)).not.toContain('never-print');
  await expect(readInheritedCodexConfig(directory, 'absent')).rejects.toThrow('no profile');
  await expect(readInheritedCodexConfig(directory, '../escape')).rejects.toThrow('Invalid');
  await writeFile(join(directory, 'config.toml'), 'secret="unterminated secret');
  await expect(readInheritedCodexConfig(directory)).rejects.toThrow('Invalid TOML');
  await expect(readInheritedCodexConfig(join(directory, 'config.toml'))).rejects.toThrow(
    'Cannot read',
  );
  expect(await readInheritedCodexConfig(join(directory, 'empty'))).toEqual({
    files: [],
    profile: null,
    model: null,
    effort: null,
  });
});
it('exports version discovery with nonfatal diagnostics and cancellation', async ({
  directory,
}) => {
  const request = {
    harness: 'codex' as const,
    cwd: directory,
    options: { prompt: '' },
    outputSchema: null,
  };
  const harness = new CliHarness({ codexBinary: await binary(directory, 'codex') });
  expect(
    await harness.metadata(request, testInvocation(new AbortController().signal)),
  ).toMatchObject({
    version: '0.157.1',
  });
  const missing = await new CliHarness({ codexBinary: join(directory, 'missing') }).metadata(
    request,
    testInvocation(new AbortController().signal),
  );
  expect(missing.version).toBeNull();
  expect(missing.warnings?.[0]).toContain('failed');
  await expect(
    harness.metadata(request, testInvocation(AbortSignal.abort(new Error('cancelled')))),
  ).rejects.toThrow('cancelled');
});
async function runDoctor(
  directory: string,
  cli: CliCapture,
  provider: 'claude' | 'codex',
  mode: string,
  extra: readonly string[] = [],
): Promise<CapturedCommand> {
  return cli.run(ConfigurationDoctor, [
    '--harness',
    provider,
    `--${provider}-binary`,
    await binary(directory, provider, mode),
    '--codex-home',
    directory,
    ...extra,
  ]);
}
it.for([
  ['ok', [], 'ok', 'ok'],
  ['warning', [], 'blocked', 'fail'],
  ['patch', [], 'usable-with-warnings', 'ok'],
  ['patch', ['--strict'], 'blocked', 'fail'],
  ['version', [], 'blocked', 'fail'],
  ['garbage', [], 'blocked', 'fail'],
  ['auth', [], 'blocked', 'fail'],
] as const)(
  'prints machine-readable doctor JSON and exits nonzero only when blocked (%s %j)',
  async ([mode, extra, verdict, outcome], { directory, cli }) => {
    const { stdout, error } = await runDoctor(directory, cli, 'claude', mode, ['--json', ...extra]);
    const report = JSON.parse(stdout) as DoctorReport;
    expect(report.verdict).toBe(verdict);
    expect(report.ok).toBe(outcome === 'ok');
    expect(report.warnings).toHaveLength(verdict === 'usable-with-warnings' ? 1 : 0);
    expect(report.checks).toHaveLength(5);
    if (outcome === 'ok') expect(error).toBeUndefined();
    else expect(error).toMatchObject({ oclif: { exit: 1 } });
  },
);
it('names the launcher of this invocation in the blocked verdict line', async ({
  directory,
  cli,
}) => {
  const report = { verdict: 'blocked', checks: [], harnesses: {} } as const;
  expect(doctorVerdictLine(report, ['/opt/node', '/checkout with space/bin/run.js'])).toBe(
    "blocked: fix the FAIL checks above, then rerun `/opt/node '/checkout with space/bin/run.js' configuration doctor`",
  );
  expect(doctorVerdictLine(report)).toContain('rerun `quiet-choir configuration doctor`');
  // The command passes on the launcher that `launchCli` recorded.
  setCommandLauncher(['/opt/node', '/checkout/bin/run.js']);
  try {
    const { stdout } = await runDoctor(directory, cli, 'claude', 'auth');
    expect(stdout.split('\n').at(-1)).toBe(
      'blocked: fix the FAIL checks above, then rerun `/opt/node /checkout/bin/run.js configuration doctor`',
    );
  } finally {
    setCommandLauncher(undefined);
  }
});
it.for([
  ['ok', [], /^ok$/u, undefined],
  [
    'patch',
    [],
    /^usable with warnings: .*untested patch version.*npm run test:contract/u,
    undefined,
  ],
  ['patch', ['--strict'], /^blocked: .*--strict.*npm run test:contract/u, 1],
  ['version', [], /^blocked: .*quiet-choir configuration doctor/u, 1],
  [
    'model-first',
    [],
    /^usable with warnings: codex effort values are unverified because the server rejected the sentinel model .*\(or pass --strict/u,
    undefined,
  ],
  [
    'model-first',
    ['--strict'],
    /^blocked: codex effort values are unverified .*--strict treats that as a failure \(or rerun without --strict\)$/u,
    1,
  ],
  [
    'patch+model-first',
    [],
    /^usable with warnings: codex \S+ is an untested patch version; .*test:contract.*; codex effort values are unverified/u,
    undefined,
  ],
] as const)(
  'ends text output with the verdict line and next command (%s %j)',
  async ([mode, extra, last, exit], { directory, cli }) => {
    const { stdout, error } = await runDoctor(directory, cli, 'codex', mode, extra);
    const output = stdout.split('\n');
    expect(output.at(-1)).toMatch(last);
    expect(output.slice(0, -1)).toHaveLength(5);
    expect(output[0]).toMatch(/^(PASS|WARN|FAIL) codex version: /u);
    if (mode === 'patch' && extra.length === 0) expect(output[0]).toMatch(/^WARN /u);
    if (mode === 'patch' && extra.length === 1) expect(output[0]).toMatch(/^FAIL /u);
    if (mode.includes('model-first'))
      expect(output).toContainEqual(
        expect.stringMatching(
          extra.length ? /^FAIL codex enums: Effort values unavailable/u : /^WARN codex enums: /u,
        ),
      );
    if (exit === undefined) expect(error).toBeUndefined();
    else expect(error).toMatchObject({ oclif: { exit } });
  },
);

it.skipIf(process.platform === 'win32')(
  'rejects native process cleanup warnings during contract discovery',
  async ({ directory }) => {
    const report = await probeHarnessContracts({
      harness: 'claude',
      claudeBinary: await binary(directory, 'claude', 'cleanup'),
    });
    expect(report.ok).toBe(false);
    expect(report.checks[0]?.message).toContain('process warnings');
  },
);

it('names user-level Codex instruction files in the inherited-defaults check without leaking contents', async ({
  directory,
}) => {
  const home = join(directory, 'codex-home');
  await mkdir(home);
  // Keep the real ~/.agents/skills out of the user-level sources.
  vi.stubEnv('HOME', join(directory, 'user-home'));
  const options = {
    harness: 'codex',
    codexBinary: await binary(directory, 'codex'),
    codexHome: home,
  } as const;
  const check = (report: DoctorReport) =>
    report.checks.find((entry) => entry.check === 'inherited-defaults');

  const absent = await probeHarnessContracts(options);
  expect(check(absent)?.ok).toBe(true);
  expect(check(absent)?.message).toContain('No user-level instruction files were found.');
  expect(absent.codexInstructions).toEqual([]);

  const canary = 'DOCTOR_AGENTS_CANARY_3310';
  await writeFile(join(home, 'AGENTS.md'), canary);
  const present = await probeHarnessContracts(options);
  const message = check(present)?.message ?? '';
  expect(check(present)?.ok).toBe(true);
  expect(message).toContain(join(home, 'AGENTS.md'));
  expect(message).toContain('AGENTS.override.md');
  expect(message).toContain('Codex still loads');
  expect(message).not.toContain('restricted calls ignore user configuration');
  expect(present.codexInstructions).toEqual([
    {
      scope: 'user',
      kind: 'agents',
      path: join(home, 'AGENTS.md'),
      sha256: createHash('sha256').update(canary).digest('hex'),
    },
  ]);
  expect(JSON.stringify(present)).not.toContain(canary);
});

it('names inherit-only Claude instruction files in the inherited-defaults check without leaking contents', async ({
  directory,
}) => {
  const config = join(directory, 'claude-config');
  await mkdir(config);
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  // A HOME that is not an ancestor of the cwd keeps the host's ~/.claude/CLAUDE.md out.
  vi.stubEnv('HOME', join(directory, 'user-home'));
  const cwd = join(directory, 'claude-project');
  await mkdir(join(cwd, '.claude', 'rules'), { recursive: true });
  const options = {
    harness: 'claude',
    claudeBinary: await binary(directory, 'claude'),
    cwd,
  } as const;
  const check = (report: DoctorReport) =>
    report.checks.find((entry) => entry.check === 'inherited-defaults')?.message ?? '';

  const absent = check(await probeHarnessContracts(options));
  expect(absent).toContain('Restricted mode skips user/project settings');
  expect(absent).not.toContain('CLAUDE.md');
  expect(absent).toContain(
    'load skills, commands and agent definitions from their addDirs directories',
  );

  const canary = 'DOCTOR_CLAUDE_MD_CANARY_5521';
  await writeFile(join(config, 'CLAUDE.md'), canary);
  const report = await probeHarnessContracts(options);
  const message = check(report);
  expect(message).toContain(
    `Inherit-mode calls also load the instruction file ${join(config, 'CLAUDE.md')} (sha256 ${createHash('sha256').update(canary).digest('hex').slice(0, 12)}); restricted calls skip it.`,
  );
  expect(JSON.stringify(report)).not.toContain(canary);

  // Project files are named too; beyond five, the rest is only counted.
  for (const name of ['a', 'b', 'c', 'd', 'e'])
    await writeFile(join(cwd, '.claude', 'rules', `${name}.md`), name);
  const many = check(await probeHarnessContracts(options));
  expect(many).toContain(`${join('.claude', 'rules', 'd.md')} (sha256 `);
  expect(many).not.toContain(join('.claude', 'rules', 'e.md'));
  expect(many).toContain('), 1 more; restricted calls skip them.');
});

it('names CLAUDE.md files and only counts skills, commands and agent definitions of Claude', async ({
  directory,
}) => {
  const config = join(directory, 'claude-config');
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  vi.stubEnv('HOME', join(directory, 'user-home'));
  const cwd = join(directory, 'claude-project');
  await mkdir(cwd);
  const options = {
    harness: 'claude',
    claudeBinary: await binary(directory, 'claude'),
    cwd,
  } as const;
  const message = async () =>
    (await probeHarnessContracts(options)).checks.find(
      (entry) => entry.check === 'inherited-defaults',
    )?.message ?? '';
  const skill = async (name: string) => {
    await mkdir(join(config, 'skills', name), { recursive: true });
    await writeFile(join(config, 'skills', name, 'SKILL.md'), name);
  };

  await skill('one');
  expect(await message()).toContain(
    'Inherit-mode calls also load 1 skill, command or agent definition file; restricted calls skip it.',
  );
  for (const name of ['two', 'three', 'four', 'five']) await skill(name);
  await mkdir(join(config, 'commands'));
  await writeFile(join(config, 'commands', 'run.md'), '');
  await mkdir(join(config, 'agents'));
  await writeFile(join(config, 'agents', 'helper.md'), '');
  await writeFile(join(config, 'CLAUDE.md'), '');
  await writeFile(join(cwd, 'CLAUDE.md'), '');
  await writeFile(join(cwd, 'AGENTS.md'), '');
  const many = await message();
  expect(many).toContain(`the instruction files ${join(config, 'CLAUDE.md')} (sha256 `);
  expect(many).toContain(`${join('claude-project', 'CLAUDE.md')} (sha256 `);
  expect(many).toContain(`${join('claude-project', 'AGENTS.md')} (sha256 `);
  expect(many).toContain(
    ') and 7 skill, command or agent definition files; restricted calls skip them.',
  );
  expect(many).not.toContain('SKILL.md');
});
