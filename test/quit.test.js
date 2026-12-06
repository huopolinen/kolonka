'use strict';
// Quit waits for the shells to close before the process exits (src/main/quit.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { quitGate } = require('../src/main/quit');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function make({ whenClosed } = {}) {
  const calls = [];
  let release;
  const closing = new Promise((r) => { release = r; });
  const gate = quitGate({
    shutdown: () => calls.push('shutdown'),
    whenClosed: whenClosed || ((ms) => { calls.push('wait ' + ms); return closing; }),
    quit: () => calls.push('quit'),
    hide: () => calls.push('hide'),
    log: (level, msg) => calls.push(`${level}: ${msg}`),
    limitMs: 1234,
  });
  const quitEvent = () => { const e = { prevented: false, preventDefault() { e.prevented = true; } }; gate(e); return e; };
  return { calls, release, quitEvent };
}

test('the first quit kills the shells, holds the exit until they have closed, then quits again', async () => {
  const { calls, release, quitEvent } = make();
  const first = quitEvent();
  assert.equal(first.prevented, true, 'the process must not exit while the shells are closing');
  await tick();
  assert.deepEqual(calls, ['shutdown', 'hide', 'wait 1234']);
  release(true);
  await tick();
  assert.deepEqual(calls.slice(3), ['quit']);
  const second = quitEvent();
  assert.equal(second.prevented, false, 'the quit after the shells have closed goes through');
});

test('a quit that arrives while the shells are closing waits for the same close', async () => {
  const { calls, release, quitEvent } = make();
  quitEvent();
  assert.equal(quitEvent().prevented, true);
  await tick();
  assert.equal(calls.filter((c) => c.startsWith('wait')).length, 1);
  release(true);
  await tick();
  assert.equal(calls.filter((c) => c === 'quit').length, 1);
});

test('shells that do not close in time do not keep Kolonka from quitting, and the log says so', async () => {
  const { calls, release, quitEvent } = make();
  quitEvent();
  release(false);
  await tick();
  assert.ok(calls.includes('warn: quit: some shells had not closed after 1234 ms'), calls.join('\n'));
  assert.equal(calls.at(-1), 'quit');
});

test('an error while waiting is logged and the quit still happens', async () => {
  const { calls, quitEvent } = make({ whenClosed: () => { throw new Error('boom'); } });
  quitEvent();
  await tick();
  assert.ok(calls.includes('error: quit: waiting for the shells: boom'), calls.join('\n'));
  assert.equal(calls.at(-1), 'quit');
});
