import path from 'node:path';
import { runTask } from './agent.ts';
import { loadConfig, loadDotEnv } from './config.ts';
import { BADGES } from './report.ts';
import { loadVars, VAR_NAME } from './vars.ts';

const USAGE = 'Usage: npm start -- <task.md> [--headless] [--var NAME=VALUE ...]';
const EXIT_CODES = { passed: 0, failed: 1, error: 2 } as const;

interface Args {
  files: string[];
  headless: boolean;
  help: boolean;
  vars: Record<string, string>;
}

/** --var NAME=VALUE (or --var=NAME=VALUE), repeatable, overrides qa-genie.config.json for this run only. */
function parseArgs(argv: string[]): Args {
  const args: Args = { files: [], headless: false, help: false, vars: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--headless') args.headless = true;
    else if (arg === '--help') args.help = true;
    else if (arg === '--var' || arg.startsWith('--var=')) {
      const pair = arg === '--var' ? argv[++i] : arg.slice('--var='.length);
      if (pair === undefined) throw new Error('--var needs NAME=VALUE');
      const eq = pair.indexOf('=');
      const name = eq === -1 ? pair : pair.slice(0, eq);
      if (eq === -1 || !VAR_NAME.test(name)) throw new Error(`--var ${pair} is invalid: use NAME=VALUE, NAME with letters, digits and _`);
      args.vars[name] = pair.slice(eq + 1);
    } else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n${USAGE}`);
    else args.files.push(arg);
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.files.length !== 1 || args.help) {
    console.error(USAGE);
    return 2;
  }
  loadDotEnv();
  const config = loadConfig({ headless: args.headless || undefined, vars: { ...loadVars(), ...args.vars } });

  const controller = new AbortController();
  process.on('SIGINT', () => {
    if (controller.signal.aborted) process.exit(130);
    console.log('\nStopping and saving evidence... (Ctrl+C again to force quit)');
    controller.abort(new Error('Interrupted by user'));
  });

  const result = await runTask(config, args.files[0], controller.signal);
  console.log(`\n${BADGES[result.status]}: ${result.summary}\nReport: ${path.join(result.runDir, 'report.md')}`);
  return EXIT_CODES[result.status];
}

main().then(
  (code) => (process.exitCode = code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  },
);
