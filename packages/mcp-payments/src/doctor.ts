/** @file JSON planning and local verification for the merchant onboarding CLI. */
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {detectEnvFile, loadEnv} from './cli-env.js';
import {scan} from './doctor-scan.js';

const patterns = ['fixed', 'metered', 'variable', 'hold', 'quote', 'credits', 'cart', 'subscription'];
const usage = 'Run doctor in the server directory. Before edits use doctor --paid report=fixed:500 --save .lane-plan.json. After edits use doctor --verify .lane-plan.json.';
/** Static observations in the current merchant project. */
type Project = ReturnType<typeof scan>;
/** One billing choice and optional expected price, in USD cents. */
type Selection = {pattern: string; cents?: number};
/** Registration fingerprint before integration, with any requested billing change. */
type Item = {name: string; file: string; fingerprint: string; pattern?: string; cents?: number};
/** The saved plan contains no source text or credential values. */
type Baseline = {version: number; envFile: string; plan: Item[]};

function failure(fix: string) {
  return {ok: false, checks: [{name: 'doctor', ok: false, fix}]};
}

function verify(project: Project, baseline: Baseline, file: string) {
  if (baseline.version !== 1 || !Array.isArray(baseline.plan) || !baseline.plan.some(item => item.pattern)) {
    return failure(usage);
  }
  const checks: {name: string; ok: boolean; fix?: string}[] = [];
  function check(name: string, ok: boolean, fix: string) {
    checks.push(ok ? {name, ok} : {name, ok, fix});
  }
  const env = existsSync(file) ? loadEnv(file) : process.env;
  check('LANE_CLIENT_ID', /^mcpc_[\w.-]+$/.test(env.LANE_CLIENT_ID ?? ''), 'Set LANE_CLIENT_ID to the mcpc_ client ID in the selected environment.');
  check('LANE_CLIENT_SECRET', /^mcps_(test|live)_[\w.-]+$/.test(env.LANE_CLIENT_SECRET ?? ''), 'Set LANE_CLIENT_SECRET to its matching mcps_test_ or mcps_live_ secret.');
  if (env.LANE_WEBHOOK_SECRET !== undefined) {
    check('LANE_WEBHOOK_SECRET', /^whsec_\S+$/.test(env.LANE_WEBHOOK_SECRET), 'Use the webhook endpoint secret beginning with whsec_.');
  }
  if (project.catalogValid !== undefined) check('lineItems.sync', project.catalogValid, 'Sync a non-empty array of line items with id and title using the default upsert mode. Preserve unrelated items.');
  for (const item of baseline.plan) {
    const matches = project.tools.filter(tool => tool.name === item.name && tool.file === item.file);
    const current = matches.length === 1 ? matches[0] : undefined;
    if (!item.pattern) {
      check(`${item.name}.unchanged`, current?.fingerprint === item.fingerprint && !!current,
        `Restore the original registration and handler for ${item.name} in ${item.file}.`);
      continue;
    }
    const direct = ['fixed', 'metered', 'variable', 'credits'].includes(item.pattern);
    const gate = direct ? 'paidTool' : 'checkout';
    check(`${item.name}.gate`, current?.gate === gate,
      direct ? `Register lane.paidTool with name "${item.name}" as the handler in ${item.file}. Move fulfillment inside it.`
        : `Register lane.tool with name "${item.name}". Await quote.freeze and quote.checkout on the same quote before fulfillment.`);
    if (project.framework?.startsWith('typescript-sdk') && current?.missingSchema && current.gate) {
      check(item.name + '.inputSchema', false,
        'Set inputSchema: {} on registerTool for a no-argument paid tool. Otherwise the SDK omits the second argument and loses checkout metadata.');
    }
    const line = current?.line;
    const expected = item.pattern === 'subscription' ? 'recurring' : item.pattern === 'credits' ? 'fixed' : item.pattern;
    const kindMatches = line && (line.kind === expected || (line.kind === 'dynamic' && expected === 'fixed') || ['hold', 'quote'].includes(expected));
    const validAmount = line?.cents !== undefined && Number.isSafeInteger(line.cents) && line.cents > 0;
    const amountMatches = item.cents !== undefined ? validAmount && line?.cents === item.cents : validAmount || line?.cents === undefined;
    const cartMatches = project.cartLines.some(({cents}) => item.cents === undefined ? cents === undefined || cents > 0 : cents === item.cents);
    check(`${item.name}.line`, item.pattern === 'cart' ? cartMatches : !!kindMatches && amountMatches,
      `Define the ${item.pattern} line for ${item.name} using ${item.cents === undefined ? 'the agreed positive integer cents' : item.cents + ' cents'}. See recipes/pattern/${item.pattern}.ts.`);
    if (project.guest && item.pattern !== 'fixed') {
      check(`${item.name}.caller`, false, 'Use a verified, stable caller for this pattern. Guest checkout supports fixed purchases only.');
    }
  }
  const warnings = project.dynamicCatalog ? [{
    name: 'lineItems.sync',
    message: 'Doctor cannot verify generated line items statically. At runtime in sandbox, confirm the list is nonempty, IDs are unique, titles are present and sync uses upsert.',
  }] : undefined;
  return {ok: checks.every(check => check.ok), checks, warnings};
}

function run(args: string[]) {
  const {values} = parseArgs({args, options: {
    paid: {type: 'string', multiple: true}, save: {type: 'string'}, verify: {type: 'string'}, 'env-file': {type: 'string'},
    help: {type: 'boolean'},
  }});
  if (values.help) return {ok: true, usage, patterns, options: ['--paid NAME=PATTERN[:CENTS] (repeatable)', '--save FILE', '--verify FILE', '--env-file FILE']};
  const project = scan(process.cwd());
  if (values.verify) {
    if (values.paid || values.save) return failure('Use --verify with the original saved plan, without --paid or --save.');
    const baseline: Baseline = JSON.parse(readFileSync(values.verify, 'utf8'));
    return verify(project, baseline, values['env-file'] ?? baseline.envFile);
  }
  if (!project.tools.length) return failure('Run doctor in the MCP server package and use literal tool names with server.tool or server.registerTool.');
  const selections = new Map<string, Selection>();
  for (const selection of values.paid ?? []) {
    const [, name, pattern, amount] = /^([a-zA-Z0-9_.-]+)=([a-z]+)(?::([1-9]\d*))?$/.exec(selection) ?? [];
    if (!name || !pattern || !patterns.includes(pattern) || selections.has(name) || (amount && !Number.isSafeInteger(Number(amount)))) {
      return failure(`Specify each --paid NAME=PATTERN[:CENTS] once. Choose from ${patterns.join(', ')} and use positive integer cents.`);
    }
    if (project.tools.filter(tool => tool.name === name).length !== 1) {
      return failure(`Register exactly one tool named ${name} with a literal name, or run doctor in its server directory.`);
    }
    selections.set(name, {pattern, ...(amount ? {cents: Number(amount)} : {})});
  }
  const envFile = values['env-file'] ?? detectEnvFile();
  const plan = project.tools.map(({name, file, fingerprint, gate, candidate}) => {
    const paid = selections.get(name);
    const action = paid ? 'gate' : selections.size || gate || !candidate ? 'preserve' : 'confirm';
    return {name, file, action, fingerprint, ...paid};
  });
  if (values.save) {
    if (!selections.size) return failure(usage);
    try {
      writeFileSync(values.save, JSON.stringify({version: 1, envFile, plan}, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return failure('Choose a new --save path to preserve your original baseline.');
      throw error;
    }
  }
  const paths = [
    ...(project.framework ? ['framework/' + project.framework] : []), 'auth/' + project.auth,
    ...(selections.size ? [] : ['pattern/fixed']),
    ...new Set([...selections.values()].map(({pattern}) => 'pattern/' + pattern)),
  ];
  const recipes = Object.fromEntries(paths.map(path => {
    const file = `recipes/${path}.ts`;
    return [file, readFileSync(new URL('../' + file, import.meta.url), 'utf8')];
  }));
  return {
    ok: true, framework: project.framework, auth: project.auth, envFile,
    tools: project.tools.map(({name, file, lineNumber, gate, line, candidate}) => ({name, file, lineNumber, gate, line, candidate})),
    plan, patterns, recipes, usage,
    guidance: 'Preserve existing auth and free tools. Use known prices. Ask the merchant only to choose among servers or supply missing prices. Static checks cannot prove runtime behavior. Exercise free and paid calls in sandbox.',
  };
}

/** Print one JSON report and set a failing exit code on any failed check. */
export function doctor(args: string[], write: (line: string) => void = line => process.stdout.write(line + "\n")): void {
  let result;
  try {
    result = run(args);
  } catch (error) {
    const detail = error instanceof SyntaxError ? 'Invalid project or plan JSON.' : 'Could not read the project or save the plan.';
    result = failure(`${detail} Check the flags and file permissions. ${usage}`);
  }
  write(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
