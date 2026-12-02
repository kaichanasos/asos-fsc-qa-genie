import path from 'node:path';

export type RunStatus = 'passed' | 'failed' | 'error';

export interface StepRecord {
  step: number;
  tool: string;
  args: unknown;
  message: string;
  error?: string;
  locator?: string;
  screenshot?: string;
}

/** A pause during the run, resumed after `pausedMs`. */
export interface PauseRecord {
  afterStep: number;
  pausedMs: number;
  /** The task or its variables were edited while paused, and the model was given the new version. */
  taskChanged: boolean;
}

export interface RunResult {
  status: RunStatus;
  summary: string;
  task: string;
  model: string;
  startedAt: string;
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number };
  runDir: string;
  trace?: string;
  /** Values saved with the remember tool, e.g. IDs created during the run. */
  remembered: Record<string, string>;
  /** Pauses that were resumed. Duration includes the time paused. */
  pauses?: PauseRecord[];
  steps: StepRecord[];
}

export const BADGES: Record<RunStatus, string> = { passed: '✅ PASSED', failed: '❌ FAILED', error: '⚠️ ERROR' };

export function renderReport(result: RunResult): string {
  const lines = [
    `# ${BADGES[result.status]}: ${path.basename(result.task)}`,
    '',
    result.summary,
    '',
    '| | |',
    '|---|---|',
    `| Task | \`${result.task}\` |`,
    `| Model | ${result.model} |`,
    `| Started | ${result.startedAt} |`,
    `| Duration | ${(result.durationMs / 1000).toFixed(1)}s |`,
    `| Steps | ${result.steps.length} |`,
    `| Tokens | ${result.usage.inputTokens} in / ${result.usage.outputTokens} out |`,
  ];
  if (result.trace) lines.push(`| Trace | \`npx playwright show-trace ${result.trace}\` |`);
  const pauses = result.pauses ?? [];
  if (pauses.length) {
    const edited = pauses.filter((p) => p.taskChanged).map((p) => p.afterStep);
    const total = pauses.reduce((sum, p) => sum + p.pausedMs, 0);
    const note = edited.length ? `, task edited after step ${edited.join(', ')}` : '';
    lines.push(`| Paused | ${pauses.length} time${pauses.length === 1 ? '' : 's'}, ${(total / 1000).toFixed(1)}s in all${note} |`);
  }
  const remembered = Object.entries(result.remembered ?? {});
  if (remembered.length) {
    lines.push('', '## Remembered values', '', '| Name | Value |', '|---|---|');
    for (const [name, value] of remembered) lines.push(`| ${cell(name)} | ${cell(value)} |`);
  }
  lines.push('', '## Steps', '');

  for (const step of result.steps) {
    for (const p of pauses.filter((p) => p.afterStep === step.step - 1)) lines.push(`> ⏸ ${pauseText(p)}`, '');
    lines.push(`### ${step.step}. ${step.error ? '❌ ' : ''}${step.message}`, '');
    if (step.locator) lines.push(`Locator: \`${step.locator}\``, '');
    if (step.error) lines.push('```', step.error, '```', '');
    if (step.screenshot) lines.push(`![Step ${step.step}](${step.screenshot})`, '');
  }
  return lines.join('\n');
}

function pauseText({ pausedMs, taskChanged }: PauseRecord): string {
  return `Paused for ${(pausedMs / 1000).toFixed(1)}s, then resumed${taskChanged ? ' with the edited task' : ''}.`;
}

function cell(text: string): string {
  return text.replaceAll('|', '\|').replace(/\s*\n\s*/g, ' ');
}
