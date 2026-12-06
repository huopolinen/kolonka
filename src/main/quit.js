'use strict';
// Quitting waits for the shells to close. node-pty closes a killed ConPTY shell in the background: a native
// thread waits for the process to end, a worker thread drains its output, and both finish about a second
// after kill. An Electron process that exits in the middle of that can die with a C++ exception
// (exit code 0xE06D7363) instead of quitting cleanly.
//
// The first before-quit saves the tabs and kills the shells (shutdown), cancels this quit, hides the
// windows and quits again once the shells have closed or limitMs has passed. That second quit goes through.

function quitGate({ shutdown, whenClosed, quit, hide, log, limitMs = 4000 }) {
  let state = 'running'; // running | closing | ready
  return function onBeforeQuit(event) {
    shutdown(); // runs once; "Restart to update" may have run it already
    if (state === 'ready') return;
    event.preventDefault();
    if (state === 'closing') return; // a second quit while waiting: the first one finishes the job
    state = 'closing';
    try { hide(); } catch (e) { log('warn', 'quit: hiding the window: ' + (e && e.message || e)); }
    Promise.resolve()
      .then(() => whenClosed(limitMs))
      .then((all) => { if (!all) log('warn', `quit: some shells had not closed after ${limitMs} ms`); },
        (e) => log('error', 'quit: waiting for the shells: ' + (e && e.message || e)))
      .then(() => { state = 'ready'; quit(); });
  };
}

module.exports = { quitGate };
