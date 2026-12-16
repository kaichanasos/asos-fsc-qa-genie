/**
 * Offline end-to-end check: a fake OpenAI-compatible server plays the model with a fixed script,
 * so the browser, tools, evidence and secret handling can be verified without Azure.
 * Usage: npm run smoke [-- --headed]
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runTask } from '../src/agent.ts';
import { BrowserSession } from '../src/browser.ts';
import { loadConfig } from '../src/config.ts';
import { PauseControl } from '../src/pause.ts';
import { Secrets } from '../src/secrets.ts';
import { findTool } from '../src/tools.ts';

const USER = 'smoke-user';
const PASSWORD = 'smoke-pass-123';
const HAND_TYPED = 'typed-by-a-person-456'; // a password not from .env, so only the password-field hiding can keep it out
const HAND_EMAIL = 'someone.real@example.com'; // likewise an email, which the page also repeats as text

const APP_HTML = `<!doctype html><title>Smoke App</title>
<h1>Sign in</h1>
<form id="f">
  <label>Username <input name="u"></label>
  <label>Password <input name="p" type="password"></label>
  <button>Sign in</button>
</form>
<label>PIN <input name="pin" type="password"></label>
<label>Contact email <input name="email" type="email"></label>
<p>Signing in as SOMEONE.REAL@example.com</p>
<p id="msg"></p>
<script>
  document.querySelector('[name=pin]').value = "${HAND_TYPED}";
  document.querySelector('[name=email]').value = "${HAND_EMAIL}";
  f.onsubmit = (e) => {
    e.preventDefault();
    const ok = f.u.value === "${USER}" && f.p.value === "${PASSWORD}";
    msg.textContent = ok ? "Welcome, " + f.u.value + "!" : "Invalid credentials";
  };
</script>`;

const leaks: string[] = [];
let trimmedSnapshotsSeen = false;
let rememberedValueSeen = false;
let appUrl = ''; // a public {{vars.NAME}} value, so the model sees it as is
let varValueSeen = false;
let resumeSeen = false;

type InputItem = { type?: string; output?: string };

function call(name: string, args: Record<string, unknown>) {
  const id = Math.random().toString(36).slice(2);
  return { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name, arguments: JSON.stringify(args), status: 'completed' };
}

function refFor(snapshot: string, role: string, name: string): string {
  const match = snapshot.match(new RegExp(String.raw`${role} "${name}"[^\n]*?\[ref=(\w+)\]`));
  if (!match) throw new Error(`No ${role} "${name}" in the snapshot`);
  return match[1];
}

/** The scripted "model": picks the next action from how many tool results it has seen so far. */
function nextToolCalls(input: InputItem[]) {
  const results = input.filter((item) => item.type === 'function_call_output');
  const page = String(results.at(-1)?.output ?? '');
  switch (results.length) {
    case 0:
      return [call('navigate', { url: appUrl })];
    case 1:
      return [
        call('remember', { name: 'Page heading', value: 'Sign in' }),
        call('type', { ref: refFor(page, 'textbox', 'Username'), element: 'Username field', text: '{{env.SMOKE_USER}}' }),
      ];
    case 3:
      return [
        call('type', { ref: refFor(page, 'textbox', 'Password'), element: 'Password field', text: '{{env.SMOKE_PASSWORD}}' }),
        call('click', { ref: refFor(page, 'button', 'Sign in'), element: 'Sign in button' }),
      ];
    default: {
      const welcomed = page.includes('Welcome');
      const summary = welcomed ? 'Welcome message shown after login.' : 'No welcome message after login.';
      return [call('finish', { status: welcomed ? 'passed' : 'failed', summary })];
    }
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

/** upload_file on a plain file input and on a styled button that opens the picker, and refusing files outside the uploads folder. */
async function checkUploads(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-genie-uploads-'));
  writeFileSync(path.join(dir, 'note.txt'), 'hello');
  process.env.UPLOADS_DIR = dir;
  const browser = await BrowserSession.start(config);
  const context = { browser, secrets: new Secrets(''), memory: new Map<string, string>() };
  const upload = (ref: string, files: string[]) => findTool('upload_file')!.run({ ref, element: 'upload', files }, context);
  try {
    await browser.page.setContent(`<label>Attachment <input type=file id=a></label>
      <button id=pick onclick="h.click()">Add photo</button><input type=file id=h hidden>`);
    const page = await browser.snapshot();
    await upload(refFor(page, 'button', 'Attachment'), ['note.txt']);
    await upload(refFor(page, 'button', 'Add photo'), ['note.txt']);
    const chosen = await browser.page.evaluate(() => ['a', 'h'].map((id) => (document.getElementById(id) as HTMLInputElement).files?.[0]?.name));
    assert.deepEqual(chosen, ['note.txt', 'note.txt'], 'files reach both the file input and the picker behind a button');
    assert.deepEqual(browser.drainEvents(), [], 'an upload does not report a stray file picker');
    await findTool('click')!.run({ ref: refFor(page, 'button', 'Add photo'), element: 'Add photo' }, context);
    assert.match(browser.drainEvents().join('\n'), /use upload_file/, 'a file picker opened by a click is reported, not left open');
    await assert.rejects(upload(refFor(page, 'button', 'Attachment'), ['../smoke.ts']), /not in the uploads folder/);
    await assert.rejects(upload(refFor(page, 'button', 'Attachment'), ['missing.txt']), /Files there: note\.txt/);
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Buttons that share a name are told apart by their picture and id; a button with a unique name is left as it is. */
async function checkLookalikeButtons(): Promise<void> {
  const browser = await BrowserSession.start({ ...config, trace: false });
  try {
    await browser.page.setContent(`<input type=image alt=Submit src="/img/cancel.gif?v=2" id=btnCancel>
      <input type=image alt=Submit src="processreturn.gif" name=btnProcess><button>Save</button>`);
    const buttons = (await browser.snapshot()).split('\n').filter((line) => line.includes('- button'));
    assert.match(buttons[0], /\[image "cancel\.gif", id "btnCancel"\]/);
    assert.match(buttons[1], /\[image "processreturn\.gif", id "btnProcess"\]/);
    assert.doesNotMatch(buttons[2], /id "/, 'a button with a unique name gets no hint');
  } finally {
    await browser.close();
  }
}

/** A login saved by one run (cookie and localStorage) is there at the start of the next, and saved again when it closes. */
async function checkAuthState(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'qa-genie-auth-'));
  const authState = path.join(dir, 'nested', 'state.json');
  try {
    const first = await BrowserSession.start({ ...config, trace: false, authState });
    await first.page.goto(appUrl);
    await first.page.evaluate(() => {
      document.cookie = 'session=abc; max-age=3600';
      localStorage.setItem('token', 'xyz');
    });
    await first.close();
    assert.ok(existsSync(authState), 'the login is saved when a run closes');

    const second = await BrowserSession.start({ ...config, trace: false, authState });
    try {
      await second.page.goto(appUrl);
      const restored = await second.page.evaluate(() => [document.cookie, localStorage.getItem('token')]);
      assert.deepEqual(restored, ['session=abc', 'xyz'], 'the next run starts logged in');
    } finally {
      await second.close();
    }
    assert.deepEqual(readdirSync(path.dirname(authState)), ['state.json'], 'no temporary files are left behind');

    writeFileSync(authState, 'not json');
    await assert.rejects(BrowserSession.start({ ...config, trace: false, authState }), /Delete the file and log in again/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const server = createServer(async (req, res) => {
  if (req.url === '/app') {
    res.writeHead(200, { 'content-type': 'text/html' }).end(APP_HTML);
    return;
  }
  if (req.method !== 'POST' || req.url !== '/v1/responses') {
    res.writeHead(404).end();
    return;
  }
  const raw = await readBody(req);
  for (const secret of [USER, PASSWORD, HAND_TYPED, HAND_EMAIL]) if (raw.toLowerCase().includes(secret.toLowerCase())) leaks.push(`model request contained "${secret}"`);
  if (raw.includes('[older page snapshot removed]')) trimmedSnapshotsSeen = true;
  if (raw.includes(`Go to ${appUrl}`)) varValueSeen = true;
  if (raw.includes('The test was edited while it was paused') && raw.includes(`Go to ${appUrl}?edited`)) resumeSeen = true;
  // The request body is JSON, so the newline arrives escaped.
  if (raw.includes(JSON.stringify('Remembered values:\n- Page heading: Sign in').slice(1, -1))) rememberedValueSeen = true;
  try {
    const output = nextToolCalls(JSON.parse(raw).input);
    const usage = { input_tokens: Math.ceil(raw.length / 4), output_tokens: 20, total_tokens: 0 };
    const body = { id: 'resp_smoke', object: 'response', created_at: 0, status: 'completed', model: 'smoke', output, usage };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  } catch (err) {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: String(err) } }));
  }
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
appUrl = `${base}/app`;
Object.assign(process.env, {
  FOUNDRY_ENDPOINT: `${base}/v1/`,
  FOUNDRY_MODEL: 'smoke',
  FOUNDRY_API_KEY: 'smoke',
  SMOKE_USER: USER,
  SMOKE_PASSWORD: PASSWORD,
});
const config = loadConfig({ headless: !process.argv.includes('--headed'), trace: true, runsDir: path.join('runs', 'smoke'), logRequests: true, vars: { SMOKE_APP_URL: appUrl } });

try {
  const result = await runTask(config, 'test/smoke-login.md', new AbortController().signal);
  assert.equal(result.status, 'passed', result.summary);
  assert.equal(result.steps.length, 6);
  assert.equal(readdirSync(path.join(result.runDir, 'screenshots')).length, result.steps.length, 'one screenshot per step');
  for (const file of ['report.md', 'result.json', 'transcript.jsonl']) {
    assert.ok(existsSync(path.join(result.runDir, file)), `${file} is written`);
  }
  assert.ok(!existsSync(path.join(result.runDir, 'trace.zip')), 'the trace of a passing run is discarded');
  const llmFiles = readdirSync(path.join(result.runDir, 'llm')).map((file) => path.join('llm', file));
  assert.ok(llmFiles.includes(path.join('llm', 'turn-001.request.json')), 'model requests are logged');
  assert.equal(llmFiles.length % 2, 0, 'every logged request has its response');
  for (const file of ['report.md', 'result.json', 'transcript.jsonl', ...llmFiles]) {
    const text = readFileSync(path.join(result.runDir, file), 'utf8');
    for (const secret of [USER, PASSWORD, HAND_TYPED, HAND_EMAIL]) if (text.toLowerCase().includes(secret.toLowerCase())) leaks.push(`${file} contained "${secret}"`);
  }
  assert.deepEqual(leaks, [], 'secrets never leave the tool layer');
  assert.match(readFileSync(path.join(result.runDir, 'transcript.jsonl'), 'utf8'), /textbox \\"PIN\\" \[ref=\w+\]: <hidden>/, 'password fields show as hidden');
  assert.ok(trimmedSnapshotsSeen, 'older snapshots are trimmed from the conversation');
  assert.ok(rememberedValueSeen, 'remembered values are shown with later snapshots');
  assert.ok(varValueSeen, 'public vars reach the model as their real values');
  assert.deepEqual(result.remembered, { 'Page heading': 'Sign in' });
  assert.match(readFileSync(path.join(result.runDir, 'report.md'), 'utf8'), /\| Page heading \| Sign in \|/, 'remembered values are in the report');
  assert.match(result.steps.find((s) => s.tool === 'click')?.locator ?? '', /getByRole/, 'durable locator recorded');

  // Paused after the first step, then resumed with a variable changed: the run goes on with the edited task.
  const pause = new PauseControl();
  const paused = await runTask(
    config,
    'test/smoke-login.md',
    new AbortController().signal,
    (event) => {
      if (event.type === 'step' && event.step.step === 1) pause.request();
      if (event.type === 'paused') setTimeout(() => pause.resume({ vars: { SMOKE_APP_URL: `${appUrl}?edited` } }), 50);
    },
    pause,
  );
  assert.equal(paused.status, 'passed', paused.summary);
  assert.deepEqual(paused.pauses?.map(({ afterStep, taskChanged }) => ({ afterStep, taskChanged })), [{ afterStep: 1, taskChanged: true }]);
  assert.ok(resumeSeen, 'the model gets the edited task on resume');
  assert.match(readFileSync(path.join(paused.runDir, 'report.md'), 'utf8'), /\| Paused \| 1 time, .*task edited after step 1 \|/);
  assert.deepEqual(leaks, [], 'secrets never leave the tool layer');
  await checkUploads();
  await checkAuthState();
  await checkLookalikeButtons();
  console.log(`\nSmoke test passed. Evidence: ${result.runDir} and ${paused.runDir}`);
} finally {
  server.closeAllConnections();
  server.close();
}
