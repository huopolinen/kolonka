'use strict';
// When input reaches the shell. Git Bash under ConPTY lost the first character of a command (or all of it) typed
// into the first tab of a first start: the input came while the shell was still starting, and the tab, started
// at a guessed size before the window existed, got its first resize at the same time. Now the pty of such a tab
// starts at the window's size, input waits for the shell's first prompt, and input and resizes keep apart.
// The real Session (headless xterm) over a fake node-pty; needs the npm dependencies, CI always runs it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

let Session = null;
try { Session = require('../src/main/session').Session; } catch (e) {
  if (process.env.CI) throw e;
}
const skip = Session ? false : 'needs npm install (runs in CI)';
const { Model } = require('../src/main/model');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAST = { sizeWaitMs: 300, readyWaitMs: 400, promptQuietMs: 20, promptMaxMs: 200, settleMs: 60 };
const BASH = { file: 'bash.exe', args: [], env: {}, reportsPrompt: true };
const PROMPT = '\x1b]7;file://host/c/Users/x\x07$ ';

// A fake node-pty that records the order of what the session does with it.
function fakePty() {
  const p = {
    log: [], spawned: null, onData: [], onExit: [],
    spawn(file, args, opts) {
      p.spawned = { file, args, opts };
      p.log.push(`spawn ${opts.cols}x${opts.rows}`);
      return {
        pid: 4242,
        onData: (fn) => p.onData.push(fn),
        onExit: (fn) => p.onExit.push(fn),
        write: (d) => p.log.push('write ' + JSON.stringify(d)),
        resize: (c, r) => p.log.push(`resize ${c}x${r}`),
        kill() {},
      };
    },
    data(d) { for (const fn of p.onData) fn(d); },
    exit(code) { for (const fn of p.onExit) fn({ exitCode: code }); },
    writes() { return p.log.filter((l) => l.startsWith('write ')); },
  };
  return p;
}

function make(t, opts = {}) {
  const pty = fakePty();
  const s = new Session(Object.assign({
    id: 's1', name: 'one', workspaceId: 'w1', cwd: os.tmpdir(), shellKey: 'bash',
    shell: BASH, cols: 120, rows: 32, pty, timing: FAST,
  }, opts));
  t.after(() => s.kill());
  return { s, pty };
}

// the prompt has been parsed by the headless terminal and the output has paused
async function prompt(s, pty) {
  pty.data(PROMPT);
  await s.flush();
  await sleep(FAST.promptQuietMs + 30);
}

test('a tab that waits for the window starts its pty at the window size, with no resize', { skip }, (t) => {
  const { s, pty } = make(t, { waitForSize: true });
  s.start();
  assert.equal(pty.spawned, null, 'not started before the window gives its size');
  assert.equal(s.waitingForSize, true);
  s.resize(122, 41);
  assert.deepEqual(pty.log, ['spawn 122x41']);
  assert.equal(s.waitingForSize, false);
  assert.deepEqual([s.cols, s.rows, s.term.cols, s.term.rows], [122, 41, 122, 41]);
});

test('a tab that waits for the window starts anyway after sizeWaitMs', { skip }, async (t) => {
  const { s, pty } = make(t, { waitForSize: true });
  s.start();
  await sleep(FAST.sizeWaitMs + 50);
  assert.deepEqual(pty.log, ['spawn 120x32']);
});

test('input typed while Git Bash starts waits for its first prompt, then goes in order', { skip }, async (t) => {
  const { s, pty } = make(t);
  s.start();
  pty.data('\x1b[?25l\x1b[2J'); // ConPTY's first paint, before bash has read its profile
  const first = s.send('echo first-$((1+1))\r');
  s.write('x');
  await s.flush();
  await sleep(30);
  assert.deepEqual(pty.writes(), [], 'nothing reaches the shell before its prompt');
  await prompt(s, pty);
  assert.deepEqual(pty.writes(), ['write "echo first-$((1+1))\\rx"']);
  assert.equal(await first, 2, 'seq: the output before the input reached the shell, prompt included');
  s.write('y');
  assert.deepEqual(pty.writes().slice(-1), ['write "y"'], 'after the prompt input goes straight through');
});

test('a shell without a prompt mark gets the input after readyWaitMs', { skip }, async (t) => {
  const { s, pty } = make(t);
  s.start();
  s.write('dir\r');
  pty.data('no mark here\r\n');
  await sleep(FAST.readyWaitMs - 100);
  assert.deepEqual(pty.writes(), []);
  await sleep(200);
  assert.deepEqual(pty.writes(), ['write "dir\\r"']);
});

test('a program that does not report its prompt gets input right away, as before', { skip }, (t) => {
  const { s, pty } = make(t, { shell: { file: 'cmd.exe', env: {} } });
  s.start();
  s.write('dir\r');
  assert.deepEqual(pty.writes(), ['write "dir\\r"']);
});

test('the tab command goes before input typed while the shell started', { skip }, async (t) => {
  const { s, pty } = make(t, { command: 'npm run dev' });
  s.start();
  s.write('later\r');
  await prompt(s, pty);
  assert.deepEqual(pty.writes(), ['write "npm run dev\\rlater\\r"']);
});

test('input right after a resize waits for it to settle, a resize right after input waits too', { skip }, async (t) => {
  const { s, pty } = make(t);
  s.start();
  await prompt(s, pty);
  s.resize(100, 30);
  s.write('a');
  assert.deepEqual(pty.log.slice(-1), ['resize 100x30'], 'the input is held');
  await sleep(FAST.settleMs + 30);
  assert.deepEqual(pty.log.slice(-1), ['write "a"']);
  s.write('b');
  s.resize(90, 25);
  assert.deepEqual(pty.log.slice(-1), ['write "b"'], 'the resize is held');
  assert.equal(s.cols, 100);
  await sleep(FAST.settleMs + 30);
  assert.deepEqual(pty.log.slice(-1), ['resize 90x25']);
  assert.deepEqual([s.cols, s.rows, s.term.cols, s.term.rows], [90, 25, 90, 25]);
});

test('input still waiting when the shell exits or the tab closes is dropped, not sent later', { skip }, async (t) => {
  const a = make(t);
  a.s.start();
  const lost = a.s.send('x');
  a.pty.exit(1);
  assert.equal(await lost, null);
  const b = make(t, { id: 's2' });
  b.s.start();
  const gone = b.s.send('y');
  b.s.kill();
  assert.equal(await gone, null);
  await sleep(FAST.readyWaitMs + 50);
  assert.deepEqual([...a.pty.writes(), ...b.pty.writes()], []);
});

// ---------- the model: the first start ----------

function makeModel(t, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kolonka-input-'));
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  const pty = fakePty();
  class TestSession extends Session { constructor(o) { super(Object.assign({ pty, timing: FAST }, o)); } }
  const model = new Model({ dataDir: dir, settings: {}, shells: { bash: BASH }, Session: TestSession });
  t.after(() => {
    clearTimeout(model._saveTimer); clearTimeout(model._changeTimer);
    for (const s of model.sessions.values()) s.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { model, pty, dir };
}

test('first start: the first tab gets the window size before any input, and run gets the whole command', { skip }, async (t) => {
  const { model, pty } = makeModel(t);
  model.load();
  assert.equal(model.sessions.size, 1);
  // a script types right after the start, before the window has sized the tab
  const sent = model.send('s1', 'echo first-$((1+1))\r');
  assert.deepEqual(pty.log, [], 'the shell is not started at a guessed size');
  model.windowSize(122, 41); // the window's first fit (pty:resize)
  pty.data('\x1b[?25l');
  await sleep(30);
  assert.deepEqual(pty.log, ['spawn 122x41'], 'started at the window size; the input still waits');
  await prompt(model.sessions.get('s1'), pty);
  assert.deepEqual(pty.log, ['spawn 122x41', 'write "echo first-$((1+1))\\r"'], 'no resize, then the whole command');
  const { session, seq } = await sent;
  assert.equal(session.id, 's1');
  assert.equal(seq, session.seq, 'seq is right before the echo');
  assert.deepEqual(model.lastSize, { cols: 122, rows: 41 });
  // a tab opened later starts at once at the known size
  model.createSession({});
  assert.equal(pty.log.slice(-1)[0], 'spawn 122x41');
});

test('restored tabs start at once at the saved size', { skip }, (t) => {
  const { model, pty, dir } = makeModel(t, {
    workspaces: [{ id: 'w1', name: 'main', sessions: [{ id: 's1', name: 'a', cwd: os.tmpdir(), shell: 'bash' }] }],
    counters: { w: 1, s: 1 }, lastSize: { cols: 150, rows: 40 },
  });
  assert.ok(dir);
  model.load();
  assert.deepEqual(pty.log, ['spawn 150x40']);
});

test('send into a tab that exits before its prompt is 409', { skip }, async (t) => {
  const { model, pty } = makeModel(t);
  model.load();
  model.windowSize(100, 30);
  const sent = model.send('s1', 'x');
  pty.exit(127);
  await assert.rejects(sent, (e) => e.code === 409);
});
