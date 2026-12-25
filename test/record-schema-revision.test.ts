// Run records carry a schemaRevision (#167). A build refuses to rewrite a record with a newer
// revision or with top-level fields it does not know, because its parse strips them and the next
// compaction would delete them; reads tolerate both and report the hidden field names. Nested
// shapes are pinned too (#374): digests of the run-level and step JSON Schemas per revision.
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkResume,
  ConfigurationError,
  defineHarness,
  defineRoster,
  defineWorkflow,
  ExecError,
  FileRunStore,
  FixtureHarness,
  HarnessError,
  listPending,
  readRun,
  RunRefusedError,
  runWorkflow,
  summarizeUsage,
  writeAnswer,
  z,
  type ExecResult,
  type Harness,
  type HarnessFixtures,
  type JsonValue,
  type OwnedRunStore,
  type ProcessRunner,
  type RunRecord,
  type RunStore,
  type WorkflowClock,
} from '../src/index.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { FixtureProcessRunner } from '../src/harnesses/fixture-exec.js';
import { defineDecisionProvider, noul } from '../src/integrations/decision.js';
import { git } from '../src/std/exec.js';
import { rootCauseErrorKind } from '../src/workflow/loader/failure-kind.js';
import { fixturesFromRun } from '../src/workflow/loader/fixtures.js';
import { recordEventLines } from '../src/workflow/loader/event-follow.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { summarizeRunResult } from '../src/workflow/loader/run-result.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { rehearsalState } from '../src/workflow/loader/rehearsal.js';
import { JournalWriter } from '../src/workflow/runtime/journal.js';
import { cleanWorktrees } from '../src/workflow/runtime/worktree-clean.js';
import { recordedEngine } from '../src/workflow/runtime/engine.js';
import { digest } from '../src/workflow/runtime/json.js';
import { pollIdentityKey } from '../src/workflow/runtime/poll-identity.js';
import { profileGrantDigest, resolveCapabilities } from '../src/workflow/runtime/profiles.js';
import { ReplayDivergenceError } from '../src/workflow/runtime/run-errors.js';
import { failureOriginSchema } from '../src/workflow/runtime/step-error.js';
import {
  hiddenRecordFields,
  RECORD_FIELD_KEYS,
  recordSchemaDrift,
  recordSchemaJson,
  recordSchemaRefusalMessage,
  recordSchemaWarning,
  recordShapeSchemas,
  SUPPORTED_SCHEMA_REVISION,
} from '../src/workflow/runtime/record.js';
import { it as tracked } from './setup/state-dir.js';

// sha256 of JSON.stringify(sorted keys) for each released revision. A past revision is never
// edited in place: a new persisted field adds a revision and bumps SUPPORTED_SCHEMA_REVISION. A
// nested-only change repeats the previous key list but must pin new schema digests (below).
const revisionDigests: Readonly<Record<string, string>> = {
  '1': '80010b03d1fa34c4b824b0682b5138e0c19d138186fb659c38d46eab204992ec',
  // Revision 2 (#168) changed only nested shapes (runBudget, budgetStop), so it repeats the keys.
  '2': '80010b03d1fa34c4b824b0682b5138e0c19d138186fb659c38d46eab204992ec',
  // Revision 3 (#170) changed only the nested children shape (onError, settled), so it repeats them.
  '3': '80010b03d1fa34c4b824b0682b5138e0c19d138186fb659c38d46eab204992ec',
  // Revision 4 (#171) changed only nested shapes (capabilities claude.addDirRoots, request addDirs).
  '4': '80010b03d1fa34c4b824b0682b5138e0c19d138186fb659c38d46eab204992ec',
  // Revision 5 (#223) changed only the nested events shape (the wait.tolerated type).
  '5': '80010b03d1fa34c4b824b0682b5138e0c19d138186fb659c38d46eab204992ec',
  // Revision 6 (#226) added the top-level projectInstructions list.
  '6': '14ecaff04c78634fdbaaca9796e99503df2c253e4c7db6208169ca21b74a9b1a',
  // Revision 7 (#227) changed only the nested instruction source kind (claude-md), so it repeats 6.
  '7': '14ecaff04c78634fdbaaca9796e99503df2c253e4c7db6208169ca21b74a9b1a',
  // Revision 8 (#240) changed only nested shapes (children redefinitions, maps frame), so it repeats 7.
  '8': '14ecaff04c78634fdbaaca9796e99503df2c253e4c7db6208169ca21b74a9b1a',
  // Revision 9 (#247) changed only the nested capabilities shape (redacted.harnesses), so it repeats 8.
  '9': '14ecaff04c78634fdbaaca9796e99503df2c253e4c7db6208169ca21b74a9b1a',
  // Revision 10 (#284) added the top-level recoveryCause.
  '10': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 11 (#289) changed only a nested shape (question.rejections issues), so it repeats 10.
  '11': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 12 (#300) changed only the nested steps shape (failureHistory), so it repeats 11.
  '12': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 13 (#302) changed only the nested steps shape (mapItems), so it repeats 12.
  '13': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 14 (#311) changed only nested shapes (the configuration error kind), so it repeats 13.
  '14': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 15 (#317) changed only the nested steps shape (innerCommands), so it repeats 14.
  '15': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 16 (#337) changed only the nested exec summary shape (scrubEnv), so it repeats 15.
  '16': '01979d40f27afb4d663d424a519d1b89a7d840c34dfdb7f4d206d99bc60a27a5',
  // Revision 17 (#371) added the top-level generation.
  '17': '63118cf801b40577a65f3e26aa1197f0aa7566b1e98ecfd2781e2a8b984ae449',
  // Revision 18 (#577) added the top-level requireGrants.
  '18': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 19 (#579) changed only the nested capabilities shape (a roster entry's harness pin).
  '19': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 20 (#582) changed only the nested request summary shape (promptTemplate), so it repeats 19.
  '20': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 21 (#584) changed only the nested launch shape (package), so it repeats 20.
  '21': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 22 (#831) changed only the nested attempt history shape (failureOrigin), so it repeats 21.
  '22': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 23 (#760) changed only nested shapes of failed commands, so it repeats 22.
  '23': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 24 (#755, #515) changed only nested shapes of failures and events, so it repeats 23.
  '24': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 25 (#796, #768) changed only the nested settled failure and merge result, so it repeats 24.
  '25': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 26 (#436) changed only the nested instruction source kinds, so it repeats 25.
  '26': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 27 (#781, #780) changed only the nested role and recovery cause shapes, so it repeats 26.
  '27': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 28 (#883) changed only the nested instruction source kinds, so it repeats 27.
  '28': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 29 (#913) changed only the nested worktree cache shape (preparedPaths), so it repeats 28.
  '29': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 30 (#779, #745) changed only the nested role and request summary shapes, so it repeats 29.
  '30': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 31 (#764) changed only nested shapes of captured output, so it repeats 30.
  '31': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 32 (#24) changed only nested shapes of attempts and failures, so it repeats 31.
  '32': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 33 (#23) changed only nested shapes of the run budget and attempts, so it repeats 32.
  '33': '76e465c736a943b3ea1b9383259e31640509d566ce15046a1a9387fdd579846c',
  // Revision 34 (#773) added the top-level configuration, the settings of new checkouts by layer.
  '34': '9d1760ac115e2e2570c41047f1259310fd3187ed2dc48b010f72bcc73ff83b71',
  // Revision 35 (#939) changed only the nested shapes of steps, maps and children, so it repeats 34.
  '35': '9d1760ac115e2e2570c41047f1259310fd3187ed2dc48b010f72bcc73ff83b71',
  // Revision 36 (#773) changed only a nested shape (launch.policy.skipConfig), so it repeats 35.
  '36': '9d1760ac115e2e2570c41047f1259310fd3187ed2dc48b010f72bcc73ff83b71',
  // Revision 37 (#23) changed only nested shapes (the readTree of a checkout, and the spent of an
  // accepted report), so it repeats 36.
  '37': '9d1760ac115e2e2570c41047f1259310fd3187ed2dc48b010f72bcc73ff83b71',
  // Revision 38 (#950) changed only the nested failure kinds, so it repeats 37.
  '38': '9d1760ac115e2e2570c41047f1259310fd3187ed2dc48b010f72bcc73ff83b71',
  // Revision 39 (#23) changed only the nested shapes of agent attempts and of the retry policy, so it
  // repeats 38.
  '39': '9d1760ac115e2e2570c41047f1259310fd3187ed2dc48b010f72bcc73ff83b71',
};
// digest(readRun(...)) of the installed pre-revision fixture, computed on unmodified main 91a6d2f.
const preRevisionReadDigest = '714b6cb068de5c933b7ba04a26d1f931f589f7c9910f76f0e5c8cc493eb13016';
// digest(readRun(...)) of the installed revision-one fixture, computed on unmodified main 33b6eac.
const revisionOneReadDigest = '73d8cec57513dde827ab1ced2a31745af52b6c8af39dad13c3e4e391cfc43310';
// digest(readRun(...)) of the installed revision-two fixture, computed on unmodified main 9d054b4.
const revisionTwoReadDigest = '7c56687992acfa40d749086b301489e9babc93fc9be8f2db2a1bc29cdb1d02ae';
// digest(readRun(...)) of the installed revision-three fixture, computed on unmodified main 4c3ebf5.
const revisionThreeReadDigest = 'c2f4ad7fd501352343faa55e59b25ec9a70ef781f9849bc6282b90eb8b8c7fd0';
// digest(readRun(...)) of the installed revision-four fixture, computed on unmodified main 7fa2348.
const revisionFourReadDigest = '813c73ae37120ba658d75502e4a0757e6657a93d9f1e69ab41671716c4ebfc98';
// digest(readRun(...)) of the installed revision-five fixture, computed on unmodified main 6a05a54.
const revisionFiveReadDigest = 'b249d588cfd7dbcd1375f27b3dfccb9634b502ddd174c689ea2b4108cebadea0';
// digest(readRun(...)) of the installed revision-six fixture, computed on unmodified main 2c6be06.
const revisionSixReadDigest = 'aa4a92b3d3d284be8403ccbd2b3ad86cd048414202074063d95cbbf17089d855';
// digest(readRun(...)) of the installed revision-seven fixture, computed on unmodified main 61fb951.
const revisionSevenReadDigest = 'af4c0ae3367ad8f941f37a22168fa0ad06a33094d1c33abf816a13cb24d0d256';
// digest(readRun(...)) of the installed revision-eight fixture, computed on unmodified main b707169.
const revisionEightReadDigest = 'c00a217c100cb94e3d20a7bdac94c3afd7c38c11940c5dbbe5bf08877bf6895e';
// digest(readRun(...)) of the installed revision-nine fixture, computed on unmodified main 8acf024.
const revisionNineReadDigest = 'f7d0bbb8c91058abeb5c59fad047407a6120faa6ff8616f9acd26cf8cfafc230';
// digest(readRun(...)) of the installed revision-ten fixture, computed on unmodified main 7d02b96.
const revisionTenReadDigest = 'ef509d5e971ee33147455addee4c139aae9ca0d60b7bc20294d6dacfad4a9171';
// digest(readRun(...)) of the installed revision-eleven fixture, computed on unmodified main 943006c.
const revisionElevenReadDigest = 'b18862e839b487aa050160ae3b4eeea08bbc73c9d9a126634de4e9ceb6b0ffa8';
// digest(readRun(...)) of the installed revision-twelve fixture, computed on unmodified main b3ff960.
const revisionTwelveReadDigest = '2cb7aab642b978a2ed6fcceb5d0d139f8da680c27d83b17a4302d00a89e8f372';
// digest(readRun(...)) of the installed revision-thirteen fixture, computed on unmodified main ac17712.
const revisionThirteenReadDigest =
  'b05872c6c0627eb16e45d7b8b4eb649a7eceefef0878f8962aa638eca35e78f3';
// digest(readRun(...)) of the installed revision-fourteen fixture, computed on unmodified main d84b659.
const revisionFourteenReadDigest =
  '9c3dd6e794b3c2d923c5ed012ed2acc1d482947b4a143354cab46ac3de8aa7a5';
// digest(readRun(...)) of the installed revision-fifteen fixture, computed on unmodified main 5e1b8c0.
const revisionFifteenReadDigest =
  '6800d39fe25dc76f4660388cdb8138cd367ecbee24126e390e1c7f05168c6bc0';
// digest(readRun(...)) of the installed revision-sixteen fixture, computed on unmodified main 03ba2b5.
const revisionSixteenReadDigest =
  'c03e6499db22babe14b26645b8b37693c59242be9386ac0270af84875cea71e9';
// digest(readRun(...)) of the installed revision-seventeen fixture, computed on unmodified main ecebb3e.
const revisionSeventeenReadDigest =
  '167409e560da92cba6f55648d2f3bebbe9837346974ab3f8b08eda026e7a0db0';
// digest(readRun(...)) of the installed revision-eighteen fixture, computed on unmodified main 643f510.
const revisionEighteenReadDigest =
  'd0024a97445fa55447e034e498d2b78c07d893507a83e5c114fb41e2353709a8';
// digest(readRun(...)) of the installed revision-nineteen fixture, computed on unmodified main 85eb381.
const revisionNineteenReadDigest =
  '3ab6aab1a745e9812f9959ab091ddc77ad06df748ff5b9245da03990de25fa30';
// digest(readRun(...)) of the installed revision-twenty fixture, computed on unmodified main a3a9d6b.
const revisionTwentyReadDigest = '5bab275ae089d60b51d48e2dda40fce519589c8c94ab479ff51d10125dc6efa3';
// digest(readRun(...)) of the installed revision-twenty-one fixture, computed on unmodified main a67092f.
const revisionTwentyOneReadDigest =
  '7d8106830f81216c8270d284f7f781dc9aaeb17f4bc8bebd2e2321e70e88db2d';
// digest(fixturesFromRun(readRun(...))) of the same fixture, computed on the same unmodified main.
const revisionTwentyOneExportDigest =
  '7b6131c5503cec62ec0f150b471bcc5441ad760d8f89f87ea914e7e6b14336ef';
// digest(readRun(...)) of the installed revision-twenty-two fixture, computed on unmodified main 8858350.
const revisionTwentyTwoReadDigest =
  '8cbe14d6655ac370b4a7de1b506d12b0d05e8c5aa4a74dba35f530772f7dadbf';
// digest(fixturesFromRun(readRun(...))) of the same fixture, computed on the same unmodified main.
const revisionTwentyTwoExportDigest =
  '9153326f98b72ee482d83397973b5aed4fbb821d33fc55c05403f131bbbfaa17';
// digest(readRun(...)) of the installed cut-output fixture, and of the fixture file it exports, both
// computed on unmodified main 5645dc3.
const cutOutputReadDigest = 'c72af5dd4b1896489ce6d2f7f95efda2765a12fee7befc2f2dec753a36824aba';
const cutOutputExportDigest = '32a0df5c413561afac4b12bc6be80cc6e7ff72907b36404f9245fd8de5910053';
// digest(readRun(...)) of the installed failed-sessions fixture, computed on base 02f8fbb.
const failedSessionsReadDigest = 'fd5e4b9e29fe7dc30347a612594f340489ded0d4b39e9ed530de81857fa58b73';
// digest(readRun(...)) of the installed written-files fixture, computed on unmodified main 5645dc3.
const writtenFilesReadDigest = '45ebdf77fada9faf36e3e46d15ffad190b0d1c1d87a4ea6675bb100ab130fc6e';
// digest(readRun(...)) of the installed revision-twenty-three fixture, computed on unmodified main a4fd4a2.
const revisionTwentyThreeReadDigest =
  '2d7aff703c64c3eae8cdf22c2f08447b0353984c2203ffe624552ad3830200d9';
// digest(readRun(...)) of the installed settled-merges fixture, computed on unmodified main effb37c.
const settledMergesReadDigest = 'a4016d24a548f250e70954fdba1994d481933dcb7a103824a595a46e8d917eae';
// digest(readRun(...)) of the installed instruction-sources fixture, computed on unmodified main 2ffd18f.
const instructionSourcesReadDigest =
  'ada8883149f88b9b19ba6a5c8f863e7db3ac73d0dbb684fbef204c80ae848061';
// digest(readRun(...)) of the installed codex-roles fixture, computed on unmodified main dacd93b.
const codexRolesReadDigest = '7a12621aee59823b91b352568dd416dc091026a136072d966be1105f092d68d4';
// digest(readRun(...)) of the installed agent-definitions fixture, computed on unmodified base d75d88c.
const agentDefinitionsReadDigest =
  '5803e33101b2b184eec93dc7ab5f93ea931f17038a31d8b87c705711cc6bd4a6';
// digest(readRun(...)) of the installed prepared-worktree fixture, computed on unmodified main 5645dc3.
const preparedWorktreeReadDigest =
  'b7b793daf2c4c078a15d741f0cf56a30fa4816b82070ab7b8d0f443b9e7b3743';
// digest(readRun(...)) of the installed checkout-without-hooks fixture, computed on unmodified base 5785f0c.
const checkoutWithoutHooksReadDigest =
  '550d56ce954c5d461caedc3e3580664847fcf7179452443edcf33dbc1d8072fe';
// digest(readRun(...)) of the installed launch-without-skip fixture, computed on unmodified main 2b99a79.
const launchWithoutSkipReadDigest =
  '7eb848b56d28a0ae0f0712a38175e16bed101cdf014dcf2dd506b5388e29db2a';
// digest(readRun(...)) of the installed network-roles fixture, computed on unmodified main 5645dc3.
const networkRolesReadDigest = '4913a4d0f9d32c661d1791901ef66d2f32d3b41eb8d57f9c1495f3f5649a1902';
// digest(readRun(...)) of the installed typed-answers fixture, computed on unmodified base 02f8fbb.
const typedAnswersReadDigest = '15cb3f2f503eb8a68957d48bc0d849cc0a387ac80ac62011f7b3ffd226d58baf';
// digest(readRun(...)) of the installed cancelled-item fixture, computed on unmodified base 855379f.
const cancelledItemReadDigest = '5b96816ee0975ae55ad34151b8a205929037fcc243ae7a160cfe0fef315d8613';
// digest(readRun(...)) of the installed saved-reports fixture, computed on unmodified base 9861072.
const savedReportsReadDigest = 'dad793868d9952062c20f6fdec8c3a9b7d279c919537fedcddc9cd53c39b0f6c';
// digest(readRun(...)) of the installed lost-network fixture, computed on unmodified base 9861072.
const lostNetworkReadDigest = 'e541127e53f96b1225d397a3c44803521745e9b2319b0d877f26e735212a9ce7';
// digest(readRun(...)) of the installed fresh-sessions fixture, computed on unmodified base d5b3819.
const freshSessionsReadDigest = '0b24592dd04c9fa456fcb79ee4597f32c802226881fa692a0aed5d7ddc450efa';

// Digests of the run-level (without steps) and step JSON Schemas (recordShapeSchemas) per revision,
// with the zod version that produced them. They start at revision 17: older revisions cannot be
// recomputed without their sources. A released revision's pin is never edited, except to re-pin an
// encoding-only change after a zod upgrade (see shapePinMessage).
const shapeDigests: Readonly<Record<string, { zod: string; run: string; steps: string }>> = {
  '17': {
    zod: '4.5.4',
    run: '563c2ce563e5f1fd7a6ac44d26f794fcf34701a74ef486cec88fffd3aa03cca0',
    steps: 'b8c0698a4791f24bc30576a4258b7631cb2dea80a3a6ddd17d830fc9a120bc79',
  },
  '18': {
    zod: '4.5.4',
    run: '867c70c593f1a2a038b9d3e0576fc9ffd8e3df316616abd6a0f714f7ff41f1db',
    steps: 'b8c0698a4791f24bc30576a4258b7631cb2dea80a3a6ddd17d830fc9a120bc79',
  },
  '19': {
    zod: '4.5.4',
    run: 'd28a13d7dfecf511cfbaf0bb483caef8e3f6fc65890a6873468eb0736b9e475c',
    steps: 'b8c0698a4791f24bc30576a4258b7631cb2dea80a3a6ddd17d830fc9a120bc79',
  },
  '20': {
    zod: '4.5.4',
    run: 'd28a13d7dfecf511cfbaf0bb483caef8e3f6fc65890a6873468eb0736b9e475c',
    steps: '37b78a978b4ed153dc6e76715de70e397b4db12812e6e7f794ff8b5ce5ff17cb',
  },
  '21': {
    zod: '4.5.4',
    run: 'fa3e766e6462e7e909803a11dade69afc3f72408cc7178e8cfa986244a4929f2',
    steps: '37b78a978b4ed153dc6e76715de70e397b4db12812e6e7f794ff8b5ce5ff17cb',
  },
  '22': {
    zod: '4.5.4',
    run: 'fa3e766e6462e7e909803a11dade69afc3f72408cc7178e8cfa986244a4929f2',
    steps: '86334862b3dbc08a937feba5d656675d23c892fc0efdf7b7e0270cdf27a5398c',
  },
  '23': {
    zod: '4.6.7',
    run: '37e2d96b2429443c1fb52883310b63956284fa7694057c17997955a7329dd6b4',
    steps: '0f113295e0cb0c2f8256d6cb0ae2e6d861733012222d9b9bb5338c2e5a27d1fb',
  },
  '24': {
    zod: '4.6.7',
    run: 'cb9b56071b92a2a5e6cb3fbba4becb89c93ccf29582b6a06ffc56fe7e0a433e7',
    steps: 'b416e0721efb7d55d9a2385fb77a557809c6f26e9e5c8f3979569a99e74bb273',
  },
  '25': {
    zod: '4.6.7',
    run: 'd358e4de6e18134908770b36d5153a1b3b4854c8ca4746fa91ec6a3213ca6a55',
    steps: '4835f00d26b405594a308bbb3b6c6486f60e27886b301a48dbedcefe73660a66',
  },
  '26': {
    zod: '4.6.7',
    run: '3505935c6fe199172d6a3bbd48e1ccaf5694602090051f5b885a603258e76c7f',
    steps: '4835f00d26b405594a308bbb3b6c6486f60e27886b301a48dbedcefe73660a66',
  },
  '27': {
    zod: '4.6.7',
    run: 'a360e06b328c7bf2ab7797e1e33473ef5c5f33d6bab10a9583b9308ea02117f6',
    steps: '4835f00d26b405594a308bbb3b6c6486f60e27886b301a48dbedcefe73660a66',
  },
  '28': {
    zod: '4.6.7',
    run: 'c3ea9e088c8e0f815fa0ce4161f706646c618bd0ff47083cd64533f44b4a8465',
    steps: '4835f00d26b405594a308bbb3b6c6486f60e27886b301a48dbedcefe73660a66',
  },
  '29': {
    zod: '4.6.7',
    run: '33e8cacbae9a464a77b3b3f2d5242dccb02ad4f29a4f46bdac0e348e7de257bb',
    steps: '4835f00d26b405594a308bbb3b6c6486f60e27886b301a48dbedcefe73660a66',
  },
  '30': {
    zod: '4.6.7',
    run: 'fda3fa872a55c488937bfc4adacc1aa322595d5240746cd89c505b30a5553ecc',
    steps: '325af08736b4ead0d76e816e7c7eba4f5a012fd663001027245a20be6e1078af',
  },
  '31': {
    zod: '4.6.7',
    run: 'dcbaf0d3b1f2fc007694970c31f1b3e575cac184a4c156d2a4ad86d67b31e8a7',
    steps: '69c0b6ca2576575e250a523fe692fd7b345b1aefa32b04eab647314de10a4059',
  },
  '32': {
    zod: '4.6.7',
    run: 'a2ed8588acbb220d9bf60ef9ed1607e0fe2d8a84ff13f9de51efbbedd949aa0e',
    steps: '1327e48b6cfc54143394ce818d8d3a16e8811dcada0e623ae06ebe13cdb63fe5',
  },
  '33': {
    zod: '4.6.7',
    run: 'eb93ec75b2cf538f52f8c89de3f8d9e4e0c67c2782213f8779ef6f78aa4464c9',
    steps: 'e4a6b8fa3539521ae176eecfa4a0c2cee76986ad25bdf6b2012a99f02ece69c5',
  },
  '34': {
    zod: '4.6.7',
    run: '24e75cda75232e002e9a8b0e46e7e06bf6ea80b057b03234bfd89cd168f87e91',
    steps: 'e4a6b8fa3539521ae176eecfa4a0c2cee76986ad25bdf6b2012a99f02ece69c5',
  },
  '35': {
    zod: '4.6.7',
    run: '9a94c63d9655d0fb342d9e2282c8cfeadff40356f959494927fd430f0046b9fb',
    steps: '1564414c985f8b847f5f8279e8ae3a484b1b72f250f7f927e4104a675ea9095a',
  },
  '36': {
    zod: '4.6.7',
    run: '7fd5639b4837c94fb85b160870a1f47ab6323eb6f8610aa294fce4073566851f',
    steps: '1564414c985f8b847f5f8279e8ae3a484b1b72f250f7f927e4104a675ea9095a',
  },
  '37': {
    zod: '4.6.7',
    run: '10cd75151ddb80c0e8871901e3c50fc34fcbd7e794e75aa41320510cc070821b',
    steps: '6202e64ce7a5f9fdc263bb0fb5c27ba33806615750d315d3319a581a778f46e9',
  },
  '38': {
    zod: '4.6.7',
    run: '7684edc66ef70527ee38a5a1309a05fa73923253fb11631c10f49b4b7a82b4d1',
    steps: 'd2a29487a30b213a23917f29395482b75c3fe3e71dd0b2f575d4c119f5515df8',
  },
  '39': {
    zod: '4.6.7',
    run: '6e4188849c2ee22ea205eb554d2e2ee647ce14d3d774448c308d32444c8eb93d',
    steps: '519bd194889eba0d3deecf42c61c591b700c83e97f6fd3529c462e7b618c8d1c',
  },
};
const FIRST_SHAPE_PIN = 17;

/** The assertion message for a shape digest that no longer matches its pin. */
function shapePinMessage(
  part: 'run' | 'steps',
  actual: string,
  pinnedZod: string,
  installedZod: string,
): string {
  const next = SUPPORTED_SCHEMA_REVISION + 1;
  const what =
    part === 'run'
      ? 'The run-level record schema (everything but steps, including schemas imported by record.ts)'
      : 'The step schema (stepSchema in record.ts, including schemas it imports)';
  const lines = [
    `${what} changed without a new schema revision.`,
    `Actual ${part} digest: ${actual}`,
    `If revision ${String(SUPPORTED_SCHEMA_REVISION)} is already released, a persisted shape change needs a revision: bump SUPPORTED_SCHEMA_REVISION in src/workflow/runtime/record.ts,`,
    `add revision ${String(next)} to test/fixtures/schema-revision/record-keys.json (repeat the key list for a nested-only change) with its key digest,`,
    `and add the printed run/steps digests and the installed zod version (${installedZod}) under '${String(next)}' in shapeDigests.`,
    `If revision ${String(SUPPORTED_SCHEMA_REVISION)} is not released yet (you bumped SUPPORTED_SCHEMA_REVISION in this change and are adding its pin), replace the run/steps digests under '${String(SUPPORTED_SCHEMA_REVISION)}' in shapeDigests with the printed ones instead of bumping again.`,
    `Never edit a released revision's pin. See docs/storage.md#record-schema-revision.`,
  ];
  if (pinnedZod !== installedZod)
    lines.push(
      `The installed zod (${installedZod}) differs from the pinned one (${pinnedZod}): if record.ts and the schemas it imports did not change, re-pin revision ${String(SUPPORTED_SCHEMA_REVISION)}'s run/steps digests and zod version in place, because that is an encoding change and not a new revision.`,
    );
  return lines.join('\n');
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'choir-schema-revision-'));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe('record key snapshot', () => {
  it('ties the record keys to SUPPORTED_SCHEMA_REVISION and pins every released revision', async () => {
    const { revisions } = JSON.parse(
      await readFile(
        new URL('./fixtures/schema-revision/record-keys.json', import.meta.url),
        'utf8',
      ),
    ) as { revisions: Record<string, string[]> };
    const numbers = Object.keys(revisions)
      .map(Number)
      .sort((a, b) => a - b);
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    expect(SUPPORTED_SCHEMA_REVISION).toBe(numbers.at(-1));
    // A new top-level field needs a new revision here and a bumped SUPPORTED_SCHEMA_REVISION.
    expect([...RECORD_FIELD_KEYS].sort()).toEqual(revisions[String(SUPPORTED_SCHEMA_REVISION)]);
    for (const revision of numbers) {
      const keys = revisions[String(revision)] ?? [];
      expect(keys).toEqual([...keys].sort());
      // An unpinned revision fails too: pin its digest when it is added.
      expect(sha256(JSON.stringify(keys)), `revision ${String(revision)}`).toBe(
        revisionDigests[String(revision)],
      );
      // A revision may repeat the previous key list when it only changes a nested run-level shape.
    }
    expect(RECORD_FIELD_KEYS).toContain('schemaRevision');
  });

  it('pins the nested run-level and step schema digests per revision', () => {
    const pinned = Object.keys(shapeDigests)
      .map(Number)
      .sort((a, b) => a - b);
    // A bump of SUPPORTED_SCHEMA_REVISION must add its pin.
    expect(
      pinned,
      `Pin revisions ${String(FIRST_SHAPE_PIN)} through ${String(SUPPORTED_SCHEMA_REVISION)} in shapeDigests: add the run/steps digests for the new revision.`,
    ).toEqual(
      Array.from(
        { length: SUPPORTED_SCHEMA_REVISION - FIRST_SHAPE_PIN + 1 },
        (_, index) => FIRST_SHAPE_PIN + index,
      ),
    );
    const pin = shapeDigests[String(SUPPORTED_SCHEMA_REVISION)];
    if (!pin) throw new Error('unreachable: contiguity checked above');
    const shapes = recordShapeSchemas();
    const installedZod = recordedEngine().zod;
    const run = digest(shapes.run);
    const steps = digest(shapes.step);
    expect(run, shapePinMessage('run', run, pin.zod, installedZod)).toBe(pin.run);
    expect(steps, shapePinMessage('steps', steps, pin.zod, installedZod)).toBe(pin.steps);
  });

  it('computes the same digests on every call', () => {
    const first = recordShapeSchemas();
    const second = recordShapeSchemas();
    expect(digest(second.run)).toBe(digest(first.run));
    expect(digest(second.step)).toBe(digest(first.step));
  });

  it('moves the digest for a nested addition, removal or type change but not a reorder', () => {
    const base = z.object({
      budget: z.object({ limit: z.number(), unit: z.string() }),
      name: z.string(),
    });
    const baseline = digest(recordSchemaJson(base));
    const variants = {
      addition: z.object({
        budget: z.object({ limit: z.number(), unit: z.string(), extra: z.boolean() }),
        name: z.string(),
      }),
      removal: z.object({ budget: z.object({ limit: z.number() }), name: z.string() }),
      typeChange: z.object({
        budget: z.object({ limit: z.string(), unit: z.string() }),
        name: z.string(),
      }),
      optionality: z.object({
        budget: z.object({ limit: z.number(), unit: z.string().optional() }),
        name: z.string(),
      }),
    };
    for (const [name, schema] of Object.entries(variants))
      expect(digest(recordSchemaJson(schema)), name).not.toBe(baseline);
    const reordered = z.object({
      name: z.string(),
      budget: z.object({ unit: z.string(), limit: z.number() }),
    });
    expect(digest(recordSchemaJson(reordered))).toBe(baseline);
  });

  it('names generated definitions by structure, so reordering fields that need them is moot', () => {
    // Recursive schemas (z.json(), z.lazy) become definitions whose generated names follow source
    // order; the digest must not.
    interface Tree {
      label: string;
      children: Tree[];
    }
    interface Ping {
      pong: Pong | null;
      at: number;
    }
    interface Pong {
      ping: Ping | null;
      by: string;
    }
    const recursive = (labelFirst: boolean, label: z.ZodType<string | number> = z.string()) => {
      const tree: z.ZodType<Tree> = z.lazy(() =>
        labelFirst
          ? z.object({ label, children: z.array(tree) })
          : z.object({ children: z.array(tree), label }),
      ) as z.ZodType<Tree>;
      const ping: z.ZodType<Ping> = z.lazy(() =>
        labelFirst
          ? z.object({ pong: pong.nullable(), at: z.number() })
          : z.object({ at: z.number(), pong: pong.nullable() }),
      );
      const pong: z.ZodType<Pong> = z.lazy(() =>
        labelFirst
          ? z.object({ ping: ping.nullable(), by: z.string() })
          : z.object({ by: z.string(), ping: ping.nullable() }),
      );
      return { tree, ping };
    };
    const forward = (variant: 'base' | 'jsonRemoved' | 'treeRetyped' | 'deepAddition' = 'base') => {
      const { tree, ping } = recursive(true, variant === 'treeRetyped' ? z.number() : z.string());
      return z.object({
        input: z.json(),
        nested: z.object({
          meta: variant === 'jsonRemoved' ? z.string() : z.json(),
          inner: z.object({
            data: z.json(),
            tree,
            ...(variant === 'deepAddition' ? { extra: z.json() } : {}),
          }),
          ping,
        }),
        output: z.json(),
        name: z.string(),
      });
    };
    const reversed = () => {
      const { tree, ping } = recursive(false);
      return z.object({
        name: z.string(),
        output: z.json(),
        nested: z.object({
          ping,
          inner: z.object({ tree, data: z.json() }),
          meta: z.json(),
        }),
        input: z.json(),
      });
    };
    const baseline = digest(recordSchemaJson(forward()));
    expect(digest(recordSchemaJson(reversed()))).toBe(baseline);
    for (const variant of ['jsonRemoved', 'treeRetyped', 'deepAddition'] as const)
      expect(digest(recordSchemaJson(forward(variant))), variant).not.toBe(baseline);
    // Every $ref still resolves to a renamed definition.
    const json = recordSchemaJson(forward()) as { definitions: Record<string, unknown> };
    const refs = new Set<string>();
    JSON.stringify(json, (key, value: unknown) => {
      if (key === '$ref' && typeof value === 'string') refs.add(value);
      return value;
    });
    expect(refs.size).toBeGreaterThan(0);
    expect([...refs].sort()).toEqual(
      Object.keys(json.definitions)
        .map((name) => `#/definitions/${name}`)
        .sort(),
    );
  });

  it('explains how to update a failing pin', () => {
    const message = shapePinMessage('run', 'abc123', '4.5.4', '4.5.4');
    expect(message).toContain('abc123');
    expect(message).toContain('bump SUPPORTED_SCHEMA_REVISION in src/workflow/runtime/record.ts');
    expect(message).toContain(
      `If revision ${String(SUPPORTED_SCHEMA_REVISION)} is already released`,
    );
    expect(message).toContain('test/fixtures/schema-revision/record-keys.json');
    expect(message).toContain(`'${String(SUPPORTED_SCHEMA_REVISION + 1)}' in shapeDigests`);
    expect(message).toContain(
      `If revision ${String(SUPPORTED_SCHEMA_REVISION)} is not released yet`,
    );
    expect(message).toContain(`under '${String(SUPPORTED_SCHEMA_REVISION)}' in shapeDigests`);
    expect(message).toContain("Never edit a released revision's pin");
    expect(message).toContain('docs/storage.md#record-schema-revision');
    expect(message).not.toContain('encoding change');
    expect(shapePinMessage('steps', 'abc123', '4.5.4', '4.6.0')).toContain(
      'did not change, re-pin revision',
    );
    expect(shapePinMessage('steps', 'abc123', '4.5.4', '4.5.4')).toContain('step schema');
  });
});

const definition = (tail: boolean) =>
  defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('prepare');
      if (tail) throw new Error('fixture tail');
      return null;
    },
  });
const options = { cwd: '/', fingerprint: 'schema-revision' } as const;

/** A failed run created by this build, with a committed journal entry after its snapshot. */
async function failedRun(runId: string): Promise<void> {
  await expect(
    runWorkflow(definition(true), { ...options, stateDir, runId, input: null }),
  ).rejects.toThrow('fixture tail');
  await appendRunChanges(runId, [{ area: 'run', key: 'recoveryHint', value: 'journaled' }]);
}

const paths = (runId: string) => ({
  snapshot: join(stateDir, runId, 'run.json'),
  journal: join(stateDir, runId, 'journal.jsonl'),
});

async function rawSnapshot(runId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(paths(runId).snapshot, 'utf8')) as Record<string, unknown>;
}

/** Rewrite run.json directly, as another build would have written it. */
async function editSnapshot(
  runId: string,
  edit: (raw: Record<string, unknown>) => void,
): Promise<void> {
  const raw = await rawSnapshot(runId);
  edit(raw);
  await writeFile(paths(runId).snapshot, `${JSON.stringify(raw)}\n`);
}

/** Append one committed journal entry after the latest sequence, as another build would. */
async function appendRunChanges(
  runId: string,
  changes: readonly { area: string; key: string; value?: unknown }[],
): Promise<void> {
  const raw = await rawSnapshot(runId);
  const journal = await readFile(paths(runId).journal, 'utf8');
  const lines = journal.split('\n').filter(Boolean);
  const last = lines.length
    ? (JSON.parse(lines.at(-1) ?? '{}') as { seq: number }).seq
    : (raw['seq'] as number);
  await appendFile(
    paths(runId).journal,
    `${JSON.stringify({ seq: last + 1, at: new Date().toISOString(), changes })}\n`,
  );
}

async function bytes(runId: string): Promise<{ snapshot: string; journal: string }> {
  return {
    snapshot: await readFile(paths(runId).snapshot, 'utf8'),
    journal: await readFile(paths(runId).journal, 'utf8'),
  };
}

async function refusal(promise: Promise<unknown>): Promise<RunRefusedError> {
  const error: unknown = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(RunRefusedError);
  return error as RunRefusedError;
}

describe('reading a record this build cannot fully read', () => {
  it('reports an unknown run.json field as hidden and leaves it out of the record', async () => {
    await failedRun('run');
    await editSnapshot('run', (raw) => {
      raw['futureBudget'] = { maxRunMinutes: 5 };
    });
    const record = await readRun({ stateDir, runId: 'run' });
    expect(record).not.toHaveProperty('futureBudget');
    expect(record.recoveryHint).toBe('journaled');
    expect(hiddenRecordFields(record)).toEqual(['futureBudget']);
    expect(recordSchemaDrift(record)).toEqual({
      schemaRevision: SUPPORTED_SCHEMA_REVISION,
      supportedSchemaRevision: SUPPORTED_SCHEMA_REVISION,
      hiddenFields: ['futureBudget'],
    });
    // A clone carries nothing, so checks run on the object the read returned.
    expect(hiddenRecordFields(structuredClone(record))).toEqual([]);
  });

  it('tolerates an unknown run key in the journal and un-hides it when a later entry removes it', async () => {
    await failedRun('run');
    await appendRunChanges('run', [{ area: 'run', key: 'futureLedger', value: { a: 1 } }]);
    const hidden = await readRun({ stateDir, runId: 'run' });
    expect(hidden).not.toHaveProperty('futureLedger');
    expect(hiddenRecordFields(hidden)).toEqual(['futureLedger']);
    await appendRunChanges('run', [{ area: 'run', key: 'futureLedger' }]);
    const removed = await readRun({ stateDir, runId: 'run' });
    expect(hiddenRecordFields(removed)).toEqual([]);
    expect(recordSchemaDrift(removed)).toBeUndefined();
  });

  it('un-hides a run.json field that a later journal entry removes', async () => {
    await failedRun('run');
    await editSnapshot('run', (raw) => {
      raw['futureBudget'] = 1;
    });
    await appendRunChanges('run', [{ area: 'run', key: 'futureBudget' }]);
    expect(hiddenRecordFields(await readRun({ stateDir, runId: 'run' }))).toEqual([]);
  });

  it('reads a journaled newer schemaRevision', async () => {
    await failedRun('run');
    await appendRunChanges('run', [
      { area: 'run', key: 'schemaRevision', value: SUPPORTED_SCHEMA_REVISION + 1 },
    ]);
    const record = await readRun({ stateDir, runId: 'run' });
    expect(record.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION + 1);
    expect(recordSchemaDrift(record)).toMatchObject({
      schemaRevision: SUPPORTED_SCHEMA_REVISION + 1,
      hiddenFields: [],
    });
    expect(recordSchemaWarning(recordSchemaDrift(record) ?? expect.fail())).toContain(
      `schemaRevision ${String(SUPPORTED_SCHEMA_REVISION + 1)}`,
    );
  });

  it('asks for an upgrade when a newer revision changed the shape of a known field', async () => {
    await failedRun('snapshot');
    await editSnapshot('snapshot', (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
      raw['status'] = 'paused';
      raw['futureField'] = true;
    });
    const fromSnapshot = await refusal(readRun({ stateDir, runId: 'snapshot' }));
    expect(fromSnapshot.code).toBe('run.incompatible');
    expect(fromSnapshot.message).toContain('Upgrade quiet-choir');
    expect(fromSnapshot.details).toEqual({
      reason: 'record_schema',
      schemaRevision: SUPPORTED_SCHEMA_REVISION + 1,
      supportedSchemaRevision: SUPPORTED_SCHEMA_REVISION,
      hiddenFields: ['futureField'],
    });

    await failedRun('journal');
    await appendRunChanges('journal', [
      { area: 'run', key: 'schemaRevision', value: SUPPORTED_SCHEMA_REVISION + 1 },
      { area: 'run', key: 'status', value: 'paused' },
      { area: 'run', key: 'futureField', value: true },
    ]);
    const fromJournal = await refusal(readRun({ stateDir, runId: 'journal' }));
    expect(fromJournal.code).toBe('run.incompatible');
    expect(fromJournal.details).toMatchObject({ hiddenFields: ['futureField'] });
    expect(fromJournal.message).toContain('futureField');

    // Without a newer revision or unknown fields the same damage is an ordinary read failure.
    await failedRun('damaged');
    await editSnapshot('damaged', (raw) => {
      raw['status'] = 'paused';
    });
    const damaged: unknown = await readRun({ stateDir, runId: 'damaged' }).catch(
      (error: unknown) => error,
    );
    expect(damaged).toBeInstanceOf(Error);
    expect(damaged).not.toBeInstanceOf(RunRefusedError);
  });

  it('treats unknown fields as drift when a known field also fails validation', async () => {
    // No revision bump: the unknown key alone makes the failed parse a schema refusal.
    await failedRun('snapshot');
    await editSnapshot('snapshot', (raw) => {
      raw['status'] = 'paused';
      raw['futureBudget'] = 5;
    });
    const fromSnapshot = await refusal(readRun({ stateDir, runId: 'snapshot' }));
    expect(fromSnapshot.code).toBe('run.incompatible');
    expect(fromSnapshot.details).toEqual({
      reason: 'record_schema',
      schemaRevision: SUPPORTED_SCHEMA_REVISION,
      supportedSchemaRevision: SUPPORTED_SCHEMA_REVISION,
      hiddenFields: ['futureBudget'],
    });
    expect(fromSnapshot.message).toContain('futureBudget');
    expect(fromSnapshot.message).not.toContain('newer quiet-choir');
    expect(fromSnapshot.cause).toBeInstanceOf(Error);

    await failedRun('journal');
    await appendRunChanges('journal', [
      { area: 'run', key: 'status', value: 'paused' },
      { area: 'run', key: 'futureBudget', value: 5 },
    ]);
    const fromJournal = await refusal(readRun({ stateDir, runId: 'journal' }));
    expect(fromJournal.code).toBe('run.incompatible');
    expect(fromJournal.details).toMatchObject({
      schemaRevision: SUPPORTED_SCHEMA_REVISION,
      hiddenFields: ['futureBudget'],
    });
    expect(fromJournal.message).not.toContain('newer quiet-choir');

    // A key a later entry removed no longer counts: that damage is plain corruption again.
    await failedRun('removed');
    await appendRunChanges('removed', [{ area: 'run', key: 'futureBudget', value: 5 }]);
    await appendRunChanges('removed', [
      { area: 'run', key: 'futureBudget' },
      { area: 'run', key: 'status', value: 'paused' },
    ]);
    const removed: unknown = await readRun({ stateDir, runId: 'removed' }).catch(
      (error: unknown) => error,
    );
    expect(removed).toBeInstanceOf(Error);
    expect(removed).not.toBeInstanceOf(RunRefusedError);
  });

  it('builds a bounded refusal message', () => {
    const fields = Array.from({ length: 12 }, (_, index) => `f${String(index).padStart(2, '0')}`);
    const message = recordSchemaRefusalMessage('run', {
      schemaRevision: 3,
      supportedSchemaRevision: 1,
      hiddenFields: fields,
    });
    expect(message).toBe(
      'Run run was written by a newer quiet-choir (record schemaRevision 3, this build supports 1) and has fields this build does not know: f00, f01, f02, f03, f04, f05, f06, f07, f08, f09 and 2 more. Upgrade quiet-choir to resume or rewrite it; nothing was changed.',
    );
  });
});

describe('writers refuse and change nothing', () => {
  const resume = (runId: string) =>
    runWorkflow(definition(false), { ...options, stateDir, runId, resume: true });
  // A non-resume execution onto the ID reports the drifted run as existing (#375).
  const expectExists = async (runId: string): Promise<void> => {
    const error = await refusal(
      runWorkflow(definition(false), { ...options, stateDir, runId, input: null }),
    );
    expect(error.code).toBe('run.exists');
    expect(error.message).toBe(`Run ${runId} already exists; use resume or choose a new run ID.`);
    expect(error.details).toEqual({ stateDir });
  };

  it.each([
    [
      'a newer schemaRevision in run.json',
      async (runId: string) => {
        await editSnapshot(runId, (raw) => {
          raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
        });
      },
      { schemaRevision: SUPPORTED_SCHEMA_REVISION + 1, hiddenFields: [] },
    ],
    [
      'an unknown run.json field without a revision bump',
      async (runId: string) => {
        await editSnapshot(runId, (raw) => {
          raw['futureBudget'] = { maxRunMinutes: 5 };
        });
      },
      { schemaRevision: SUPPORTED_SCHEMA_REVISION, hiddenFields: ['futureBudget'] },
    ],
    [
      'an unknown journaled run field',
      async (runId: string) => {
        await appendRunChanges(runId, [{ area: 'run', key: 'futureLedger', value: [1] }]);
      },
      { schemaRevision: SUPPORTED_SCHEMA_REVISION, hiddenFields: ['futureLedger'] },
    ],
  ])('resume refuses %s', async (_name, drift, details) => {
    await failedRun('run');
    await drift('run');
    const before = await bytes('run');
    expect(before.journal).not.toBe('');
    const error = await refusal(resume('run'));
    expect(error.code).toBe('run.incompatible');
    expect(error.message).toContain('Upgrade quiet-choir to resume or rewrite it');
    expect(error.details).toEqual({
      reason: 'record_schema',
      supportedSchemaRevision: SUPPORTED_SCHEMA_REVISION,
      ...details,
    });
    expect(await bytes('run')).toEqual(before);
    await expectExists('run');
    expect(await bytes('run')).toEqual(before);
  });

  it('reports a record that fails to parse under drift as existing, and resume as incompatible', async () => {
    await failedRun('run');
    await editSnapshot('run', (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
      raw['status'] = 'paused';
      raw['futureField'] = true;
    });
    const before = await bytes('run');
    await expectExists('run');
    const error = await refusal(resume('run'));
    expect(error.code).toBe('run.incompatible');
    expect(error.message).toContain('Upgrade quiet-choir');
    expect(error.details).toMatchObject({ reason: 'record_schema', hiddenFields: ['futureField'] });
    expect(await bytes('run')).toEqual(before);
  });

  it.each([
    [
      'a newer schemaRevision',
      async (runId: string) => {
        await editSnapshot(runId, (raw) => {
          raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
        });
      },
      { schemaRevision: SUPPORTED_SCHEMA_REVISION + 1, hiddenFields: [] },
    ],
    [
      'an unknown top-level field',
      async (runId: string) => {
        await editSnapshot(runId, (raw) => {
          raw['futureBudget'] = { maxRunMinutes: 5 };
        });
      },
      { schemaRevision: SUPPORTED_SCHEMA_REVISION, hiddenFields: ['futureBudget'] },
    ],
  ])(
    'checkResume reports %s as incompatible, which no flag overrides',
    async (_name, drift, why) => {
      await failedRun('run');
      const check = { ...options, stateDir, runId: 'run' };
      await expect(checkResume(definition(false), check)).resolves.toMatchObject({
        compatible: true,
        changed: [],
      });
      await drift('run');
      const before = await bytes('run');
      for (const accept of [{}, { acceptCodeChange: true }]) {
        const result = await checkResume(definition(false), { ...check, ...accept });
        expect(result).toMatchObject({
          compatible: false,
          changed: ['record schema'],
          canAcceptCodeChange: false,
          reason: 'record_schema',
          supportedSchemaRevision: SUPPORTED_SCHEMA_REVISION,
          ...why,
        });
        expect(result.message).toBe(
          recordSchemaRefusalMessage('run', {
            supportedSchemaRevision: SUPPORTED_SCHEMA_REVISION,
            ...why,
          }),
        );
      }
      // The preflight agrees with the resume that follows it.
      const error = await refusal(
        runWorkflow(definition(false), { ...options, stateDir, runId: 'run', resume: true }),
      );
      expect(error.message).toBe(
        (await checkResume(definition(false), { ...check, acceptCodeChange: true })).message,
      );
      expect(await bytes('run')).toEqual(before);
    },
  );

  it('refuses a fork from a drifted source', async () => {
    await failedRun('source');
    await editSnapshot('source', (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
    });
    const before = await bytes('source');
    const error = await refusal(
      runWorkflow(definition(false), {
        ...options,
        stateDir,
        runId: 'target',
        input: null,
        forkFrom: { runId: 'source' },
      }),
    );
    expect(error.code).toBe('run.incompatible');
    expect(error.runId).toBe('source');
    expect(await bytes('source')).toEqual(before);
  });

  it.each([
    [
      'an unknown top-level field',
      (raw: Record<string, unknown>) => {
        raw['futureBudget'] = { maxRunMinutes: 5 };
      },
    ],
    [
      'a newer schemaRevision with every known field unchanged',
      (raw: Record<string, unknown>) => {
        raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
      },
    ],
  ])('closes reuse when a fork source later gains %s', async (_name, drift) => {
    const live: string[] = [];
    const fixture = new FixtureHarness({ version: 1, calls: [{ step: '**', text: 'ok' }] });
    const harness: Harness = {
      invoke(request, invocation) {
        live.push(request.call.stepId);
        return fixture.invoke(request, invocation);
      },
    };
    const state = { pause: false };
    const forked = defineWorkflow({
      name: 'schema-revision-fork',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        for (const id of ['a', 'b', 'c', 'd']) {
          if (state.pause && id === 'c') throw new Error('pause');
          await ctx.claude.text(id, { prompt: id });
        }
        return null;
      },
    });
    const base = { ...options, harness, stateDir } as const;
    await runWorkflow(forked, { ...base, runId: 'source', input: null });
    live.length = 0;
    state.pause = true;
    await expect(
      runWorkflow(forked, { ...base, runId: 'target', input: null, forkFrom: { runId: 'source' } }),
    ).rejects.toThrow('pause');
    expect(live).toEqual([]);
    const paused = await readRun({ runId: 'target', stateDir });
    expect(paused.forkedFrom).toMatchObject({ cursor: 2, reuseClosed: false });
    expect(Object.keys(paused.steps).sort()).toEqual(['a', 'b']);

    await editSnapshot('source', drift);
    const before = await bytes('source');
    state.pause = false;
    const resumed = await runWorkflow(forked, { ...base, runId: 'target', resume: true });
    expect(resumed.status).toBe('completed');
    expect(resumed.forkedFrom?.reuseClosed).toBe(true);
    expect(resumed.forkedFrom?.warning).toContain('newer quiet-choir or has fields');
    expect(resumed.warnings?.join('\n')).toContain('remaining effects will execute live');
    expect(live.sort()).toEqual(['c', 'd']);
    for (const id of ['c', 'd']) expect(resumed.steps[id]?.reusedFrom).toBeUndefined();
    for (const id of ['a', 'b']) expect(resumed.steps[id]?.reusedFrom).toBeDefined();
    expect(await bytes('source')).toEqual(before);
  });

  it('refuses workflow clean under the lock and a dry-run copy of the record', async () => {
    await failedRun('run');
    await editSnapshot('run', (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION + 1;
    });
    const before = await bytes('run');
    const runner = {
      run(): never {
        throw new Error('clean must not run a command');
      },
    };
    expect((await refusal(cleanWorktrees({ runId: 'run', stateDir }, runner))).code).toBe(
      'run.incompatible',
    );
    expect((await refusal(rehearsalState('run', stateDir, true))).code).toBe('run.incompatible');
    expect(await bytes('run')).toEqual(before);
  });

  it('refuses in JournalWriter before repairing a torn tail or appending', async () => {
    await failedRun('run');
    await editSnapshot('run', (raw) => {
      raw['futureBudget'] = 1;
    });
    const record = await readRun({ stateDir, runId: 'run' });
    await appendFile(paths('run').journal, '{"seq":');
    const before = await bytes('run');
    record.updatedAt = new Date().toISOString();
    const error = await refusal(new JournalWriter(stateDir, 'run').append(record));
    expect(error.code).toBe('run.incompatible');
    expect(await bytes('run')).toEqual(before);
  });

  it('refuses a custom RunStore record with a newer revision or unknown keys', async () => {
    await failedRun('run');
    const before = await bytes('run');
    const file = new FileRunStore(stateDir);
    const store = (edit: (record: RunRecord) => RunRecord): RunStore => ({
      stateDir: file.stateDir,
      read: (id) => file.read(id),
      list: () => file.list(),
      open: async (id, openOptions): Promise<OwnedRunStore> => {
        const owned = await file.open(id, openOptions);
        return {
          read: async () => {
            const record = await owned.read();
            return record && edit(structuredClone(record));
          },
          append: (record, appendOptions) => owned.append(record, appendOptions),
          compact: () => owned.compact(),
          artifacts: (stepId, attempt) => owned.artifacts(stepId, attempt),
          trackProcess: (invocation, child) => owned.trackProcess(invocation, child),
          release: () => owned.release(),
        };
      },
    });
    for (const edit of [
      (record: RunRecord) => ({ ...record, schemaRevision: SUPPORTED_SCHEMA_REVISION + 1 }),
      (record: RunRecord) => ({ ...record, futureField: true }),
    ]) {
      const error = await refusal(
        runWorkflow(definition(false), {
          ...options,
          stateDir,
          runId: 'run',
          resume: true,
          store: store(edit),
        }),
      );
      expect(error.code).toBe('run.incompatible');
      expect(await bytes('run')).toEqual(before);
    }
  });
});

describe('records written before schemaRevision', () => {
  async function install(): Promise<string> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/pre-revision-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, 'pre-revision'));
    await writeFile(paths('pre-revision').snapshot, fixture);
    await writeFile(paths('pre-revision').journal, '');
    return fixture;
  }
  const refuse = {
    invoke(): never {
      throw new Error('replay must not invoke');
    },
  };

  it('read exactly as on main, without a filled-in schemaRevision', async () => {
    await install();
    const record = await readRun({ stateDir, runId: 'pre-revision' });
    expect(record).not.toHaveProperty('schemaRevision');
    // Revision 2's window cap is optional, so a read never fills it in (#168).
    expect(record.runBudget).toEqual({ maxRunCostUsd: null, maxRunAgentAttempts: null });
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(preRevisionReadDigest);
  });

  it('resume without invoking anything and are saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId: 'pre-revision' });
    const result = await runWorkflow(definition(false), {
      ...options,
      stateDir,
      runId: 'pre-revision',
      resume: true,
      harness: refuse,
    });
    expect(result.status).toBe('completed');
    expect(result.output).toBeNull();
    const saved = await readRun({ stateDir, runId: 'pre-revision' });
    expect(saved.steps).toEqual(original.steps);
    expect(saved.runBudget?.maxWindowUtilization).toBeNull();
    expect(saved.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
    expect((await rawSnapshot('pre-revision'))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('fresh runs are written with the current revision', async () => {
    await expect(
      runWorkflow(definition(false), { ...options, stateDir, runId: 'fresh', input: null }),
    ).resolves.toMatchObject({ status: 'completed' });
    expect((await rawSnapshot('fresh'))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-one records (before the window gate, #168)', () => {
  const runId = 'revision-one';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-one-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const agentDefinition = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('prepare');
      await ctx.claude.text('call', { prompt: 'x' });
      return null;
    },
  });

  it('read exactly as on main, with a two-cap runBudget and the old budgetStop', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(1);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionOneReadDigest);
    expect(record.runBudget).toEqual({ maxRunCostUsd: null, maxRunAgentAttempts: 0 });
    expect(record.budgetStop).toMatchObject({ metric: 'maxRunAgentAttempts', stepId: 'call' });
  });

  it('resume with the window gate unlimited and are saved with the current revision', async () => {
    await install();
    let calls = 0;
    const harness: Harness = {
      invoke() {
        calls++;
        return Promise.resolve({
          text: 'ok',
          sessionId: null,
          diagnostics: {
            rateLimit: {
              status: 'allowed',
              type: null,
              resetsAt: null,
              windows: { five_hour: { utilization: 1 } },
            },
          },
        });
      },
    };
    const result = await runWorkflow(agentDefinition, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness,
      maxRunAgentAttempts: null,
    });
    expect(result.status).toBe('completed');
    expect(calls).toBe(1);
    const saved = await readRun({ stateDir, runId });
    expect(saved.runBudget).toEqual({
      maxRunCostUsd: null,
      maxRunAgentAttempts: null,
      maxWindowUtilization: null,
      maxStepAgentAttempts: 3,
    });
    expect(saved.budgetStop).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('round-trip a window budgetStop through the record parser', async () => {
    await install();
    const stop = {
      stepId: 'call',
      metric: 'maxWindowUtilization',
      limit: 0.5,
      observed: 1.2,
      at: '2026-10-04T00:00:00.000Z',
      harness: 'claude',
      window: 'seven_day',
      resetsAt: null,
    };
    await editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
      raw['runBudget'] = {
        maxRunCostUsd: null,
        maxRunAgentAttempts: null,
        maxWindowUtilization: 0.5,
      };
      raw['budgetStop'] = stop;
    });
    const record = await readRun({ stateDir, runId });
    expect(record.budgetStop).toEqual(stop);
    expect(record.runBudget?.maxWindowUtilization).toBe(0.5);
    expect(recordSchemaDrift(record)).toBeUndefined();
    await editSnapshot(runId, (raw) => {
      raw['runBudget'] = {
        maxRunCostUsd: null,
        maxRunAgentAttempts: null,
        maxWindowUtilization: 2,
      };
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('revision-two records (child frames before settled frames, #170)', () => {
  const runId = 'revision-two';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-two-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  let bodies = 0;
  const child = defineWorkflow({
    name: 'stamp-child',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      bodies++;
      await ctx.now('stamp');
      return null;
    },
  });
  const root = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    children: [child],
    async run(ctx) {
      await ctx.workflow('child', child, null);
      return null;
    },
  });

  it('read exactly as on main, with a completed frame and no settled fields', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(2);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTwoReadDigest);
    expect(record.children?.['child']).toMatchObject({ status: 'completed', declared: true });
    expect(record.children?.['child']).not.toHaveProperty('settled');
    expect(record.children?.['child']).not.toHaveProperty('onError');
  });

  it('resume by rerunning the child body with its effect replayed', async () => {
    await install();
    bodies = 0;
    const original = await readRun({ stateDir, runId });
    const replayed: string[] = [];
    const result = await runWorkflow(root, {
      ...options,
      stateDir,
      runId,
      resume: true,
      onEvent: (event) => {
        if (event.type === 'step.replayed') replayed.push(event.stepId);
      },
    });
    expect(result.status).toBe('completed');
    expect(bodies).toBe(1);
    expect(replayed).toEqual(['child/stamp']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['child/stamp']?.output).toEqual(original.steps['child/stamp']?.output);
    expect(saved.children?.['child']).toMatchObject({ status: 'completed' });
    expect(saved.children?.['child']).not.toHaveProperty('settled');
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-three records (static addDirs before bounded call-site roots, #171)', () => {
  const runId = 'revision-three';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-three-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // The stored role is the readonly preset plus addDirs; the entry spells those values out.
  const roster = defineRoster({
    reader: {
      harness: 'claude',
      tools: ['Read', 'Grep', 'Glob'],
      addDirs: ['docs'],
      maxTurns: 25,
      maxBudgetUsd: 2,
      timeoutMs: 900_000,
    },
  });
  const reader = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    roster,
    async run(ctx) {
      await ctx.roster.reader.text('read', { prompt: 'x' });
      return null;
    },
  });
  const refuse: Harness = {
    invoke(): never {
      throw new Error('replay must not invoke');
    },
  };

  it('read exactly as on main, with no roots and no request addDirs', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(3);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionThreeReadDigest);
    expect(record.capabilities?.profiles['reader']?.claude.addDirs).toEqual(['docs']);
    expect(record.capabilities?.profiles['reader']?.claude).not.toHaveProperty('addDirRoots');
    expect(record.steps['read']?.request).not.toHaveProperty('addDirs');
  });

  it('resume without invoking (identity unchanged) and are saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(reader, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness: refuse,
    });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['read']).toEqual(original.steps['read']);
    // The stored role was unpinned; resume replaces it with the pinned entry.
    expect(saved.capabilities?.profiles['reader']).toEqual({
      ...original.capabilities?.profiles['reader'],
      harness: 'claude',
    });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('round-trip request-summary addDirs and capability roots through the record parser', async () => {
    const rooted = defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      roster,
      async run(ctx) {
        await ctx.roster.reader.text('read', { prompt: 'x' });
        return null;
      },
    });
    const harness: Harness = {
      invoke: () => Promise.resolve({ text: 'ok', sessionId: null }),
    };
    await expect(
      runWorkflow(rooted, {
        ...options,
        stateDir,
        runId: 'rooted',
        input: null,
        harness,
        policy: [{ transcripts: 'off' }],
      }),
    ).resolves.toMatchObject({ status: 'completed' });
    const record = await readRun({ stateDir, runId: 'rooted' });
    expect(record.steps['read']?.request?.addDirs).toEqual(['docs']);
    expect(record.steps['read']?.attemptHistory?.[0]?.request?.addDirs).toEqual(['docs']);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect((await rawSnapshot('rooted'))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    // Definitions can no longer declare roots (#707), but a record written before then, whose
    // role carries claude.addDirRoots, still reads with no schema drift.
    await editSnapshot('rooted', (raw) => {
      const capabilities = raw['capabilities'] as {
        profiles: Record<string, { claude: Record<string, unknown> }>;
      };
      const reader = capabilities.profiles['reader'];
      if (!reader) throw new Error('missing reader role');
      reader.claude['addDirRoots'] = ['runs'];
    });
    const stored = await readRun({ stateDir, runId: 'rooted' });
    expect(stored.capabilities?.profiles['reader']?.claude).toMatchObject({
      addDirs: ['docs'],
      addDirRoots: ['runs'],
    });
    expect(recordSchemaDrift(stored)).toBeUndefined();
  });
});

describe('revision-four records (tolerated poll errors before wait.tolerated events, #223)', () => {
  const runId = 'revision-four';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-four-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // A fixed time after the fixture's saved nextCheckAt, so the resumed check is due at once.
  const clock: WorkflowClock = {
    now: () => 1_791_246_031_836 + 1_000,
    sleep: (_milliseconds, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error('Clock cancelled'));
          },
          { once: true },
        );
      }),
  };
  // The fixture's observer source is replaced by a helper identity, so the wait's identity does
  // not depend on how a test transformer prints the callback.
  const watcher = (observe: () => Promise<{ done: true; value: 'ok' }>) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        ctx.phase('watch');
        ctx.log('waiting', { n: 1 });
        return ctx.wait('ready', {
          poll: {
            input: null,
            schema: z.literal('ok'),
            every: 60_000,
            onError: { tolerate: 3 },
            observe,
            [pollIdentityKey]: { helper: 'schema-revision', version: 1 },
          },
        });
      },
    });

  it('read exactly as on main, with a tolerated lastError and no wait.tolerated event', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(4);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionFourReadDigest);
    expect(record.steps['ready']?.wait?.lastError).toMatchObject({
      message: 'HTTP 502: Bad Gateway',
      consecutive: 1,
    });
    expect(record.events?.map((event) => event.type)).toEqual([
      'run.started',
      'phase',
      'log',
      'run.suspended',
    ]);
  });

  it('resume with the persisted count and identity unchanged and are saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const events: string[] = [];
    // The saved check is due: it fails again, continuing the count from the old record.
    const suspended = await runWorkflow(
      watcher(() => Promise.reject(new Error('HTTP 503'))),
      {
        ...options,
        stateDir,
        runId,
        resume: true,
        clock,
        onEvent: (event) => {
          events.push(event.type);
        },
      },
    );
    expect(suspended.status).toBe('suspended');
    expect(suspended.steps['ready']?.fingerprint).toBe(original.steps['ready']?.fingerprint);
    expect(suspended.steps['ready']?.identity).toEqual(original.steps['ready']?.identity);
    expect(suspended.steps['ready']?.wait?.lastError).toMatchObject({ consecutive: 2 });
    expect(events.filter((type) => type === 'wait.tolerated')).toHaveLength(1);
    const tolerated = (await readRun({ stateDir, runId })).events?.filter(
      (event) => event.type === 'wait.tolerated',
    );
    expect(tolerated).toEqual([
      expect.objectContaining({
        stepId: 'ready',
        phase: 'watch',
        message: 'HTTP 503',
        data: { consecutive: 2, tolerate: 3 },
        execution: 2,
      }),
    ]);
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    // The original phase and log entries were not replayed as new entries.
    expect(
      (await readRun({ stateDir, runId })).events?.filter(
        (event) => event.type === 'phase' || event.type === 'log',
      ),
    ).toEqual(original.events?.filter((event) => event.type === 'phase' || event.type === 'log'));
  });

  it('round-trip a wait.tolerated entry through the record parser', async () => {
    await install();
    await editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
      (raw['events'] as unknown[]).splice(3, 0, {
        at: '2026-10-06T00:19:31.836Z',
        execution: 1,
        type: 'wait.tolerated',
        phase: 'watch',
        total: null,
        message: 'HTTP 502: Bad Gateway',
        data: { consecutive: 1, tolerate: 3, code: 'ECONNRESET' },
        stepId: 'ready',
      });
    });
    const record = await readRun({ stateDir, runId });
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(record.events?.[3]).toEqual({
      at: '2026-10-06T00:19:31.836Z',
      execution: 1,
      type: 'wait.tolerated',
      phase: 'watch',
      total: null,
      message: 'HTTP 502: Bad Gateway',
      data: { consecutive: 1, tolerate: 3, code: 'ECONNRESET' },
      stepId: 'ready',
    });
    const done = await runWorkflow(
      watcher(() => Promise.resolve({ done: true, value: 'ok' })),
      { ...options, stateDir, runId, resume: true, clock },
    );
    expect(done.output).toMatchObject({ by: 'poll', value: 'ok', checks: 2 });
    expect(done.events?.filter((event) => event.type === 'wait.tolerated')).toHaveLength(1);
  });
});

describe('revision-five records (project instruction sources inside harnesses, #226)', () => {
  const runId = 'revision-five';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-five-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const caller = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.codex.text('read', { prompt: 'x' });
      await ctx.codex.text('write', { prompt: 'y' });
      return null;
    },
  });
  const user = {
    scope: 'user',
    kind: 'agents',
    path: '/home/fixture/.codex/AGENTS.md',
    sha256: 'a'.repeat(64),
  } as const;
  const project = {
    scope: 'project',
    kind: 'agents',
    path: '/AGENTS.md',
    sha256: 'b'.repeat(64),
  } as const;

  it('read exactly as on main, with project sources under harnesses and no projectInstructions', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(5);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionFiveReadDigest);
    expect(record.harnesses?.['codex']?.instructionSources).toEqual([user, project]);
    expect(record).not.toHaveProperty('projectInstructions');
    expect(record.steps['write']?.status).toBe('failed');
  });

  it('resume, keep the old harnesses entry and add projectInstructions, saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const invoked: string[] = [];
    const harness: Harness = {
      projectInstructions: (request) =>
        Promise.resolve({
          sources: [{ ...project, path: `${request.cwd}AGENTS.md`, sha256: 'c'.repeat(64) }],
        }),
      invoke: (request) => {
        invoked.push(request.stepId);
        return Promise.resolve({ text: 'ok', sessionId: null });
      },
    };
    const result = await runWorkflow(caller, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness,
      policy: [{ transcripts: 'off' }],
    });
    expect(result.status).toBe('completed');
    // The completed call replays; only the failed one runs again.
    expect(invoked).toEqual(['write']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['read']).toEqual(original.steps['read']);
    expect(saved.harnesses).toEqual(original.harnesses);
    expect(saved.projectInstructions).toEqual([
      { harness: 'codex', cwd: '/', sources: [{ ...project, sha256: 'c'.repeat(64) }] },
    ]);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('compare only user-level sources when new metadata reports no project entries', async () => {
    await install();
    const harness: Harness = {
      metadata: () =>
        Promise.resolve({ binary: 'codex', version: '0.157.1', instructionSources: [user] }),
      invoke: () => Promise.resolve({ text: 'ok', sessionId: null }),
    };
    await runWorkflow(caller, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness,
      policy: [{ transcripts: 'off' }],
    });
    const saved = await readRun({ stateDir, runId });
    expect(saved.harnesses?.['codex']?.instructionSources).toEqual([user]);
    expect(saved.harnessWarnings).toEqual([]);
  });
});

describe('revision-six records (instruction source kinds before claude-md, #227)', () => {
  const runId = 'revision-six';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-six-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const sources = [
    { kind: 'agents', path: '/AGENTS.md', scope: 'project', sha256: 'b'.repeat(64) },
    {
      kind: 'skill',
      path: '/.agents/skills/review/SKILL.md',
      scope: 'project',
      sha256: 'd'.repeat(64),
    },
  ] as const;

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(6);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionSixReadDigest);
    expect(record.projectInstructions).toEqual([{ harness: 'codex', cwd: '/', sources }]);
    expect(record.steps['write']?.status).toBe('failed');
  });

  it('resume, add a claude-md entry beside the old one, saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const invoked: string[] = [];
    const claudeMd = {
      scope: 'user',
      kind: 'claude-md',
      path: '/home/fixture/.claude/CLAUDE.md',
      sha256: 'e'.repeat(64),
    } as const;
    const resumed = defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await ctx.codex.text('read', { prompt: 'x' });
        await ctx.codex.text('write', { prompt: 'y' });
        await ctx.claude.text('note', { prompt: 'z' });
        return null;
      },
    });
    const harness: Harness = {
      projectInstructions: (request) =>
        Promise.resolve(request.harness === 'claude' ? { sources: [claudeMd] } : undefined),
      invoke: (request) => {
        invoked.push(request.stepId);
        return Promise.resolve({ text: 'ok', sessionId: null });
      },
    };
    const result = await runWorkflow(resumed, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness,
      policy: [{ transcripts: 'off' }],
    });
    expect(result.status).toBe('completed');
    expect(invoked).toEqual(['write', 'note']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['read']).toEqual(original.steps['read']);
    // The Codex detection resolved undefined, so the revision-six entry stays as it was.
    expect(saved.projectInstructions).toEqual([
      { harness: 'codex', cwd: '/', sources },
      { harness: 'claude', cwd: '/', sources: [claudeMd] },
    ]);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-seven records (child frames before redefinitions, #240)', () => {
  const runId = 'revision-seven';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-seven-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const root = (version: string) => {
    const kid = defineWorkflow({
      name: 'kid',
      version,
      input: z.null(),
      output: z.null(),
      run: () => Promise.resolve(null),
    });
    return defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      children: [kid],
      async run(ctx) {
        await ctx.now('prepare');
        await ctx.workflow('kid', kid, null);
        return null;
      },
    });
  };

  it('read exactly as on main, with a failed frame and no redefinitions', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(7);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionSevenReadDigest);
    expect(record.children?.['kid']).toMatchObject({
      status: 'failed',
      workflow: { name: 'kid', version: '1' },
    });
    expect(record.children?.['kid']).not.toHaveProperty('redefinitions');
  });

  it('resume with a bumped child version, recording the old identity, saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(root('2'), { ...options, stateDir, runId, resume: true });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    const prior = original.children?.['kid'];
    expect(saved.children?.['kid']).toMatchObject({
      status: 'completed',
      workflow: { name: 'kid', version: '2' },
      redefinitions: [
        {
          workflow: { name: 'kid', version: '1' },
          schemaDigest: prior?.schemaDigest,
          inputDigest: prior?.inputDigest,
        },
      ],
    });
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-eight records (plaintext registered harness options, #247)', () => {
  const runId = 'revision-eight';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-eight-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // The fixture's registration, now listing token as sensitive.
  const vault = defineHarness({
    name: 'vault',
    revision: 1,
    options: z.object({ prompt: z.string(), token: z.string().optional() }),
    capabilities: { structuredOutput: 'none' },
    access: () => 'none',
    sensitiveOptions: ['token'],
  });
  const caller = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    harnesses: [vault],
    roster: defineRoster(
      { keeper: { harness: 'vault', token: 'fixture-token' } },
      { harnesses: [vault] },
    ),
    async run(ctx) {
      await ctx.roster.keeper.text('read', { prompt: 'x' });
      return null;
    },
  });

  it('read exactly as on main, with the plaintext option and no redacted entry', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(8);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionEightReadDigest);
    const keeper = record.capabilities?.profiles['keeper'];
    expect(keeper?.harnesses?.['vault']).toEqual({ token: 'fixture-token' });
    expect(keeper).not.toHaveProperty('redacted');
  });

  it('resume without invoking (identity unchanged), scrub the option and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const invoked: string[] = [];
    const result = await runWorkflow(caller, {
      ...options,
      stateDir,
      runId,
      resume: true,
      policy: [{ transcripts: 'off' }],
      adapters: {
        vault: {
          invoke: (request) => {
            invoked.push(request.stepId);
            return Promise.resolve({ text: 'ok', sessionId: null });
          },
        },
      },
    });
    expect(result.status).toBe('completed');
    expect(invoked).toEqual([]);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['read']).toEqual(original.steps['read']);
    const keeper = saved.capabilities?.profiles['keeper'];
    expect(keeper?.harnesses?.['vault']).toEqual({});
    expect(keeper?.redacted?.harnesses).toEqual({
      vault: { token: { sha256: digest('fixture-token') } },
    });
    expect(recordSchemaDrift(saved)).toBeUndefined();
    const raw = await readFile(paths(runId).snapshot, 'utf8');
    expect(raw).not.toContain('fixture-token');
    expect(await readFile(paths(runId).journal, 'utf8')).not.toContain('fixture-token');
    expect((JSON.parse(raw) as Record<string, unknown>)['schemaRevision']).toBe(
      SUPPORTED_SCHEMA_REVISION,
    );
  });
});

describe('revision-nine records (a grant failure before recoveryCause, #284)', () => {
  const runId = 'revision-nine';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-nine-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const granted = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    roster: defineRoster({
      Editor: {
        harness: 'claude',
        tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
        maxTurns: 40,
        maxBudgetUsd: 5,
        timeoutMs: 1_800_000,
      },
    }),
    async run(ctx) {
      await ctx.now('prepare');
      await ctx.roster.Editor.text('edit', { prompt: 'x' });
      return null;
    },
  });

  it('read exactly as on main, with a grant hint, no recoveryCause and a plain resume entry', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(9);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionNineReadDigest);
    expect(record.status).toBe('failed');
    expect(record.recoveryHint).toContain('--resume --grant edit');
    expect(record).not.toHaveProperty('recoveryCause');
    // Without the saved cause, the failed run keeps the entry it had before #284.
    const launch = { entrypoint: '/fixture/w.workflow.ts', tsconfig: null };
    expect(runNextCommands({ ...record, launch }, 'failed', stateDir)).toEqual([
      {
        why: 'Resume the failed run; completed steps are reused and failed ones run again.',
        argv: ['quiet-choir', 'workflow', 'resume', runId, '--state-dir', stateDir],
      },
    ]);
  });

  it('resume with the grant, clear the hint and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const invoked: string[] = [];
    const result = await runWorkflow(granted, {
      ...options,
      stateDir,
      runId,
      resume: true,
      grants: ['Editor'],
      harness: {
        invoke: (request) => {
          invoked.push(request.stepId);
          return Promise.resolve({ text: 'ok', sessionId: null });
        },
      },
    });
    expect(result.status).toBe('completed');
    expect(invoked).toEqual(['edit']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    expect(saved.recoveryHint).toBeUndefined();
    expect(saved.recoveryCause).toBeUndefined();
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    expect(SUPPORTED_SCHEMA_REVISION).toBe(39);
  });

  it('round-trip every recovery cause through the record parser', async () => {
    const causes = [
      { kind: 'grant', profile: 'edit', access: 'write' },
      { kind: 'grant', profile: 'text', access: 'write', classOnly: true },
      { kind: 'grant', profile: 'Typo', access: 'exec', unrecognizedTools: ['WebSerch'] },
      { kind: 'divergence' },
      { kind: 'map-changed', mapperOnly: true },
      { kind: 'configuration' },
      { kind: 'budget', flag: '--max-run-cost-usd' },
      { kind: 'authoring' },
      { kind: 'effect' },
      { kind: 'cancelled' },
    ] as const;
    await install();
    for (const cause of causes) {
      await editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = 10;
        raw['recoveryCause'] = cause;
      });
      const record = await readRun({ stateDir, runId });
      expect(record.recoveryCause).toEqual(cause);
      expect(recordSchemaDrift(record)).toBeUndefined();
    }
  });
});

describe('revision-ten records (a plain rejection before issues, #289)', () => {
  const runId = 'revision-ten';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-ten-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const even = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.number(),
    run: (ctx) =>
      ctx.ask('even', {
        prompt: 'Even number?',
        schema: z.number().refine((n) => n % 2 === 0, 'Must be even'),
      }),
  });
  const resume = () => ({ ...options, stateDir, runId, input: null, resume: true }) as const;

  it('read exactly as on main, with a rejection that has no issues, listed without them', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(10);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTenReadDigest);
    const rejections = record.steps['even']?.question?.rejections ?? [];
    expect(rejections).toHaveLength(1);
    expect(rejections[0]?.error).toContain('Must be even');
    expect(rejections[0]).not.toHaveProperty('issues');
    const pending = await listPending({ stateDir });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.rejections[0]).not.toHaveProperty('issues');
  });

  it('keep the plain entry beside a structured one, then complete and save the current revision', async () => {
    await install();
    await writeAnswer({ stateDir, runId, stepId: 'even', value: 3, by: 'agent:fixture' });
    expect((await runWorkflow(even, resume())).status).toBe('suspended');
    const rejections = (await readRun({ stateDir, runId })).steps['even']?.question?.rejections;
    expect(rejections).toHaveLength(2);
    expect(rejections?.[0]).not.toHaveProperty('issues');
    expect(rejections?.[1]?.issues).toEqual([
      { code: 'custom', path: [], message: 'Must be even' },
    ]);
    expect((await listPending({ stateDir }))[0]?.rejections[1]?.issues).toHaveLength(1);
    await writeAnswer({ stateDir, runId, stepId: 'even', value: 4, by: 'agent:fixture' });
    const result = await runWorkflow(even, resume());
    expect(result.status).toBe('completed');
    expect(result.output).toBe(4);
    const saved = await readRun({ stateDir, runId });
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect(saved.steps['even']?.question?.rejections).toHaveLength(2);
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-eleven records (a repeated failure before failureHistory, #300)', () => {
  const runId = 'revision-eleven';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-eleven-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const fanIn = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await Promise.all([
        ctx.codex.text('impl', { prompt: 'impl' }),
        ctx.codex.text('followups', { prompt: 'followups' }),
      ]);
      await ctx.codex.text('ship', { prompt: 'ship' });
      return null;
    },
  });
  const resume = (harness: Harness, strictReplay: boolean) =>
    ({
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
      harness,
      strictReplay,
      policy: [{ transcripts: 'off' }],
      // The record holds two equal failures of impl, which stop a step by default (#23).
      maxStepAgentAttempts: null,
    }) as const;
  const succeeding = (invoked: string[]): Harness => ({
    invoke: (request) => {
      invoked.push(request.stepId);
      return Promise.resolve({ text: 'ok', sessionId: null });
    },
  });

  it('read exactly as on main, with only the first failure stamp and no history', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(11);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionElevenReadDigest);
    const impl = record.steps['impl'];
    const followups = record.steps['followups'];
    expect(impl?.status).toBe('failed');
    expect(impl).not.toHaveProperty('failureHistory');
    // Failed in both runs; the stamp is still the first run's failure.
    expect(impl?.failureStamp).toBeDefined();
    expect(impl?.failureStamp).toBeLessThan(impl?.settleStamp ?? 0);
    expect(followups?.status).toBe('completed');
    expect(followups?.launchStamp).toBeGreaterThanOrEqual(impl?.failureStamp ?? 0);
  });

  it('keep the conservative watermark: strict replay stops on the healed step as on main', async () => {
    await install();
    const invoked: string[] = [];
    const error = await runWorkflow(fanIn, resume(succeeding(invoked), true)).catch(
      (cause: unknown) => cause,
    );
    let divergence: unknown = error;
    while (divergence instanceof Error && !(divergence instanceof ReplayDivergenceError))
      divergence = divergence.cause;
    expect(divergence).toBeInstanceOf(ReplayDivergenceError);
    expect(divergence).toMatchObject({ reason: 'healed' });
    expect((divergence as Error).message).toContain(
      'Healed step impl now succeeded; later recorded steps (followups)',
    );
    expect(invoked).toEqual(['impl']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['impl']).toMatchObject({ status: 'completed' });
    expect(saved.steps['impl']).not.toHaveProperty('failureHistory');
    expect(saved.steps['impl']).not.toHaveProperty('failureStamp');
  });

  it('resume without strict replay, warn about followups, and save the current revision', async () => {
    await install();
    const invoked: string[] = [];
    const result = await runWorkflow(fanIn, resume(succeeding(invoked), false));
    expect(result.status).toBe('completed');
    expect(invoked).toEqual(['impl', 'ship']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.replayWarnings?.[0]).toContain(
      'Healed step impl now succeeded; later recorded steps (followups)',
    );
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-twelve records (named-map steps before mapItems, #302)', () => {
  const runId = 'revision-twelve';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-twelve-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const keyed = (keys: string[], check: boolean) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await ctx.map('review', keys, { concurrency: 1, key: (key) => key }, async () => {
          await ctx.now('stamp');
          if (check) await ctx.now('check');
        });
        return null;
      },
    });
  const stampIds = ['review/a/stamp', 'review/b/stamp', 'review/gone/stamp'];

  it('read exactly as on main, with no recorded map items', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(12);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTwelveReadDigest);
    expect(Object.keys(record.steps).sort()).toEqual(stampIds);
    for (const id of stampIds) {
      expect(record.steps[id]?.status).toBe('completed');
      expect(record.steps[id]).not.toHaveProperty('mapItems');
    }
  });

  it('resume at the current revision: live steps record map items, replayed ones stay as saved', async () => {
    await install();
    const result = await runWorkflow(keyed(['a', 'gone', 'b'], true), {
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
    });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    // One execution launched every check, so they share the invocation digest.
    const invocation = saved.steps['review/a/check']?.mapItems?.[0]?.invocation;
    expect(invocation).toMatch(/^[0-9a-f]{64}$/u);
    expect(saved.steps['review/b/check']?.mapItems).toEqual([{ item: 'review/b/', invocation }]);
    expect(saved.steps['review/b/stamp']).not.toHaveProperty('mapItems');
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('fork without the removed key conservatively: a later surviving item runs live', async () => {
    await install();
    const fork = await runWorkflow(keyed(['a', 'b'], false), {
      ...options,
      stateDir,
      runId: 'revision-twelve-fork',
      input: null,
      forkFrom: { runId },
    });
    expect(fork.status).toBe('completed');
    // 'b' launched after the unrecorded 'gone' item settled, so it may have depended on it.
    expect(fork.steps['review/a/stamp']?.reusedFrom).toMatchObject({ runId });
    expect(fork.steps['review/b/stamp']?.reusedFrom).toBeUndefined();
    expect(fork.steps['review/b/stamp']?.mapItems).toEqual([
      { item: 'review/b/', invocation: expect.stringMatching(/^[0-9a-f]{64}$/u) as string },
    ]);
    expect(fork.forkedFrom).toMatchObject({ cursor: 1 });
  });
});

describe('revision-thirteen records (a pre-attempt grant refusal classified unknown, #311)', () => {
  const runId = 'revision-thirteen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-thirteen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // A raw class-only call, not a roster entry: an entry without its grant is refused at launch,
  // before the body runs, and records no rootCause, while this call is refused when it is reached.
  const granted = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('prepare');
      await ctx.claude.text('edit', {
        prompt: 'x',
        tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
      });
      return null;
    },
  });

  it('read exactly as on main, keeping the recorded unknown root-cause kind', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(13);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionThirteenReadDigest);
    expect(record.steps['edit']).toBeUndefined();
    // Nothing is rewritten: the kind main recorded stays, and readers report it as saved.
    expect(record.rootCause).toMatchObject({ stepId: 'edit', errorKind: 'unknown' });
    expect(rootCauseErrorKind(record)).toBe('unknown');
  });

  it('resume at the current revision: the same refusal now records a configuration kind', async () => {
    await install();
    const invoke = () => Promise.reject(new Error('fixture harness must not be invoked'));
    await expect(
      runWorkflow(granted, {
        ...options,
        stateDir,
        runId,
        input: null,
        resume: true,
        // The grant layer is opt-in since revision 18 (#577); the record does not carry it.
        requireGrants: true,
        harness: { invoke },
      }),
    ).rejects.toThrow('--grant write');
    const saved = await readRun({ stateDir, runId });
    expect(saved.rootCause).toMatchObject({
      stepId: 'edit',
      errorKind: 'configuration',
      effect: 'claude',
    });
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-fourteen records (a step callback with an inner command before innerCommands, #317)', () => {
  const runId = 'revision-fourteen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-fourteen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const probe = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('prepare');
      await ctx.step('probe', {
        input: null,
        schema: z.null(),
        run: async (context) => {
          await context.exec(['fixture-tool', 'status']);
          return null;
        },
      });
      return null;
    },
  });
  const execRunner = {
    run: () =>
      Promise.resolve({
        code: 0,
        signal: null,
        stdout: 'ok\n',
        stderr: '',
        truncated: false,
        durationMs: 1,
      }),
  };

  it('read exactly as on main, with a failed callback step and no inner commands', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(14);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionFourteenReadDigest);
    expect(record.steps['prepare']?.status).toBe('completed');
    expect(record.steps['probe']).toMatchObject({ status: 'failed', error: 'fixture tail' });
    expect(record.steps['probe']).not.toHaveProperty('innerCommands');
  });

  it('resume at the current revision: the rerun callback records its inner command', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(probe, {
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
      execRunner,
    });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    expect(saved.steps['probe']?.innerCommands).toEqual({
      attempt: 2,
      commands: [
        {
          command: ['fixture-tool', 'status'],
          envSha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as string,
          inputSha256: sha256(''),
          structured: false,
          result: { code: 0, signal: null, stdout: 'ok\n', stderr: '', truncated: false },
        },
      ],
    });
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  const setInner = (value: unknown) =>
    editSnapshot(runId, (raw) => {
      const steps = raw['steps'] as Record<string, Record<string, unknown>>;
      steps['probe'] = { ...steps['probe'], innerCommands: value };
    });

  it('validate innerCommands: one of result and error, digests and the command bound', async () => {
    await install();
    const valid = {
      command: { shell: 'true' },
      envSha256: 'a'.repeat(64),
      inputSha256: 'b'.repeat(64),
      structured: true,
      live: true,
      error: { kind: 'timeout', message: 'timed out' },
    };
    await setInner({ attempt: 1, commands: [valid], omitted: 3 });
    const record = await readRun({ stateDir, runId });
    expect(record.steps['probe']?.innerCommands).toEqual({
      attempt: 1,
      commands: [valid],
      omitted: 3,
    });
    for (const commands of [
      [{ ...valid, result: { code: 0, signal: null, stdout: '', stderr: '', truncated: false } }],
      [{ ...valid, error: undefined }],
      [{ ...valid, envSha256: 'env' }],
      Array.from({ length: 257 }, () => valid),
    ]) {
      await setInner({ attempt: 1, commands });
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('revision-fifteen records (a completed exec before scrubEnv, #337)', () => {
  const runId = 'revision-fifteen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-fifteen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const probe = (scrubEnv?: boolean) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await ctx.now('prepare');
        await ctx.exec(
          'probe',
          ['fixture-tool', 'status'],
          scrubEnv === undefined ? {} : { scrubEnv },
        );
        return null;
      },
    });
  const unexpected = {
    run: () => Promise.reject(new Error('the completed exec must not run again')),
  };

  it('read exactly as on main, with a completed exec summary and no scrubEnv', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(15);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionFifteenReadDigest);
    expect(record.steps['probe']).toMatchObject({ status: 'completed', kind: 'exec' });
    expect(record.steps['probe']?.exec).not.toHaveProperty('scrubEnv');
  });

  it('resume at the current revision, replaying the exec without running it', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    for (const scrubEnv of [undefined, false]) {
      const result = await runWorkflow(probe(scrubEnv), {
        ...options,
        stateDir,
        runId,
        input: null,
        resume: true,
        execRunner: unexpected,
      });
      expect(result.status).toBe('completed');
    }
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    expect(saved.steps['probe']).toEqual(original.steps['probe']);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('refuse a resume that enables the scrub on the completed exec', async () => {
    await install();
    await expect(
      runWorkflow(probe(true), {
        ...options,
        stateDir,
        runId,
        input: null,
        resume: true,
        execRunner: unexpected,
      }),
    ).rejects.toThrow('changed on a completed step');
  });

  it('validate a saved scrubEnv list and keep it through a read', async () => {
    await install();
    await editSnapshot(runId, (raw) => {
      const steps = raw['steps'] as Record<string, Record<string, unknown>>;
      const exec = steps['probe']?.['exec'] as Record<string, unknown>;
      steps['probe'] = { ...steps['probe'], exec: { ...exec, scrubEnv: ['EXTRA_NAME'] } };
    });
    expect((await readRun({ stateDir, runId })).steps['probe']?.exec?.scrubEnv).toEqual([
      'EXTRA_NAME',
    ]);
    await editSnapshot(runId, (raw) => {
      const steps = raw['steps'] as Record<string, Record<string, unknown>>;
      const exec = steps['probe']?.['exec'] as Record<string, unknown>;
      steps['probe'] = { ...steps['probe'], exec: { ...exec, scrubEnv: ['NOT-VALID'] } };
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('revision-sixteen records (a waiting question before generation, #371)', () => {
  const runId = 'revision-sixteen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-sixteen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const gate = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.boolean(),
    run: (ctx) => ctx.ask('gate', { prompt: 'Ship?', schema: z.boolean() }),
  });

  it('read exactly as on main, with a waiting question and no generation', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(16);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionSixteenReadDigest);
    expect(record).not.toHaveProperty('generation');
    expect(record.steps['gate']).toMatchObject({ kind: 'ask', status: 'waiting' });
  });

  it('bind an answer by createdAt, consume it and keep the record without a generation', async () => {
    await install();
    const { createdAt } = await readRun({ stateDir, runId });
    const delivery = await writeAnswer({ stateDir, runId, stepId: 'gate', value: true });
    expect(JSON.parse(await readFile(delivery.path, 'utf8'))).toMatchObject({
      runGeneration: createdAt,
      runCreatedAt: createdAt,
    });
    expect((await listPending({ stateDir }))[0]?.delivery).toMatchObject({
      state: 'queued',
      by: 'agent:unspecified',
    });
    const result = await runWorkflow(gate, {
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
    });
    expect(result.status).toBe('completed');
    expect(result.output).toBe(true);
    const saved = await readRun({ stateDir, runId });
    expect(saved.createdAt).toBe(createdAt);
    expect(saved).not.toHaveProperty('generation');
    expect(recordSchemaDrift(saved)).toBeUndefined();
    const raw = await rawSnapshot(runId);
    expect(raw['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    expect(raw).not.toHaveProperty('generation');
  });

  it('reject an answer bound to another generation', async () => {
    await install();
    const delivery = await writeAnswer({ stateDir, runId, stepId: 'gate', value: true });
    const envelope = JSON.parse(await readFile(delivery.path, 'utf8')) as Record<string, unknown>;
    await writeFile(delivery.path, JSON.stringify({ ...envelope, runGeneration: randomUUID() }));
    const result = await runWorkflow(gate, {
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
    });
    expect(result.status).toBe('suspended');
    expect((await readRun({ stateDir, runId })).steps['gate']?.question?.rejections).toEqual([
      expect.objectContaining({ error: 'Answer was addressed to an earlier run with this ID.' }),
    ]);
  });
});

describe('revision-seventeen records (a saved grant before requireGrants, #577)', () => {
  const runId = 'revision-seventeen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-seventeen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const fixer = (tail: boolean, call: boolean) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      roster: defineRoster({
        fixer: {
          harness: 'claude',
          tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
          maxTurns: 40,
          maxBudgetUsd: 5,
          timeoutMs: 1_800_000,
        },
      }),
      async run(ctx) {
        await ctx.now('prepare');
        if (call) await ctx.roster.fixer.text('fix', { prompt: 'x' });
        if (tail) throw new Error('fixture tail');
        return null;
      },
    });

  it('read exactly as on main, with a saved grant, its pin and no requireGrants', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(17);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionSeventeenReadDigest);
    expect(record).not.toHaveProperty('requireGrants');
    expect(record.grants).toEqual(['fixer']);
    expect(Object.keys(record.grantedProfiles ?? {})).toEqual(['fixer']);
    expect(record.capabilities?.requiredGrants).toEqual(['fixer']);
    expect(record.status).toBe('failed');
  });

  it('resume with the layer off, keep the saved grants and pins, and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(fixer(false, false), {
      ...options,
      stateDir,
      runId,
      resume: true,
    });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    expect(saved.grants).toEqual(original.grants);
    expect(saved.grantedProfiles).toEqual(original.grantedProfiles);
    expect(saved).not.toHaveProperty('requireGrants');
    // The manifest is recomputed with the layer off: labels stay, required grants go.
    expect(saved.capabilities?.requiredGrants).toEqual([]);
    expect(saved.capabilities?.profiles['fixer']?.access).toBe('write');
    expect(recordSchemaDrift(saved)).toBeUndefined();
    const raw = await rawSnapshot(runId);
    expect(raw['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    expect(raw).not.toHaveProperty('requireGrants');
  });

  it('honour the saved named grant when a later resume turns the layer on', async () => {
    await install();
    const invoked: string[] = [];
    const harness: Harness = {
      invoke: (request) => {
        invoked.push(request.stepId);
        return Promise.resolve({ text: 'ok', sessionId: null });
      },
    };
    // The saved pin digests the unpinned profile-era role, and the entry's digest includes its
    // harness, so that pin does not admit the same-named entry.
    await expect(
      runWorkflow(fixer(false, true), {
        ...options,
        stateDir,
        runId,
        resume: true,
        requireGrants: true,
        harness,
      }),
    ).rejects.toThrow('--grant fixer');
    expect(invoked).toEqual([]);
    // A pin saved for the entry itself is honoured.
    const entry = resolveCapabilities(fixer(false, true)).profiles['fixer'];
    if (entry === undefined) throw new Error('missing fixer entry');
    await editSnapshot(runId, (raw) => {
      raw['grantedProfiles'] = { fixer: profileGrantDigest(entry) };
    });
    const result = await runWorkflow(fixer(false, true), {
      ...options,
      stateDir,
      runId,
      resume: true,
      requireGrants: true,
      harness,
    });
    expect(result.status).toBe('completed');
    expect(invoked).toEqual(['fix']);
    const raw = await rawSnapshot(runId);
    expect(raw['requireGrants']).toBe(true);
    expect((await readRun({ stateDir, runId })).capabilities?.requiredGrants).toEqual(['fixer']);
  });

  it('refuse a requireGrants that is not a boolean', async () => {
    await install();
    await editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = 18;
      raw['requireGrants'] = 'yes';
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('revision-eighteen records (a manifest before roster pins, #579)', () => {
  const runId = 'revision-eighteen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-eighteen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const scout = (tail: boolean) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      // The stored scout role is the readonly preset, unpinned; the entry spells it out pinned.
      roster: defineRoster({
        scout: {
          harness: 'claude',
          tools: ['Read', 'Grep', 'Glob'],
          maxTurns: 25,
          maxBudgetUsd: 2,
          timeoutMs: 900_000,
        },
      }),
      async run(ctx) {
        await ctx.now('prepare');
        if (tail) throw new Error('fixture tail');
        return null;
      },
    });

  it('read exactly as on main, with profiles that carry no harness pin', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(18);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionEighteenReadDigest);
    expect(record.capabilities?.profiles['scout']).not.toHaveProperty('harness');
    expect(record.status).toBe('failed');
  });

  it('resume, keep the completed effect and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(scout(false), { ...options, stateDir, runId, resume: true });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    // Resume replaces the stored unpinned role with the pinned entry.
    expect(saved.capabilities?.profiles['scout']).toEqual({
      ...original.capabilities?.profiles['scout'],
      harness: 'claude',
    });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('revision-nineteen records (an agent request summary before promptTemplate, #582)', () => {
  const runId = 'revision-nineteen';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-nineteen-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const review = (tail: boolean) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await ctx.now('prepare');
        await ctx.claude.text('review', { prompt: 'Review the change.' });
        if (tail) throw new Error('fixture tail');
        return null;
      },
    });

  it('read exactly as on main, with an agent request summary and no promptTemplate', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(19);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionNineteenReadDigest);
    const step = record.steps['review'];
    expect(step?.request?.promptPreview).toBe('Review the change.');
    expect(step?.request).not.toHaveProperty('promptTemplate');
    expect(step?.attemptHistory?.[0]?.request).not.toHaveProperty('promptTemplate');
    expect(record.status).toBe('failed');
  });

  it('resume, replay the agent step without a harness and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(review(false), { ...options, stateDir, runId, resume: true });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['review']).toEqual(original.steps['review']);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  // ADR 0063 section 4 (#708): a format-7 record names the call's role in `profile`, which inspect
  // groups and prints; a roster call records its entry name in the same field.
  it('read profile on the attempts and the step request, and show it in inspect', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.formatVersion).toBe(7);
    const step = record.steps['review'];
    expect(step?.attemptHistory?.[0]?.profile).toBe('text');
    expect(step?.attemptHistory?.[0]?.request?.profile).toBe('text');
    expect(step?.request?.profile).toBe('text');
    const { summary } = await inspectRun({ stateDir, runId });
    expect(summary.agents.byRequest).toEqual([expect.objectContaining({ profile: 'text' })]);
    expect(summary.agents.recent).toEqual([
      expect.objectContaining({ id: 'review', profile: 'text' }),
    ]);
    expect(formatRunSummary(summary)).toContain('profile text');
  });

  it('record a roster entry as the profile of a new attempt and step request', async () => {
    const entry = 'roster-profile';
    const definition = defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.string(),
      roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'] } }),
      async run(ctx) {
        return (await ctx.roster.Reviewer.text('review', { prompt: 'Review the change.' })).output;
      },
    });
    const harness: Harness = { invoke: () => Promise.resolve({ text: 'ok', sessionId: null }) };
    await runWorkflow(definition, { ...options, stateDir, runId: entry, input: null, harness });
    const record = await readRun({ stateDir, runId: entry });
    const step = record.steps['review'];
    expect(step?.attemptHistory?.[0]?.profile).toBe('Reviewer');
    expect(step?.request?.profile).toBe('Reviewer');
    const { summary } = await inspectRun({ stateDir, runId: entry });
    expect(summary.agents.byRequest).toEqual([expect.objectContaining({ profile: 'Reviewer' })]);
    expect(formatRunSummary(summary)).toContain('profile Reviewer');
  });

  it('refuse a promptTemplate that is not a prompt name', async () => {
    await install();
    await editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = 20;
      const steps = raw['steps'] as Record<string, Record<string, Record<string, unknown>>>;
      const request = steps['review']?.['request'];
      if (request === undefined) throw new Error('fixture has no review request');
      request['promptTemplate'] = 'not a name';
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('revision-twenty records (a launch before launch.package, #584)', () => {
  const runId = 'revision-twenty';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-twenty-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const definition = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('prepare');
      return null;
    },
  });
  const launch = {
    entrypoint: '/fixture/schema.quiet-choir/workflows/main.ts',
    tsconfig: null,
    sources: { '/fixture/schema.quiet-choir/package.ts': 'b'.repeat(64) },
    package: { root: '/fixture/schema.quiet-choir', name: 'schema', version: '1' },
  };

  it('read exactly as on main, with a launch and no package', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(20);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTwentyReadDigest);
    expect(record.launch?.entrypoint).toBe('/fixture/workflows/main.ts');
    expect(record.launch).not.toHaveProperty('package');
    expect(record.status).toBe('failed');
  });

  it('resume with a package launch, replay the effect and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const result = await runWorkflow(definition, {
      ...options,
      stateDir,
      runId,
      resume: true,
      launch,
    });
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['prepare']).toEqual(original.steps['prepare']);
    expect(saved.launch?.package).toEqual(launch.package);
    expect(saved.launch?.policy).toEqual(original.launch?.policy);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it.each([
    ['a relative package root', { root: 'schema.quiet-choir', name: 'schema', version: '1' }],
    ['an unknown package key', { ...launch.package, workflows: [] }],
    ['a package without a version', { root: '/fixture/schema.quiet-choir', name: 'schema' }],
  ])('refuse %s', async (_label, value) => {
    await install();
    await editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = 21;
      (raw['launch'] as Record<string, unknown>)['package'] = value;
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

/** The export as it was before command failures got error rules (#507). */
const withoutErrorRules = (fixtures: HarnessFixtures): HarnessFixtures => ({
  ...fixtures,
  exec: fixtures.exec?.filter((rule) => rule.error === undefined) ?? [],
});

describe('revision-twenty-one records (failed attempts before failureOrigin, #831)', () => {
  const runId = 'revision-twenty-one';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-twenty-one-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }

  /** Another library's error class: only its name, and so its stack heading, is ConfigurationError. */
  class SdkError extends Error {
    public constructor(message: string) {
      super(message);
      this.name = 'ConfigurationError';
      Error.captureStackTrace(this, SdkError);
    }
  }
  const provider = (name: string, transport: () => () => Promise<never>) =>
    defineDecisionProvider({
      name,
      revision: 1,
      capabilities: { kinds: ['noul'], maxOptions: 2, levels: [2, 2], idempotencyKey: false },
      defaultModel: 'fixture-1',
      transport,
    });
  /** The answers of the generating run's `execRunner`, by the command's second argument. */
  const results: Record<string, { code: number; stdout: string; stderr: string } | Error> = {
    rejected: { code: 4, stdout: 'out', stderr: 'err' },
    absorbed: { code: 2, stdout: '', stderr: 'nope' },
    'no-json': { code: 1, stdout: '', stderr: 'dropped' },
    malformed: { code: 0, stdout: 'not json', stderr: '' },
    mismatch: { code: 0, stdout: '{"n":"x"}', stderr: '' },
    spawn: Object.assign(new Error('spawn fixture-tool ENOENT'), {
      code: 'ENOENT',
      phase: 'spawn',
    }),
    // A runner's own error with the text of an exit failure.
    lookalike: new ExecError('Command exited with 3.', 'process', {
      code: 3,
      signal: null,
      stdout: 'custom',
      stderr: '',
      truncated: false,
      durationMs: 0,
    }),
  };
  const ran: string[] = [];
  const execRunner: ProcessRunner = {
    run: ({ command }) => {
      const name = Array.isArray(command) ? String(command[1]) : '';
      ran.push(name);
      const result = results[name];
      if (result === undefined) throw new Error(`unknown fixture command ${name}`);
      return result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve({ ...result, signal: null, truncated: false, durationMs: 0 });
    },
  };
  beforeEach(() => {
    ran.length = 0;
  });
  // The generating run's definition: every identity is versioned or callback-free, so a test
  // transformer cannot change it.
  const failingSteps = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.record(z.string(), z.string()),
    decisions: [
      provider('broken', () => {
        throw new Error('missing token');
      }),
      provider('sdk', () => () => Promise.reject(new SdkError('socket closed'))),
      provider('plain', () => () => Promise.reject(new Error('socket hang up'))),
    ],
    async run(ctx) {
      await ctx.now('prepare');
      const absorbed = (call: Promise<unknown>) =>
        call.then(
          () => 'ok',
          (error: unknown) => (error instanceof ConfigurationError ? 'configuration' : 'ordinary'),
        );
      const settled = async (call: Promise<{ ok: boolean; error?: { kind: string } }>) => {
        const result = await call;
        return result.error?.kind ?? 'ok';
      };
      const ask = { state: null, questions: { go: noul({ instructions: 'Go?' }) } };
      const again = { retry: { maxAttempts: 2, delayMs: 0 } };
      const json = { schema: z.object({ n: z.number() }), onError: 'return' } as const;
      return {
        refused: await absorbed(
          ctx.decide('refused', { ...ask, ...again, provider: 'broken', onError: 'return' }),
        ),
        sdk: await absorbed(ctx.decide('sdk', { ...ask, provider: 'sdk' })),
        plain: await settled(ctx.decide('plain', { ...ask, provider: 'plain', onError: 'return' })),
        rejected: await settled(
          ctx.exec('rejected', ['fixture-tool', 'rejected'], { ...again, onError: 'return' }),
        ),
        absorbed: await absorbed(ctx.exec('absorbed', ['fixture-tool', 'absorbed'])),
        noJson: await settled(
          ctx.exec.json('no-json', ['fixture-tool', 'no-json'], { ...json, okExitCodes: [0, 1] }),
        ),
        malformed: await settled(ctx.exec.json('malformed', ['fixture-tool', 'malformed'], json)),
        mismatch: await settled(ctx.exec.json('mismatch', ['fixture-tool', 'mismatch'], json)),
        spawn: await settled(ctx.exec('spawn', ['fixture-tool', 'spawn'], { onError: 'return' })),
        lookalike: await absorbed(ctx.exec('lookalike', ['fixture-tool', 'lookalike'])),
      };
    },
  });
  const output = {
    refused: 'configuration',
    sdk: 'ordinary',
    plain: 'unknown',
    rejected: 'process',
    absorbed: 'ordinary',
    noJson: 'process',
    malformed: 'schema',
    mismatch: 'schema',
    spawn: 'process',
    lookalike: 'ordinary',
  };
  const attemptsOf = (record: RunRecord, id: string) => record.steps[id]?.attemptHistory ?? [];
  /** Every failed or cancelled attempt has an origin beside its error kind, and no other attempt. */
  function expectOriginsOnFailures(record: RunRecord): void {
    for (const id of Object.keys(record.steps))
      for (const attempt of attemptsOf(record, id)) {
        const failed = attempt.status === 'failed' || attempt.status === 'cancelled';
        expect(attempt.failureOrigin !== undefined, id).toBe(failed);
        expect(attempt.errorKind !== undefined, id).toBe(failed);
      }
  }
  const exportedSteps = (fixtures: HarnessFixtures) => ({
    exec: withoutErrorRules(fixtures).exec?.map((rule) => rule.step),
    errors: fixtures.exec?.filter((rule) => rule.error !== undefined).map((rule) => rule.step),
    decisions: Object.keys(fixtures.decisions ?? {}),
  });

  it('read exactly as on main, with no failureOrigin on any attempt', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(21);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTwentyOneReadDigest);
    expect(record.output).toEqual(output);
    for (const id of Object.keys(record.steps))
      for (const attempt of attemptsOf(record, id))
        expect(attempt).not.toHaveProperty('failureOrigin');
  });

  it('export exactly as on main, by message and stack heading, plus an error rule (#507)', async () => {
    await install();
    const exported = fixturesFromRun(await readRun({ stateDir, runId }));
    expect(digest(withoutErrorRules(exported))).toBe(revisionTwentyOneExportDigest);
    expect(exportedSteps(exported)).toEqual({
      // `lookalike` is taken for an exit failure.
      exec: ['rejected', 'absorbed', 'no-json', 'malformed', 'mismatch', 'lookalike'],
      errors: ['spawn'],
      // `sdk` is taken for a configuration failure like `refused`, and so left out.
      decisions: ['plain'],
    });
  });

  it('replay from that export takes the branches of the old run', async () => {
    await install();
    const fixtures = fixturesFromRun(await readRun({ stateDir, runId }));
    const harness = new FixtureHarness(fixtures);
    const replay = await runWorkflow(failingSteps, {
      ...options,
      stateDir,
      runId: 'replay',
      input: null,
      harness,
      decisionFixture: (request) => harness.decide(request),
      execRunner: new FixtureProcessRunner(fixtures, execRunner),
    });
    expect(ran).toEqual([]);
    // The old record cannot tell the SDK's error from quiet-choir's, so its replay is unmatched.
    expect(replay.output).toEqual({ ...output, sdk: 'configuration' });
  });

  it('keep every attempt and the export when the completed run is saved again', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    // Resuming a completed run never runs its body; resetting the policy makes it save the record.
    await runWorkflow(failingSteps, {
      ...options,
      stateDir,
      runId,
      resume: true,
      policyReset: true,
      execRunner,
    });
    expect(ran).toEqual([]);
    const saved = await readRun({ stateDir, runId });
    expect(saved.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect(saved.steps).toEqual(original.steps);
    expect(digest(withoutErrorRules(fixturesFromRun(saved)))).toBe(revisionTwentyOneExportDigest);
  });

  it('resume with the old attempts kept as saved, and export each step by its latest one', async () => {
    await install();
    // The same run, had its body thrown after the last step.
    await editSnapshot(runId, (raw) => {
      raw['status'] = 'failed';
      raw['error'] = 'fixture tail';
      raw['output'] = null;
    });
    const original = await readRun({ stateDir, runId });
    const resumed = await runWorkflow(failingSteps, {
      ...options,
      stateDir,
      runId,
      resume: true,
      execRunner,
    });
    expect(resumed.output).toEqual(output);
    // Settled failures are terminal and replay; absorbed ones run again, as before.
    expect(ran).toEqual(['absorbed', 'lookalike']);
    const saved = await readRun({ stateDir, runId });
    const origins: Record<string, unknown> = {};
    for (const [id, step] of Object.entries(saved.steps)) {
      const before = attemptsOf(original, id);
      expect(step.attemptHistory?.slice(0, before.length), id).toEqual(before);
      expect(step.identity, id).toEqual(original.steps[id]?.identity);
      expect(step.fingerprint, id).toBe(original.steps[id]?.fingerprint);
      const added = step.attemptHistory?.slice(before.length) ?? [];
      if (added.length === 0) expect(step, id).toEqual(original.steps[id]);
      else origins[id] = added.map((attempt) => attempt.failureOrigin);
    }
    expect(origins).toEqual({
      refused: ['configuration'],
      sdk: ['other'],
      absorbed: ['command-exit'],
      lookalike: ['other'],
    });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    // Replayed steps still export by their text; the lookalikes that ran again no longer mislead.
    expect(exportedSteps(fixturesFromRun(saved))).toEqual({
      exec: ['rejected', 'absorbed', 'no-json', 'malformed', 'mismatch'],
      errors: ['spawn', 'lookalike'],
      decisions: ['plain', 'sdk'],
    });
  });

  it('fork with reused old attempts copied as saved, exported by their text', async () => {
    await install();
    const source = await readRun({ stateDir, runId });
    const fork = await runWorkflow(failingSteps, {
      ...options,
      stateDir,
      runId: 'fork',
      input: null,
      forkFrom: { runId, reuse: 'matching' },
      execRunner,
    });
    expect(fork.output).toEqual(output);
    expect(ran).toEqual(['absorbed', 'lookalike']);
    const reused = Object.keys(fork.steps).filter((id) => fork.steps[id]?.reusedFrom);
    expect(reused.sort()).toEqual([
      'malformed',
      'mismatch',
      'no-json',
      'plain',
      'prepare',
      'rejected',
      'spawn',
    ]);
    for (const id of reused) expect(attemptsOf(fork, id)).toEqual(attemptsOf(source, id));
    expect(exportedSteps(fixturesFromRun(fork))).toEqual({
      exec: ['rejected', 'absorbed', 'no-json', 'malformed', 'mismatch'],
      errors: ['spawn', 'lookalike'],
      decisions: ['plain', 'sdk'],
    });
    // A fork of the fork copies the recorded origins of settled failures as well.
    const settled = defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.boolean(),
      run: async (ctx) =>
        (await ctx.exec('exit', ['fixture-tool', 'rejected'], { onError: 'return' })).ok,
    });
    const run = { ...options, stateDir, input: null, execRunner } as const;
    await runWorkflow(settled, { ...run, runId: 'settled' });
    ran.length = 0;
    const copy = await runWorkflow(settled, {
      ...run,
      runId: 'settled-fork',
      forkFrom: { runId: 'settled' },
    });
    expect(ran).toEqual([]);
    expect(copy.steps['exit']?.reusedFrom).toMatchObject({ runId: 'settled' });
    expect(attemptsOf(copy, 'exit').at(-1)?.failureOrigin).toBe('command-exit');
    expect(fixturesFromRun(copy).exec).toMatchObject([{ step: 'exit', code: 4 }]);
  });

  it('show a new origin in the full record only, not in summaries, events or usage', async () => {
    const events: unknown[] = [];
    const run = await runWorkflow(failingSteps, {
      ...options,
      stateDir,
      runId: 'fresh',
      input: null,
      execRunner,
      onEvent: (event) => {
        events.push(event);
      },
    });
    const { run: full, summary } = await inspectRun({ stateDir, runId: 'fresh' });
    expectOriginsOnFailures(full);
    expect(attemptsOf(full, 'rejected').map((attempt) => attempt.failureOrigin)).toEqual([
      'command-exit',
      'command-exit',
    ]);
    expect(events).not.toHaveLength(0);
    for (const projection of [
      summary,
      events,
      recordEventLines(full, null, 'all').lines,
      summarizeRunResult(run, stateDir),
      summarizeUsage(full),
      // A caught or settled error the body sees is unchanged too.
      full.steps['rejected']?.settledError,
    ])
      expect(JSON.stringify(projection)).not.toContain('failureOrigin');
  });

  it('save an origin on a cancelled attempt too: other, whatever the cancellation interrupted', async () => {
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const cancelling = defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.string(),
      run: (ctx) =>
        ctx
          .map('items', ['root', 'sibling'], { concurrency: 2, cancelSiblings: true }, (item) =>
            ctx.step('work', {
              input: item,
              schema: z.null(),
              run: async ({ signal }) => {
                if (item === 'root') {
                  await running;
                  throw new Error('root failure');
                }
                const aborted = once(signal, 'abort');
                started();
                await aborted;
                throw new ConfigurationError('raised while stopping');
              },
            }),
          )
          .then(
            () => 'completed',
            () => 'absorbed',
          ),
    });
    const run = { ...options, stateDir, runId: 'cancelled', input: null };
    expect((await runWorkflow(cancelling, run)).output).toBe('absorbed');
    const saved = await readRun({ stateDir, runId: 'cancelled' });
    expect(attemptsOf(saved, 'items/0/work')).toMatchObject([
      { status: 'failed', errorKind: 'unknown', failureOrigin: 'other' },
    ]);
    expect(attemptsOf(saved, 'items/1/work')).toMatchObject([
      { status: 'cancelled', errorKind: 'cancelled', failureOrigin: 'other' },
    ]);
    expectOriginsOnFailures(saved);
  });

  it('accept every declared origin and refuse an unknown one', async () => {
    await install();
    const setOrigin = (origin: string, revision: number) =>
      editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = revision;
        const steps = raw['steps'] as Record<string, { attemptHistory: Record<string, unknown>[] }>;
        const attempt = steps['absorbed']?.attemptHistory[0];
        if (attempt === undefined) throw new Error('fixture has no absorbed attempt');
        attempt['failureOrigin'] = origin;
      });
    for (const origin of failureOriginSchema.options) {
      await setOrigin(origin, SUPPORTED_SCHEMA_REVISION);
      const record = await readRun({ stateDir, runId });
      expect(attemptsOf(record, 'absorbed')[0]?.failureOrigin).toBe(origin);
    }
    await setOrigin('future', SUPPORTED_SCHEMA_REVISION);
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
    // An origin a later revision adds is the ordinary upgrade refusal, and nothing is written.
    await setOrigin('future', SUPPORTED_SCHEMA_REVISION + 1);
    const before = await bytes(runId);
    for (const attempt of [
      readRun({ stateDir, runId }),
      runWorkflow(failingSteps, { ...options, stateDir, runId, resume: true, execRunner }),
    ]) {
      const error = await refusal(attempt);
      expect(error.code).toBe('run.incompatible');
      expect(error.message).toContain('Upgrade quiet-choir');
    }
    expect(ran).toEqual([]);
    expect(await bytes(runId)).toEqual(before);
  });
});

describe('revision-twenty-two records (failed commands before started and heads, #760)', () => {
  const runId = 'revision-twenty-two';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-twenty-two-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const result = (fields: Partial<ExecResult>): ExecResult => ({
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    truncated: false,
    durationMs: 0,
    ...fields,
  });
  const long = `FIRST FAILURE\n${'at frame\n'.repeat(300)}SUMMARY`;
  /** The answers of the generating run's `execRunner`, by the command's second argument. */
  const results: Record<string, () => ExecResult | Error> = {
    exit: () => result({ code: 4, stdout: 'out', stderr: long, durationMs: 12 }),
    cut: () => result({ code: 3, stdout: 'kept', truncated: true }),
    tail: () => result({ code: 1, stdout: long }),
    spawn: () => {
      const cause = Object.assign(new Error('Cannot start fixture-tool. Check the executable.'), {
        code: 'ENOENT',
        phase: 'spawn',
      });
      return new ExecError(cause.message, 'process', result({ code: null }), { cause });
    },
    timeout: () =>
      new ExecError(
        'fixture-tool exceeded its 300ms deadline.',
        'timeout',
        result({
          code: null,
          signal: 'SIGTERM',
          stdout: long,
          stderr: 'waiting',
          durationMs: 327,
        }),
      ),
    killed: () => result({ code: null, signal: 'SIGKILL', stderr: 'partial' }),
    plain: () => new Error('pipe closed'),
    unmatched: () => new ConfigurationError('No exec fixture matches.'),
    log: () => result({ stdout: 'commit 1\ncommit 9', truncated: true }),
  };
  const ran: string[] = [];
  const execRunner: ProcessRunner = {
    run: ({ command }) => {
      const name = Array.isArray(command) ? String(command[1]) : '';
      ran.push(name);
      const value = results[name]?.();
      if (value === undefined) throw new Error(`unknown fixture command ${name}`);
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    },
  };
  beforeEach(() => {
    ran.length = 0;
  });
  // The generating run's definition: every identity is versioned or callback-free, so a test
  // transformer cannot change it.
  const failingCommands = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.record(z.string(), z.json()),
    async run(ctx) {
      await ctx.now('prepare');
      const settled = async (call: Promise<{ ok: boolean; error?: unknown }>) =>
        ((await call).error ?? null) as JsonValue;
      const absorbed = (call: Promise<unknown>) =>
        call.then(
          () => 'ok',
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      const tool = (name: string) => ['fixture-tool', name] as const;
      const back = { onError: 'return' } as const;
      return {
        exit: await settled(ctx.exec('exit', tool('exit'), back)),
        cut: await settled(ctx.exec('cut', tool('cut'), back)),
        tail: await settled(ctx.exec.json('tail', tool('tail'), { ...back, schema: z.null() })),
        spawn: await settled(ctx.exec('spawn', tool('spawn'), back)),
        timeout: await settled(ctx.exec('timeout', tool('timeout'), back)),
        plain: await settled(ctx.exec('plain', tool('plain'), back)),
        killed: await absorbed(ctx.exec('killed', tool('killed'))),
        unmatched: await absorbed(ctx.exec('unmatched', tool('unmatched'))),
        log: await absorbed(git(ctx, 'log', ['log'])),
        inner: await ctx.step('inner', {
          identity: 'version',
          version: '1',
          input: null,
          schema: z.json(),
          run: async ({ exec }) => {
            const failed = await exec(tool('spawn'), back);
            await exec(tool('unmatched')).catch(() => undefined);
            return failed as unknown as JsonValue;
          },
        }),
      };
    },
  });

  /** What the body sees in other words than on main. */
  const reworded = {
    // The absorbed failure runs again, and its new message quotes stderr (#763).
    killed: 'Command exited with SIGKILL. stderr: partial',
    // The saved step replays its truncated output, so the helper still refuses it (#790).
    log: expect.stringMatching(
      /^Step log is saved with incomplete .* new step ID, or fork/u,
    ) as unknown,
  };

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(22);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTwentyTwoReadDigest);
  });

  it('export exactly as on main, plus an error rule for each other command failure (#507) and truncated on cut output (#865)', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    const exported = fixturesFromRun(record);
    const results = withoutErrorRules(exported);
    // The settled `cut` and the completed `log` were cut. Without that flag, both rules are as before.
    expect(results.exec?.filter((rule) => rule.truncated).map((rule) => rule.step)).toEqual([
      'cut',
      'log',
    ]);
    const exec = results.exec?.map((rule) =>
      Object.fromEntries(Object.entries(rule).filter(([name]) => name !== 'truncated')),
    );
    expect(digest({ ...results, exec })).toBe(revisionTwentyTwoExportDigest);
    const tail = long.slice(-1024);
    const errors = exported.exec?.filter((rule) => rule.error !== undefined) ?? [];
    expect(
      Object.fromEntries(
        errors.map(({ step, argvPrefix, error, kind, diagnostics }) => [
          `${step} ${argvPrefix?.[1] ?? ''}`,
          { error, kind, diagnostics },
        ]),
      ),
    ).toEqual({
      // A tail of the full 1024 characters may have been cut, and nothing says whether it started.
      'tail tail': { error: 'Command exited with 1.', diagnostics: { code: 1, stdout: tail } },
      'spawn spawn': { error: 'Cannot start fixture-tool. Check the executable.' },
      'timeout timeout': {
        error: 'fixture-tool exceeded its 300ms deadline.',
        kind: 'timeout',
        diagnostics: { signal: 'SIGTERM', stdout: tail, stderr: 'waiting' },
      },
      'plain plain': { error: 'pipe closed', kind: 'unknown' },
      'killed killed': {
        error: 'Command exited with SIGKILL.',
        diagnostics: { signal: 'SIGKILL', stderr: 'partial' },
      },
      'inner spawn': { error: 'Cannot start fixture-tool. Check the executable.' },
    });

    // The replay settles each error as recorded: it does not invent `started`.
    const harness = new FixtureHarness(exported);
    const replay = await runWorkflow(failingCommands, {
      ...options,
      stateDir,
      runId: 'replay',
      input: null,
      harness,
      execRunner: new FixtureProcessRunner(exported, execRunner),
    });
    expect(ran).toEqual([]);
    for (const id of ['tail', 'spawn', 'timeout', 'plain'])
      expect(replay.steps[id]?.settledError, id).not.toHaveProperty('started');
    expect(replay.steps['timeout']?.settledError).toMatchObject(
      record.steps['timeout']?.settledError ?? {},
    );
    // The helper of `log` now refuses cut output while the command runs (#790), which the replay of
    // its truncated rule shows. The old run refused the same output after the step had completed.
    const replayed = fixturesFromRun(replay).exec?.filter((rule) => rule.error !== undefined);
    expect(replayed?.filter((rule) => rule.step !== 'log')).toEqual(errors);
    expect(replayed?.find((rule) => rule.step === 'log')).toMatchObject({
      error: 'Command output is incomplete.',
      kind: 'output-limit',
      diagnostics: { truncated: true },
    });
  });

  it('resume with every settled command replayed as saved', async () => {
    await install();
    // The same run, had its body thrown after the last step.
    await editSnapshot(runId, (raw) => {
      raw['status'] = 'failed';
      raw['error'] = 'fixture tail';
    });
    const original = await readRun({ stateDir, runId });
    const resumed = await runWorkflow(failingCommands, {
      ...options,
      stateDir,
      runId,
      resume: true,
      execRunner,
    });
    // Absorbed failures run again; settled and completed steps do not.
    expect(ran).toEqual(['killed', 'unmatched']);
    expect(resumed.output).toEqual({ ...(original.output as object), ...reworded });
    const saved = await readRun({ stateDir, runId });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    for (const [id, step] of Object.entries(saved.steps))
      if (!['killed', 'unmatched'].includes(id)) expect(step, id).toEqual(original.steps[id]);
  });

  it('fork with every settled command copied as saved', async () => {
    await install();
    const source = await readRun({ stateDir, runId });
    const fork = await runWorkflow(failingCommands, {
      ...options,
      stateDir,
      runId: 'fork',
      input: null,
      forkFrom: { runId, reuse: 'matching' },
      execRunner,
    });
    expect(ran).toEqual(['killed', 'unmatched']);
    expect(fork.output).toEqual({ ...(source.output as object), ...reworded });
    for (const id of ['exit', 'cut', 'tail', 'spawn', 'timeout', 'plain']) {
      expect(fork.steps[id]?.reusedFrom, id).toMatchObject({ runId });
      expect(fork.steps[id]?.settledError, id).toEqual(source.steps[id]?.settledError);
      expect(fork.steps[id]?.attemptHistory, id).toEqual(source.steps[id]?.attemptHistory);
    }
  });

  it('validate a saved passEnv list and keep it through a read (#792)', async () => {
    await install();
    const source = await readRun({ stateDir, runId });
    for (const id of Object.keys(source.steps))
      expect(source.steps[id]?.exec ?? {}, id).not.toHaveProperty('passEnv');
    await editSnapshot(runId, (raw) => {
      const steps = raw['steps'] as Record<string, Record<string, Record<string, unknown>>>;
      Object.assign(steps['exit']?.['exec'] ?? {}, { passEnv: ['PATH'] });
    });
    expect((await readRun({ stateDir, runId })).steps['exit']?.exec?.passEnv).toEqual(['PATH']);
    await editSnapshot(runId, (raw) => {
      const steps = raw['steps'] as Record<string, Record<string, Record<string, unknown>>>;
      Object.assign(steps['exit']?.['exec'] ?? {}, { passEnv: ['QUIET_CHOIR_RUN_ID'] });
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });

  it('validate the fields a newer record adds, and keep them through a read', async () => {
    await install();
    const edit = (fields: object) =>
      editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
        const step = (raw['steps'] as Record<string, Record<string, object>>)['spawn'];
        if (step === undefined) throw new Error('fixture has no spawn step');
        Object.assign(step['settledError'] ?? {}, fields);
      });
    const added = {
      started: false,
      truncated: false,
      durationMs: 4,
      stdoutHead: 'a',
      stderrHead: 'b',
    };
    await edit(added);
    expect((await readRun({ stateDir, runId })).steps['spawn']?.settledError).toMatchObject(added);
    for (const bad of [
      { started: 'no' },
      { truncated: 1 },
      { durationMs: -1 },
      { stdoutHead: 'x'.repeat(1025) },
    ]) {
      await edit({ ...added, ...bad });
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('records of cut output before its ends were kept apart (#764)', () => {
  const runId = 'cut-output';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/cut-output-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const joined = `${'A'.repeat(1200)}${'B'.repeat(1200)}`;
  const refuse: ProcessRunner = { run: () => Promise.reject(new Error('a command ran again')) };
  const tool = (name: string) => ['fixture-tool', name] as const;
  // The generating run's definition. Its identities are versioned or callback-free.
  const cutOutput = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.json(),
    async run(ctx) {
      await ctx.now('prepare');
      const cut = await ctx.exec('cut', tool('cut'));
      const failed = await ctx.exec('failed', tool('failed'), { onError: 'return' });
      await ctx.step('inner', {
        identity: 'version',
        version: '1',
        input: null,
        schema: z.null(),
        run: async ({ exec }) => {
          await exec(tool('inner'));
          return null;
        },
      });
      return z.json().parse({ cut, failed });
    },
  });

  it('read and export exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(28);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(cutOutputReadDigest);
    expect(digest(fixturesFromRun(record))).toBe(cutOutputExportDigest);
  });

  it('replay a completed command with the text it saved', async () => {
    await install();
    await editSnapshot(runId, (raw) => {
      raw['status'] = 'failed';
      raw['error'] = 'fixture tail';
    });
    const original = await readRun({ stateDir, runId });
    const resumed = await runWorkflow(cutOutput, {
      ...options,
      stateDir,
      runId,
      resume: true,
      execRunner: refuse,
    });
    expect(resumed.output).toEqual(original.output);
    expect(resumed.output).toMatchObject({ cut: { stdout: joined, truncated: true } });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('validate the shapes a newer record adds, and keep them through a read', async () => {
    await install();
    const excerpt = { head: 'A', tail: 'B', omittedBytes: 3 };
    const edit = (stdout: unknown, stdoutOmittedBytes: unknown) =>
      editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
        const steps = raw['steps'] as Record<string, Record<string, object>>;
        Object.assign(steps['failed']?.['execError'] ?? {}, { stdoutOmittedBytes });
        Object.assign(steps['failed']?.['settledError'] ?? {}, { stdoutOmittedBytes });
        const inner = steps['inner']?.['innerCommands'] as { commands: { result: object }[] };
        Object.assign(inner.commands[0]?.result ?? {}, { stdout });
      });
    await edit(excerpt, 3);
    const { failed, inner } = (await readRun({ stateDir, runId })).steps;
    expect(failed?.execError?.stdoutOmittedBytes).toBe(3);
    expect(failed?.settledError).toMatchObject({ stdoutOmittedBytes: 3 });
    expect(inner?.innerCommands?.commands[0]?.result?.stdout).toEqual(excerpt);
    for (const [stdout, omitted] of [
      [{ ...excerpt, omittedBytes: 0 }, 3],
      [{ head: 'A' }, 3],
      [{ ...excerpt, middle: '' }, 3],
      [excerpt, 0],
    ]) {
      await edit(stdout, omitted);
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('records of completed writes before new files followed the umask (#798)', () => {
  const runId = 'written-files';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/written-files-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // The generating run's definition, without the throw that ended its body.
  const writtenFiles = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.json(),
    async run(ctx) {
      await ctx.now('prepare');
      const path = (name: string) => `quiet-choir-fixture/written/${name}.md`;
      const inside = await ctx.writeFile('inside', path('inside'), 'text');
      const allowed = await ctx.writeFile('allowed', path('allowed'), 'text', {
        ifMatch: null,
        allowOutsideCwd: true,
        onError: 'return',
      });
      return z.json().parse({ inside, allowed });
    },
  });

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(28);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(writtenFilesReadDigest);
  });

  it('resume with every write replayed as saved', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const resumed = await runWorkflow(writtenFiles, { ...options, stateDir, runId, resume: true });
    expect(resumed.output).toEqual({
      inside: original.steps['inside']?.output,
      allowed: { ok: true, value: original.steps['allowed']?.output },
    });
    // A write that ran again would add an attempt.
    expect((await readRun({ stateDir, runId })).steps).toEqual(original.steps);
  });
});

describe('revision-twenty-three records (settled file failures before reasons, #755)', () => {
  const runId = 'revision-twenty-three';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/revision-twenty-three-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const ran: string[] = [];
  const execRunner: ProcessRunner = {
    run: ({ command }) => {
      ran.push(Array.isArray(command) ? String(command[1]) : '');
      return Promise.reject(
        new ExecError('fixture-tool exceeded its 300ms deadline.', 'timeout', {
          code: null,
          signal: 'SIGTERM',
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: 327,
        }),
      );
    },
  };
  let stage: 'refused' | 'tail' | 'done';
  beforeEach(() => {
    ran.length = 0;
    stage = 'done';
  });
  // The generating run's definitions: every identity is versioned or callback-free, so a test
  // transformer cannot change it.
  const child = defineWorkflow({
    name: 'schema-revision-child',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.map('items', [0], { concurrency: 1 }, async () => {
        try {
          await ctx.exec('slow', ['fixture-tool', 'slow']);
        } catch (error) {
          throw new Error('wrapper', { cause: error });
        }
      });
      return null;
    },
  });
  const absent = 'quiet-choir-fixture/none.md';
  const failingFiles = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.record(z.string(), z.json()),
    children: [child],
    async run(ctx) {
      await ctx.now('prepare');
      const back = { onError: 'return' } as const;
      const settled = async (call: Promise<{ ok: boolean; error?: unknown }>) =>
        ((await call).error ?? null) as JsonValue;
      const output = {
        missing: await settled(ctx.readFile('missing', absent, back)),
        directory: await settled(ctx.readFile('directory', '.', back)),
        baseline: await settled(
          ctx.writeFile('baseline', absent, 'new', { ...back, ifMatch: '0'.repeat(64) }),
        ),
        frame: await settled(ctx.workflow('frame', child, null, back)),
      };
      if (stage === 'refused')
        await ctx.claude.text('edit', {
          prompt: 'x',
          tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
        });
      if (stage === 'tail') throw new Error('fixture tail');
      return output;
    },
  });
  const files = ['missing', 'directory', 'baseline'];
  const runFailedLines = (record: RunRecord): unknown[] =>
    recordEventLines(record, null, 'all')
      .lines.map((line) => JSON.parse(line) as { ev: string })
      .filter((line) => line.ev === 'run.failed');

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(23);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(revisionTwentyThreeReadDigest);
  });

  it('follow as on main: the refusal before a later resume has no error kind (#515)', async () => {
    await install();
    const [refused, last] = runFailedLines(await readRun({ stateDir, runId }));
    expect(refused).toMatchObject({ step: 'edit' });
    expect(refused).not.toHaveProperty('errorKind');
    expect(refused).not.toHaveProperty('retryable');
    expect(last).toMatchObject({ msg: 'fixture tail' });
  });

  it('resume with every settled failure replayed as saved, without a reason', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const resumed = await runWorkflow(failingFiles, {
      ...options,
      stateDir,
      runId,
      resume: true,
      execRunner,
    });
    expect(ran).toEqual([]);
    expect(resumed.output).toEqual({
      missing: {
        message: "ENOENT: no such file or directory, open '/quiet-choir-fixture/none.md'",
        kind: 'process',
        attempts: 1,
      },
      directory: { message: 'File effects require a regular file.', kind: 'unknown', attempts: 1 },
      baseline: {
        message: 'File ifMatch failed: current content does not match the expected baseline.',
        kind: 'unknown',
        attempts: 1,
      },
      frame: { message: 'wrapper', kind: 'unknown', attempts: 1, stepId: 'frame/items/0/slow' },
    });
    const saved = await readRun({ stateDir, runId });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    expect(saved.steps).toEqual(original.steps);
    expect(saved.children).toEqual(original.children);
  });

  it('resume into the same refusal, whose event keeps its kind beside the old one (#515)', async () => {
    await install();
    stage = 'refused';
    const resume = { ...options, stateDir, runId, resume: true, execRunner } as const;
    await expect(runWorkflow(failingFiles, resume)).rejects.toThrow('--grant write');
    stage = 'tail';
    await expect(runWorkflow(failingFiles, resume)).rejects.toThrow('fixture tail');
    const record = await readRun({ stateDir, runId });
    const refusals = record.events?.filter((event) => event.stepId === 'edit') ?? [];
    expect(refusals.map((event) => event.errorKind)).toEqual([undefined, 'configuration']);
    const lines = runFailedLines(record);
    expect(lines).toHaveLength(4);
    expect(lines[0]).not.toHaveProperty('errorKind');
    expect(lines[2]).toMatchObject({ step: 'edit', errorKind: 'configuration', retryable: false });
    await editSnapshot(runId, (raw) => {
      for (const event of raw['events'] as Record<string, unknown>[]) event['errorKind'] = 'other';
    });
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });

  it('fork with every settled file failure copied as saved', async () => {
    await install();
    const source = await readRun({ stateDir, runId });
    const fork = await runWorkflow(failingFiles, {
      ...options,
      stateDir,
      runId: 'fork',
      input: null,
      forkFrom: { runId, reuse: 'matching' },
      execRunner,
    });
    for (const id of files) {
      expect(fork.steps[id]?.reusedFrom, id).toMatchObject({ runId });
      expect(fork.steps[id]?.settledError, id).toEqual(source.steps[id]?.settledError);
    }
  });

  it('validate the reason a newer record adds, and keep it through a read', async () => {
    await install();
    const edit = (fields: object) =>
      editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
        const step = (raw['steps'] as Record<string, Record<string, object>>)['missing'];
        if (step === undefined) throw new Error('fixture has no missing step');
        Object.assign(step['settledError'] ?? {}, fields);
      });
    for (const added of [
      { reason: 'missing', path: 'docs/none.md', foundSha256: null },
      { reason: 'changed', path: 'docs/none.md', foundSha256: '0'.repeat(64) },
    ]) {
      await edit(added);
      expect((await readRun({ stateDir, runId })).steps['missing']?.settledError).toMatchObject(
        added,
      );
    }
    for (const bad of [{ reason: 'gone' }, { path: 1 }, { foundSha256: 'abc' }]) {
      await edit({ reason: 'missing', path: 'docs/none.md', foundSha256: null, ...bad });
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('records with settled merges before their reasons (#796)', () => {
  const runId = 'settled-merges';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/settled-merges-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // The commits of the generating run's temporary repository, which no test has.
  const base = '2ef65d328256da90291754131041584abc8229dd';
  const input = (commit: string) => ({ base, commit, ref: null, files: [] });
  const one = input('12609147e9aa4dafefc2f39de989698d60bd920a');
  const two = input('f615e61842de8fd64086b282c0caeda2e6178245');
  let results: Record<string, unknown> = {};
  // The generating run's definition, which now keeps its results instead of failing.
  const settledMerges = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      results = {
        merged: await ctx.merge('merged', [one]),
        conflict: await ctx.merge('conflict', [one, two], {
          onConflict: 'fail',
          onError: 'return',
        }),
        dirty: await ctx.merge('dirty', [one], { target: 'checkout', onError: 'return' }),
        occupied: await ctx.merge('occupied', [one], {
          target: { branch: 'main' },
          onError: 'return',
        }),
        invalid: await ctx.merge('invalid', [one], {
          target: { branch: 'bad..name' },
          onError: 'return',
        }),
      };
      return null;
    },
  });

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(22);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(settledMergesReadDigest);
  });

  it('replay every merge as saved, without Git', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const run = vi.fn<ProcessRunner['run']>(() => {
      throw new Error('replay must not run Git');
    });
    await runWorkflow(settledMerges, {
      ...options,
      stateDir,
      runId,
      resume: true,
      // The generating run's body ended with a throw, so its text differs.
      acceptCodeChange: true,
      processRunner: { run },
    });
    expect(run).not.toHaveBeenCalled();
    const settled = (id: string) => ({ ok: false, error: original.steps[id]?.settledError });
    expect(results).toEqual({
      merged: original.steps['merged']?.output,
      conflict: settled('conflict'),
      dirty: settled('dirty'),
      occupied: settled('occupied'),
      invalid: settled('invalid'),
    });
    for (const id of ['conflict', 'dirty', 'occupied', 'invalid'])
      expect(Object.keys(original.steps[id]?.settledError ?? {}).sort()).toEqual([
        'attempts',
        'kind',
        'message',
      ]);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps).toEqual(original.steps);
    expect(saved.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe.each([
  {
    name: 'rule, command and memory instruction sources (#436)',
    fixture: 'instruction-sources-checkpoint.json',
    runId: 'revision-twenty-two',
    revision: 22,
    read: instructionSourcesReadDigest,
    recorded: [['user', 'claude-md', '/home/fixture/.claude/CLAUDE.md']],
    added: ['rule', 'command', 'memory'],
  },
  {
    name: 'agent-definition instruction sources (#883)',
    fixture: 'agent-definitions-checkpoint.json',
    runId: 'revision-twenty-seven',
    revision: 27,
    read: agentDefinitionsReadDigest,
    recorded: [
      ['user', 'claude-md', '/home/fixture/.claude/CLAUDE.md'],
      ['project', 'skill', '/added/.claude/skills/one/SKILL.md'],
      ['project', 'command', '/added/.claude/commands/run.md'],
    ],
    added: ['agent-definition'],
  },
] as const)('records before $name', ({ fixture, runId, revision, read, recorded, added }) => {
  const before = recorded.map(([scope, kind, path]) => ({
    scope,
    kind,
    path,
    sha256: 'e'.repeat(64),
  }));
  async function install(): Promise<void> {
    const text = await readFile(
      new URL(`./fixtures/schema-revision/${fixture}`, import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, text);
    await writeFile(paths(runId).journal, '');
  }

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(revision);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(read);
    expect(record.projectInstructions).toEqual([{ harness: 'claude', cwd: '/', sources: before }]);
    expect(record.steps['write']?.status).toBe('failed');
  });

  it('resume, take the new source kinds and are saved with the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const sources = [
      ...before,
      ...added.map((kind) => ({
        scope: 'project' as const,
        kind,
        path: `/${kind}.md`,
        sha256: 'f'.repeat(64),
      })),
    ];
    const invoked: string[] = [];
    const harness: Harness = {
      projectInstructions: () => Promise.resolve({ sources }),
      invoke: (request) => {
        invoked.push(request.stepId);
        return Promise.resolve({ text: 'ok', sessionId: null });
      },
    };
    const result = await runWorkflow(
      defineWorkflow({
        name: 'schema-revision',
        version: '1',
        input: z.null(),
        output: z.null(),
        async run(ctx) {
          await ctx.claude.text('read', { prompt: 'x' });
          await ctx.claude.text('write', { prompt: 'y' });
          return null;
        },
      }),
      { ...options, stateDir, runId, resume: true, harness, policy: [{ transcripts: 'off' }] },
    );
    expect(result.status).toBe('completed');
    expect(invoked).toEqual(['write']);
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['read']).toEqual(original.steps['read']);
    expect(saved.projectInstructions).toEqual([{ harness: 'claude', cwd: '/', sources }]);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('records before the prepared files of a handle (#913)', () => {
  const runId = 'prepared-worktree';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/prepared-worktree-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const caches = async () =>
    Object.values((await readRun({ stateDir, runId })).worktrees?.caches ?? {});

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(28);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(preparedWorktreeReadDigest);
    expect(await caches()).toMatchObject([{ setupPaths: ['node_modules'], state: 'ready' }]);
  });

  it('keep the names that a newer record adds, and refuse other values', async () => {
    await install();
    const edit = (preparedPaths: unknown) =>
      editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
        const ledger = raw['worktrees'] as { caches: Record<string, object> };
        for (const cache of Object.values(ledger.caches)) Object.assign(cache, { preparedPaths });
      });
    for (const names of [[], ['.env', 'node_modules']]) {
      await edit(names);
      expect(await caches()).toMatchObject([{ preparedPaths: names }]);
    }
    for (const bad of ['.env', [1], ['']]) {
      await edit(bad);
      await expect(caches()).rejects.toThrow();
    }
  });
});

describe('records before the preparation of new checkouts (#773)', () => {
  const runId = 'checkout-without-hooks';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/checkout-without-hooks-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  /** The three places that revision 34 added to, as the newer record has them. */
  const added = {
    configuration: [
      { setting: 'worktrees.files', source: 'project', path: '/r', value: 'off', effective: false },
      { setting: 'worktrees.files', source: 'flag', value: ['cp', '.env', '.'], effective: true },
      {
        setting: 'hooks.worktree.created',
        source: 'workflow',
        value: null,
        effective: true,
        timeoutMs: 5,
        approvedAt: '2026-12-24T10:00:00.000Z',
      },
    ],
    policy: { files: 'cp .env .', hooks: { 'worktree.created': null } },
    cache: {
      created: { steps: ['files', 'hook'], paths: ['.env', 'node_modules'] },
      preparing: true,
      copied: { names: ['.env'], omitted: 3 },
    },
  };
  const write = (change: typeof added) =>
    editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
      raw['configuration'] = change.configuration;
      const { policy } = raw['launch'] as {
        policy: { worktrees: Record<string, unknown>; hooks?: unknown };
      };
      policy.worktrees['files'] = change.policy.files;
      policy.hooks = change.policy.hooks;
      const ledger = raw['worktrees'] as { caches: Record<string, object> };
      for (const cache of Object.values(ledger.caches)) Object.assign(cache, change.cache);
    });

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(31);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(checkoutWithoutHooksReadDigest);
  });

  it('keep what a newer record adds, and refuse other values', async () => {
    await install();
    await write(added);
    const record = await readRun({ stateDir, runId });
    expect(record.configuration).toEqual(added.configuration);
    expect(record.launch?.policy).toMatchObject({
      worktrees: { keep: 'all', files: added.policy.files },
      hooks: added.policy.hooks,
    });
    expect(Object.values(record.worktrees?.caches ?? {})).toMatchObject([added.cache]);
    for (const bad of [
      { configuration: [{ ...added.configuration[0], source: 'user' }] },
      { configuration: [{ ...added.configuration[0], value: 'npm ci' }] },
      { policy: { ...added.policy, files: '' } },
      { policy: { ...added.policy, hooks: { 'worktree.removed': 'x' } } },
      { cache: { ...added.cache, created: { steps: ['setup'], paths: [] } } },
      { cache: { ...added.cache, copied: { names: [''] } } },
      { cache: { ...added.cache, preparing: false } },
    ]) {
      await write({ ...added, ...bad } as typeof added);
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('records before --skip-config (#773)', () => {
  const runId = 'launch-without-skip';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/launch-without-skip-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const write = (skipConfig: unknown) =>
    editSnapshot(runId, (raw) => {
      raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
      (raw['launch'] as { policy: Record<string, unknown> }).policy['skipConfig'] = skipConfig;
    });

  it('read exactly as on the base', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(34);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(launchWithoutSkipReadDigest);
    expect(record.launch?.policy?.hooks).toEqual({ 'worktree.created': 'npm ci' });
  });

  it('keep the skipped layers of a newer record, and refuse other values', async () => {
    await install();
    await write(['project']);
    expect((await readRun({ stateDir, runId })).launch?.policy?.skipConfig).toEqual(['project']);
    for (const bad of [[], ['user'], 'project']) {
      await write(bad);
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('run generation (#371)', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

  it('gives a new run a random generation, distinct even with the same createdAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-02T03:04:05.678Z') });
    try {
      await runWorkflow(definition(false), { ...options, stateDir, runId: 'one', input: null });
      await runWorkflow(definition(false), { ...options, stateDir, runId: 'two', input: null });
    } finally {
      vi.useRealTimers();
    }
    const one = await readRun({ stateDir, runId: 'one' });
    const two = await readRun({ stateDir, runId: 'two' });
    expect(one.generation).toMatch(uuid);
    expect(two.generation).toMatch(uuid);
    expect(one.createdAt).toBe(two.createdAt);
    expect(one.generation).not.toBe(two.generation);
    expect(recordSchemaDrift(one)).toBeUndefined();
    expect((await rawSnapshot('one'))['generation']).toBe(one.generation);
  });

  it('keeps the generation through a resume and gives a fork its own', async () => {
    await failedRun('source');
    const source = await readRun({ stateDir, runId: 'source' });
    expect(source.generation).toMatch(uuid);
    await runWorkflow(definition(false), {
      ...options,
      stateDir,
      runId: 'source',
      input: null,
      resume: true,
    });
    expect((await readRun({ stateDir, runId: 'source' })).generation).toBe(source.generation);
    await runWorkflow(definition(false), {
      ...options,
      stateDir,
      runId: 'fork',
      input: null,
      forkFrom: { runId: 'source' },
    });
    const fork = await readRun({ stateDir, runId: 'fork' });
    expect(fork.generation).toMatch(uuid);
    expect(fork.generation).not.toBe(source.generation);
  });

  it('refuses a record whose generation is not a UUID', async () => {
    await runWorkflow(definition(false), { ...options, stateDir, runId: 'run', input: null });
    await editSnapshot('run', (raw) => {
      raw['generation'] = 'not-a-uuid';
    });
    await expect(readRun({ stateDir, runId: 'run' })).rejects.toThrow();
  });
});

describe('records before webSearch and unrecognizedTools (#781, #780)', () => {
  const runId = 'revision-twenty-three';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/codex-roles-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const searching = (webSearch?: 'disabled') =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      requireGrants: true,
      roster: defineRoster({
        Mechanic: {
          harness: 'codex',
          sandbox: 'workspace-write',
          networkAccess: true,
          ...(webSearch === undefined ? {} : { webSearch }),
        },
        Reader: { harness: 'codex' },
      }),
      async run(ctx) {
        await ctx.now('prepare');
        await ctx.roster.Mechanic.text('fix', { prompt: 'x' });
        await ctx.roster.Reader.text('read', { prompt: 'x' });
        await ctx.claude.text('look', { prompt: 'x', tools: ['Read', 'WebSerch'] });
        return null;
      },
    });
  const resume = (invoked: string[]) =>
    ({
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
      harness: {
        invoke: (request) => {
          invoked.push(request.stepId);
          return Promise.resolve({ text: 'ok', sessionId: null });
        },
      },
    }) satisfies Parameters<typeof runWorkflow>[1];

  it('read exactly as on main, without the new fields', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(23);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(codexRolesReadDigest);
    expect(JSON.stringify(record.capabilities)).not.toContain('webSearch');
    expect(record.recoveryCause).toEqual({
      kind: 'grant',
      profile: 'text',
      access: 'exec',
      classOnly: true,
    });
  });

  it('keep the named grant and the completed Codex steps, and save the current revision', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    const invoked: string[] = [];
    // The saved Mechanic grant still matches its pin, so only the raw call is refused.
    await expect(runWorkflow(searching(), resume(invoked))).rejects.toThrow(
      'Step look: Role text requires exec access',
    );
    expect(invoked).toEqual([]);
    const result = await runWorkflow(searching(), { ...resume(invoked), grants: ['exec'] });
    expect(result.status).toBe('completed');
    expect(invoked).toEqual(['look']);
    const saved = await readRun({ stateDir, runId });
    for (const id of ['fix', 'read']) expect(saved.steps[id]).toEqual(original.steps[id]);
    expect(recordSchemaDrift(saved)).toBeUndefined();
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('refuse a mode added to a completed role: it changes the grant pin and the step', async () => {
    await install();
    await expect(runWorkflow(searching('disabled'), resume([]))).rejects.toThrow(
      'Role Mechanic requires write+network access.',
    );
    await expect(
      runWorkflow(searching('disabled'), { ...resume([]), grants: ['Mechanic'] }),
    ).rejects.toThrow('Step fix: option.webSearch changed on a completed step');
  });
});

describe('records before the network classes (#779)', () => {
  const runId = 'revision-twenty-eight';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/network-roles-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // The definition that wrote the fixture, whose body then threw `fixture tail` at the end.
  const browsing = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    requireGrants: true,
    roster: defineRoster({
      Researcher: { harness: 'claude', tools: ['Read', 'WebSearch', 'WebFetch'] },
      Mechanic: { harness: 'codex', sandbox: 'workspace-write', networkAccess: true },
    }),
    async run(ctx) {
      await ctx.now('prepare');
      await ctx.roster.Researcher.text('look', { prompt: 'x' });
      await ctx.roster.Mechanic.text('fix', { prompt: 'x' });
      return null;
    },
  });
  const resume = (grants: string[]) =>
    runWorkflow(browsing, {
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
      grants,
      harness: { invoke: () => Promise.reject(new Error('every step is recorded')) },
    });
  const accesses = (record: RunRecord) =>
    Object.fromEntries(
      Object.entries(record.capabilities?.profiles ?? {}).map(([name, role]) => [
        name,
        role.access,
      ]),
    );

  it('read exactly as on main, with the old classes', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(28);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(networkRolesReadDigest);
    expect(accesses(record)).toEqual({ text: 'read', Researcher: 'read', Mechanic: 'exec' });
    expect(record.capabilities?.requiredGrants).toEqual(['Mechanic']);
  });

  it('need a network grant for WebFetch, keep the named Codex grant, and save the new classes', async () => {
    await install();
    const original = await readRun({ stateDir, runId });
    await expect(resume([])).rejects.toThrow(
      'Role Researcher requires read+network access. Retry with --grant Researcher, --grant network, or --grant all.',
    );
    const result = await resume(['network']);
    expect(result.status).toBe('completed');
    const saved = await readRun({ stateDir, runId });
    for (const id of ['look', 'fix']) expect(saved.steps[id]).toEqual(original.steps[id]);
    expect(accesses(saved)).toEqual({
      text: 'read',
      Researcher: 'read+network',
      Mechanic: 'write+network',
    });
    expect(saved.capabilities?.requiredGrants).toEqual(['Researcher', 'Mechanic']);
    expect(saved.grants).toEqual(['Mechanic', 'network']);
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });
});

describe('records of typed answers before reports (#24, #757)', () => {
  const runId = 'typed-answers';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/typed-answers-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  const Plan = z
    .object({ items: z.array(z.object({ id: z.string() })) })
    .superRefine((plan, context) => {
      plan.items.forEach((item, index) => {
        if (item.id !== `T${String(index + 1)}`)
          context.addIssue({
            code: 'custom',
            path: ['items', index, 'id'],
            message: `${item.id} should be numbered T${String(index + 1)}`,
          });
      });
    });
  // The definition that wrote the fixture, whose body then threw `fixture tail` at the end. Its calls
  // may say now how the answer comes back, because that is policy.
  const typedAnswers = (answerBy: 'report' | 'native', seen: (answers: unknown) => void) =>
    defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await ctx.now('prepare');
        const kept = await ctx.claude.object('kept', {
          prompt: 'x',
          schema: Plan,
          answerBy,
          retry: { maxAttempts: 2, delayMs: 0, on: ['schema'] },
        });
        const refused = await ctx.codex.value('refused', {
          prompt: 'x',
          schema: Plan,
          answerBy,
          onError: 'return',
        });
        seen({ kept: kept.output, refused });
        return null;
      },
    });

  it('read exactly as on main', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(31);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(typedAnswersReadDigest);
  });

  it.each(['native', 'report'] as const)(
    'replay every answer as saved with answerBy %s, the old text of a failure included',
    async (answerBy) => {
      await install();
      const original = await readRun({ stateDir, runId });
      const seen = vi.fn();
      await runWorkflow(typedAnswers(answerBy, seen), {
        ...options,
        stateDir,
        runId,
        resume: true,
        harness: { invoke: () => Promise.reject(new Error('every step is recorded')) },
      });
      expect(seen).toHaveBeenCalledExactlyOnceWith({
        kept: { items: [{ id: 'T1' }] },
        refused: { ok: false, error: original.steps['refused']?.settledError },
      });
      expect(original.steps['refused']?.settledError?.message).toMatch(/^\[\n/u);
      expect((await readRun({ stateDir, runId })).steps).toEqual(original.steps);
      expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
    },
  );

  it('validate the reports that a newer record adds, and keep them through a read', async () => {
    const edit = async (report: unknown, errorKind = 'schema') => {
      await editSnapshot(runId, (raw) => {
        const { steps } = raw as { steps: Record<string, { attemptHistory: object[] }> };
        Object.assign(steps['refused']?.attemptHistory[0] ?? {}, { report, errorKind });
      });
    };
    await install();
    const at = '2026-12-24T00:00:00.000Z';
    for (const report of [
      { rejected: 0 },
      { rejected: 2, accepted: { at, value: null } },
      { rejected: 1, declined: { at, reason: 'No input.' } },
    ]) {
      await edit(report, 'no-report');
      const record = await readRun({ stateDir, runId });
      expect(record.steps['refused']?.attemptHistory?.[0]).toMatchObject({
        report,
        errorKind: 'no-report',
      });
    }
    for (const report of [{}, { rejected: -1 }, { rejected: 0, declined: { at } }]) {
      await edit(report);
      await expect(readRun({ stateDir, runId })).rejects.toThrow();
    }
  });
});

describe('records of failed sessions before the limit per step (#23)', () => {
  const runId = 'failed-sessions';
  async function install(): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/failed-sessions-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(stateDir, runId));
    await writeFile(paths(runId).snapshot, fixture);
    await writeFile(paths(runId).journal, '');
  }
  // The generating run's definition: `plan` broke its schema, which cancelled `stopped`.
  const failedSessions = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.map(
        'work',
        ['plan', 'stopped'],
        { cancelSiblings: true, concurrency: 2 },
        (prompt) => ctx.claude.value(prompt, { prompt, schema: z.object({ id: z.literal('T1') }) }),
      );
      return null;
    },
  });
  const resume = async (more: { readonly maxStepAgentAttempts?: number | null } = {}) => {
    const invoked: string[] = [];
    const harness: Harness = {
      invoke: (request) => {
        invoked.push(request.options.prompt);
        return Promise.resolve({ text: '{"id":"T1"}', sessionId: null });
      },
    };
    const error = await runWorkflow(failedSessions, {
      ...options,
      stateDir,
      runId,
      input: null,
      resume: true,
      harness,
      ...more,
    }).then(
      () => null,
      (cause: unknown) => cause,
    );
    return { invoked, error };
  };

  it('read exactly as before, without a limit or a reason why a session ended', async () => {
    await install();
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(31);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(failedSessionsReadDigest);
    expect(record.runBudget).not.toHaveProperty('maxStepAgentAttempts');
  });

  it('refuse the step whose two sessions failed in the same way, before a session starts', async () => {
    await install();
    const { invoked, error } = await resume();
    expect(String(error)).toContain(
      'Step work/0/plan failed twice in the same way (id: Invalid input: expected "T#"). 2 sessions, $9.40.',
    );
    expect(invoked).toEqual([]);
    const saved = await readRun({ stateDir, runId });
    expect(saved.budgetStop).toMatchObject({
      metric: 'maxStepAgentAttempts',
      observed: 2,
      limit: 3,
    });
    expect(saved.runBudget?.maxStepAgentAttempts).toBe(3);
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('resume with a higher limit, and are saved with the current revision', async () => {
    await install();
    const { invoked, error } = await resume({ maxStepAgentAttempts: 4 });
    expect(error).toBeNull();
    expect(invoked).toEqual(['plan', 'stopped']);
    const saved = await readRun({ stateDir, runId });
    expect(saved).toMatchObject({ status: 'completed', runBudget: { maxStepAgentAttempts: 4 } });
    expect((await rawSnapshot(runId))['schemaRevision']).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  it('round-trip the new fields, and reject values this build does not know', async () => {
    await install();
    const edit = (endedBy: unknown, limit: unknown) =>
      editSnapshot(runId, (raw) => {
        raw['schemaRevision'] = SUPPORTED_SCHEMA_REVISION;
        Object.assign(raw['runBudget'] as object, { maxStepAgentAttempts: limit });
        raw['budgetStop'] = {
          stepId: 'work/0/plan',
          metric: 'maxRunCostUsd',
          limit: 5,
          observed: 5.5,
          at: '2026-12-24T00:00:00.000Z',
          assumedCostUsd: 0.5,
          nextLimit: 4,
          errorKind: 'schema',
        };
        const steps = raw['steps'] as Record<string, { attemptHistory: object[] }>;
        Object.assign(steps['work/1/stopped']?.attemptHistory[0] ?? {}, {
          endedBy,
          simulated: true,
        });
      });
    await edit('other-failure', null);
    const record = await readRun({ stateDir, runId });
    expect(record.steps['work/1/stopped']?.attemptHistory?.[0]).toMatchObject({
      endedBy: 'other-failure',
      simulated: true,
    });
    expect(record.runBudget?.maxStepAgentAttempts).toBeNull();
    expect(record.budgetStop).toMatchObject({
      assumedCostUsd: 0.5,
      nextLimit: 4,
      errorKind: 'schema',
    });
    await edit('somebody', null);
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
    await edit('interruption', 0);
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('records of an interrupted map item before launch items (#939)', () => {
  const runId = 'cancelled-item';
  async function install(directory: string): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/cancelled-item-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(directory, runId));
    await writeFile(join(directory, runId, 'run.json'), fixture);
    await writeFile(join(directory, runId, 'journal.jsonl'), '');
  }
  const child = defineWorkflow({
    name: 'child',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('leaf');
      return null;
    },
  });
  // The definition that wrote the fixture, whose item 0 waited there. Its item 1 did the recorded
  // work, and then the run was interrupted. The internal mapperVersion stands for the mapper source.
  const definition = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    children: [child],
    run: (ctx) =>
      ctx.map(
        'x',
        [0, 1],
        {
          concurrency: 1,
          onError: 'return',
          cancelSiblings: true,
          mapperVersion: '1',
        },
        () => Promise.reject(new Error('item failed')),
      ),
  });

  tracked('read exactly as on main', async ({ stateDir }) => {
    await install(stateDir);
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(32);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(cancelledItemReadDigest);
  });

  tracked('find the work of a cancelled item by its IDs and steps', async ({ stateDir, runs }) => {
    await install(stateDir);
    const frame = 'child:b881189e85f867e3f186ba6c66332e6441e785d491216ce0882af8094c4c807c';
    const run = await runs.run(definition, { ...options, stateDir, runId, resume: true });
    expect(run.status).toBe('completed');
    expect(run.maps?.['x']?.items[1]).toMatchObject({
      outcome: { ok: false, error: { kind: 'cancelled', attempts: 1 } },
      steps: [`${frame}/leaf`, 'x/1/first', 'x/1/inner/0/deep', 'x/1/kid/leaf'],
      maps: ['x/1/inner'],
      children: [frame, 'x/1/kid'],
    });
    expect(run.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  tracked('refuse launch items that are no item prefixes', async ({ stateDir }) => {
    for (const area of ['steps', 'maps', 'children'] as const)
      for (const launchItems of [['x/1'], [1], 'x/1/']) {
        await rm(join(stateDir, runId), { recursive: true, force: true });
        await install(stateDir);
        const path = join(stateDir, runId, 'run.json');
        const raw = JSON.parse(await readFile(path, 'utf8')) as Record<
          typeof area,
          Record<string, object>
        >;
        Object.assign(Object.values(raw[area])[0] ?? {}, { launchItems });
        await writeFile(path, JSON.stringify(raw));
        await expect(readRun({ stateDir, runId }), area).rejects.toThrow();
      }
  });
});

describe('records of saved reports before a resume used them (#23)', () => {
  const runId = 'saved-reports';
  async function install(directory: string): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/saved-reports-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(directory, runId));
    await writeFile(join(directory, runId, 'run.json'), fixture);
    await writeFile(join(directory, runId, 'journal.jsonl'), '');
  }
  // The definition that wrote the fixture, whose rule was a refinement: item 1 had to be `T1`. Its
  // process was killed right after the report of `accepted` was accepted.
  const definition = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      await ctx.now('prepare');
      const call = {
        prompt: 'x',
        schema: z.object({ items: z.array(z.object({ id: z.string() })) }),
        answerBy: 'report',
      } as const;
      expect(await ctx.claude.value('refused', call)).toEqual({ items: [{ id: 'T9' }] });
      expect(await ctx.codex.value('accepted', call)).toEqual({ items: [{ id: 'T1' }] });
      return null;
    },
  });

  tracked('read exactly as before', async ({ stateDir }) => {
    await install(stateDir);
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(35);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(savedReportsReadDigest);
  });

  tracked('finish both steps without a session', async ({ stateDir, runs }) => {
    await install(stateDir);
    const run = await runs.run(definition, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness: { invoke: () => Promise.reject(new Error('both reports are saved')) },
    });
    expect(run.status).toBe('completed');
    expect(run.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
  });

  tracked('refuse a tree of a checkout that is no object ID', async ({ stateDir }) => {
    await install(stateDir);
    const path = join(stateDir, runId, 'run.json');
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    const edit = (readTree: unknown) =>
      writeFile(
        path,
        JSON.stringify({
          ...raw,
          worktrees: {
            namespace: randomUUID(),
            repo: '/',
            root: '/worktrees',
            caches: {
              cache: {
                path: '/worktrees/x',
                stepId: 'accepted',
                attempt: 1,
                state: 'ready',
                outcome: 'running',
                readTree,
              },
            },
            handles: {},
            refs: {},
          },
        }),
      );
    await edit('a'.repeat(40));
    const { worktrees } = await readRun({ stateDir, runId });
    expect(worktrees?.caches['cache']?.readTree).toBe('a'.repeat(40));
    await edit('HEAD');
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('records of a lost connection before the kind network (#950)', () => {
  const runId = 'lost-network';
  async function install(directory: string): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/lost-network-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(directory, runId));
    await writeFile(join(directory, runId, 'run.json'), fixture);
    await writeFile(join(directory, runId, 'journal.jsonl'), '');
  }
  // The definition that wrote the fixture: every call lost its connection. The internal
  // mapperVersion stands for the mapper source.
  const definition = defineWorkflow({
    name: 'schema-revision',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    async run(ctx) {
      const saved = await ctx.claude.text('saved', { prompt: 'saved', onError: 'return' });
      const map = await ctx.map(
        'work',
        ['one'],
        { concurrency: 1, onError: 'return', mapperVersion: '1' },
        (prompt) => ctx.claude.text('call', { prompt }),
      );
      const { output } = await ctx.claude.text('open', { prompt: 'open' });
      return { saved, map, output };
    },
  });

  tracked('read exactly as on main, with kind unknown', async ({ stateDir }) => {
    await install(stateDir);
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(35);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(lostNetworkReadDigest);
    expect(record.rootCause).toMatchObject({ stepId: 'open', errorKind: 'unknown' });
  });

  tracked(
    'keep their saved failures, and save a new one as network',
    async ({ stateDir, runs }) => {
      await install(stateDir);
      const prompts: string[] = [];
      const harness: Harness = {
        invoke({ options: { prompt } }) {
          prompts.push(prompt);
          return prompts.length === 1
            ? Promise.reject(
                new HarnessError({
                  harness: 'claude',
                  kind: 'network',
                  exit: { code: 1, signal: null },
                  failure: null,
                  reason: 'API Error: Connection dropped (ECONNRESET)',
                  stderr: '',
                  stdout: '',
                }),
              )
            : Promise.resolve({ text: 'opened', sessionId: null });
        },
      };
      const resumed = { ...options, stateDir, runId, harness, resume: true } as const;
      await expect(runs.run(definition, resumed)).rejects.toThrow('ECONNRESET');
      const failed = await readRun({ stateDir, runId });
      expect(failed.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
      expect(failed.rootCause).toMatchObject({ stepId: 'open', errorKind: 'network' });
      expect(failed.steps['open']?.attemptHistory?.map(({ errorKind }) => errorKind)).toEqual([
        'unknown',
        'network',
      ]);
      const { output } = await runs.run(definition, resumed);
      const lost = { ok: false, error: { kind: 'unknown', attempts: 1 } };
      expect(output).toMatchObject({ saved: lost, map: [lost], output: 'opened' });
      expect(prompts).toEqual(['open', 'open']);
    },
  );

  tracked('refuse a kind that this build does not know', async ({ stateDir }) => {
    await install(stateDir);
    const path = join(stateDir, runId, 'run.json');
    const raw = await readFile(path, 'utf8');
    await writeFile(path, raw.replaceAll('"unknown"', '"network"'));
    expect((await readRun({ stateDir, runId })).steps['saved']?.settledError?.kind).toBe('network');
    await writeFile(path, raw.replaceAll('"unknown"', '"weather"'));
    await expect(readRun({ stateDir, runId })).rejects.toThrow();
  });
});

describe('records of sessions that nothing could continue (#23)', () => {
  const runId = 'fresh-sessions';
  async function install(directory: string): Promise<void> {
    const fixture = await readFile(
      new URL('./fixtures/schema-revision/fresh-sessions-checkpoint.json', import.meta.url),
      'utf8',
    );
    await mkdir(join(directory, runId));
    await writeFile(join(directory, runId, 'run.json'), fixture);
    await writeFile(join(directory, runId, 'journal.jsonl'), '');
  }

  tracked('read exactly as before', async ({ stateDir }) => {
    await install(stateDir);
    const record = await readRun({ stateDir, runId });
    expect(record.schemaRevision).toBe(37);
    expect(recordSchemaDrift(record)).toBeUndefined();
    expect(digest(record)).toBe(freshSessionsReadDigest);
  });

  tracked('start a new session, and say why', async ({ stateDir, runs }) => {
    await install(stateDir);
    const definition = defineWorkflow({
      name: 'schema-revision',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await ctx.now('prepare');
        await ctx.claude.text('plan', { prompt: 'x', retry: { maxAttempts: 2, delayMs: 0 } });
        return null;
      },
    });
    const told: unknown[] = [];
    const run = await runs.run(definition, {
      ...options,
      stateDir,
      runId,
      resume: true,
      harness: {
        sessionFiles: () => ({ directory: join(stateDir, 'home'), patterns: ['{session}.jsonl'] }),
        invoke: (_request, { continueFrom, keepSession }) => {
          told.push({ continueFrom, keepSession });
          return Promise.resolve({ text: 'Done.', sessionId: null });
        },
      },
    });
    expect(run.schemaRevision).toBe(SUPPORTED_SCHEMA_REVISION);
    expect(told).toEqual([{ continueFrom: undefined, keepSession: true }]);
    expect(run.steps['plan']?.attemptHistory?.[1]).toMatchObject({
      status: 'completed',
      newSession: 'attempt 1 left no conversation',
    });
  });
});
