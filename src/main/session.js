'use strict';
// One session = one pty + a headless xterm mirror the API reads the screen text from.
const { EventEmitter } = require('events');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const { Unicode11Addon } = require('@xterm/addon-unicode11');
const { parseOsc7 } = require('./shells');
const { isSafeLocalPath } = require('./paths');
const { stripAnsi } = require('./ansi');
const { OutputLog } = require('./outlog');
const { parseRemoteOsc, notifyFromOsc9, notifyFromOsc777, newToken } = require('./remote');

const VERSION = require('../../package.json').version;

// When input may reach the shell (see send). Git Bash under ConPTY loses typed characters (the first one, or
// the whole line) that arrive while it is still starting, or at the same moment as a resize of the console.
const TIMING = {
  sizeWaitMs: 4000,     // a tab created before the window has sized any tab starts at the latest after this
  readyWaitMs: 8000,    // a shell that reports its prompt takes input at the latest after this, prompt or not
  promptQuietMs: 50,    // after the first prompt mark: ready once the output pauses this long (the prompt is drawn)
  promptMaxMs: 500,     // … or this long after the mark, whatever the output does
  settleMs: 100,        // input and a console resize are never closer to each other than this
};

class Session extends EventEmitter {
  constructor(opts) {
    super();
    this.id = opts.id;
    this.name = opts.name;
    this.workspaceId = opts.workspaceId;
    this.cwd = opts.cwd;
    this.shellKey = opts.shellKey;
    this.command = opts.command || null; // initial command, if any; kept for restarts
    this.ssh = opts.ssh || null;         // { destination, options, cmd } for a tab opened over ssh (shell = ssh.exe)
    this.rerun = !!opts.rerun;           // run the command again when Kolonka starts
    this.fromRemote = !!opts.fromRemote; // opened by a server (OSC 7711 open)
    this.remoteRoot = opts.remoteRoot || null; // the tab whose request opened it (limits are counted there)
    this.nameFromServer = !!opts.nameFromServer;
    this.voice = opts.voice !== false;    // hold-to-talk voice input in this tab (the window checks it)
    this._deferred = !!opts.deferred;    // not started yet: shown as "not connected", Enter starts it
    this.deferred = false;
    // A secret of this run of the tab, in its environment as KOLONKA_TOKEN (not LC_*: servers forward
    // LC_* further by default, SendEnv LANG LC_*). A remote control request
    // carrying it comes from a process of this tab's session, not from text it merely displays.
    // Never shown in info(), never saved, never logged.
    this.token = newToken();
    this._runCommand = opts.runCommand !== false; // false when restoring a saved layout
    this.status = 'idle';     // idle | active | blocked | done
    this.unread = false;
    this.title = '';
    this.exited = false;
    this.exitCode = null;
    this.createdAt = Date.now();
    this.seq = 0;
    this.lastOutputAt = 0;
    this.lastResizeAt = 0;
    this.cols = opts.cols || 120;
    this.rows = opts.rows || 32;
    this._shell = opts.shell;
    this._env = opts.env || {};
    this._pathPrepend = opts.pathPrepend || null;
    this._scrollback = opts.scrollback || 10000;
    this._pty = opts.pty || null; // tests pass a fake node-pty
    this._killed = false;
    this._closed = null; // settles when the pty has closed for good; null while no process was started
    this.output = new OutputLog();
    this._timing = Object.assign({}, TIMING, opts.timing); // tests pass shorter times
    this._waitForSize = !!opts.waitForSize; // start the pty only once the window gives its size (see model.windowSize)
    this._ready = false;        // the shell has drawn its first prompt: input goes straight to it
    this._promptAt = 0;
    this._inbox = [];           // [data, resolve]: input waiting for the shell, in order
    this._lastInputAt = 0;
    this._wantSize = null;      // a resize waiting for input that has just been written to settle
    this._timers = {};
  }

  start() {
    // the same width tables and scrollback as the window, so the API sees what the user sees
    this.term = new Terminal({ cols: this.cols, rows: this.rows, scrollback: this._scrollback, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';
    this.term.parser.registerOscHandler(7, (data) => { this._promptMark(); this._setCwd(parseOsc7(data)); return true; });
    this.term.parser.registerOscHandler(9, (data) => {
      if (data.startsWith('9;')) { this._promptMark(); this._setCwd(data.slice(2).replace(/^"|"$/g, '')); return true; }
      const n = notifyFromOsc9(data);
      if (n) { this.emit('remote', n); return true; }
      return false;
    });
    // remote control (src/main/remote.js); the model decides what is allowed
    this.term.parser.registerOscHandler(7711, (data) => { this.emit('remote', parseRemoteOsc(data)); return true; });
    this.term.parser.registerOscHandler(777, (data) => {
      const n = notifyFromOsc777(data);
      if (n) { this.emit('remote', n); return true; }
      return false;
    });
    this.term.onTitleChange((t) => { this.title = t; this.emit('meta', 'title'); });
    this.term.onBell(() => this.emit('bell'));
    this.startedAt = Date.now();
    if (this._deferred) {
      this.deferred = true;
      this.exited = true;
      return;
    }
    // The first tab of a first start is created before the window exists. Started at a guessed size, its shell
    // would get a resize while it is still starting: it waits for the window's size instead (or sizeWaitMs).
    if (this._waitForSize) {
      this._timer('size', this._timing.sizeWaitMs, () => this._startLater());
      return;
    }
    this._spawn();
  }

  get waitingForSize() { return !!this._timers.size && !this.proc && !this._killed; }

  _timer(name, ms, fn) {
    clearTimeout(this._timers[name]);
    this._timers[name] = setTimeout(() => { this._timers[name] = null; fn(); }, ms);
  }

  _clearTimer(name) { clearTimeout(this._timers[name]); this._timers[name] = null; }

  // A start that comes from a timer or a resize: a failure is shown in the tab like a failed start (see model._spawn).
  _startLater() {
    this._clearTimer('size');
    if (this.proc || this._killed || this.exited) return;
    try { this._spawn(); } catch (e) {
      this.exited = true;
      this.exitCode = -1;
      try { this.term.write(`\r\n\x1b[31mFailed to start ${this._shell.file}: ${e.message}\x1b[0m\r\n`); } catch { /* disposed */ }
      this._dropInput();
      this.emit('exit', -1);
    }
  }

  _spawn() {
    const sh = this._shell;
    const env = Object.assign({}, process.env, sh.env || {}, this._env, {
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'kolonka',
      KOLONKA_SESSION: this.id,
      // what programs on a server see (with SendEnv / AcceptEnv): kolonka-remote checks it
      LC_TERMINAL: 'Kolonka',
      LC_TERMINAL_VERSION: VERSION,
      KOLONKA_TOKEN: this.token,
    });
    if (this._pathPrepend) {
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
      env[key] = this._pathPrepend + ';' + (env[key] || '');
    }
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    for (const name of sh.unsetEnv || []) {
      for (const k of Object.keys(env)) if (k.toUpperCase() === name.toUpperCase()) delete env[k];
    }

    const pty = this._pty || require('node-pty');
    // a shell may bring a ready command line (ssh: quoted by Kolonka for that ssh.exe), which node-pty
    // passes to Windows as it is
    const args = process.platform === 'win32' && typeof sh.commandLine === 'string' ? sh.commandLine : (sh.args || []).slice();
    this.proc = pty.spawn(sh.file, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      env,
      useConpty: true,
    });
    this.pid = this.proc.pid;
    this.startedAt = Date.now();
    // node-pty reports the exit only once the shell is gone and its pipes are shut (about a second after
    // kill on Windows). Until then its native threads and the conout worker are still running, and an
    // Electron process that exits under them can die with a C++ exception (0xE06D7363): see closed().
    let closed;
    this._closed = new Promise((resolve) => { closed = resolve; });
    // after kill() the old pty may still deliver data or its exit; that must not reach anyone
    this.proc.onData((data) => { if (!this._killed) this._onData(data); });
    this.proc.onExit(({ exitCode }) => {
      closed();
      if (this._killed) return;
      this.exited = true;
      this.exitCode = exitCode;
      this._dropInput();
      this.emit('exit', exitCode);
    });
    // A shell that marks its prompt (OSC 7 / OSC 9;9, see shells.js) takes input once it has drawn the first one;
    // until then input waits in order. Any other program gets input right away, as before.
    if (sh.reportsPrompt) this._timer('ready', this._timing.readyWaitMs, () => this._setReady('timeout'));
    else this._ready = true;
    if (this.command && this._runCommand) {
      // the tab's own command goes before anything typed into the tab while it was starting
      if (sh.reportsPrompt) this._inbox.unshift([this.command + '\r', () => {}]);
      else setTimeout(() => this.write(this.command + '\r'), 400);
    }
    this._pump();
  }

  // The shell printed its prompt mark: it is ready once the prompt itself is out (the output pauses).
  _promptMark() {
    if (this._ready || !this.proc || this._killed) return;
    if (!this._promptAt) this._promptAt = Date.now();
    const left = this._promptAt + this._timing.promptMaxMs - Date.now();
    this._timer('quiet', Math.max(0, Math.min(this._timing.promptQuietMs, left)), () => this._setReady('prompt'));
  }

  _setReady(by) {
    if (this._ready || this._killed) return;
    this._ready = true;
    this._clearTimer('ready'); this._clearTimer('quiet');
    this.emit('ready', { by, ms: Date.now() - this.startedAt });
    this._pump();
  }

  // Any program in the terminal can print OSC 7 / OSC 9;9, so the path is untrusted: local drive paths only.
  _setCwd(p) {
    if (!isSafeLocalPath(p)) return;
    if (p !== this.cwd) { this.cwd = p; this.emit('meta'); }
  }

  _onData(data) {
    this.seq++;
    this.lastOutputAt = Date.now();
    this.output.append(data, this.seq);
    this.term.write(data);
    // more of the first prompt: wait for it to finish (see _promptMark)
    if (this._promptAt && !this._ready) this._promptMark();
    this.emit('data', data, this.seq);
  }

  // Input from the window (keys, paste, dictation): in order with everything else, never dropped while the
  // shell is starting.
  write(data) { this.send(data); }

  // Input for the shell. It waits while the pty is not started yet, while a shell that reports its prompt has
  // not drawn the first one, and for settleMs after a resize. Resolves with the last output seq before the input
  // reached the shell (what `wait --since` needs), or null if the session ended first.
  send(data) {
    if (this.exited || this._killed) return Promise.resolve(null);
    return new Promise((resolve) => { this._inbox.push([data, resolve]); this._pump(); });
  }

  _pump() {
    if (!this._inbox.length || this._timers.pump) return;
    if (this.exited || this._killed || !this.proc || !this._ready) return; // the start / the prompt pumps again
    const wait = this.lastResizeAt + this._timing.settleMs - Date.now();
    if (wait > 0) { this._timer('pump', wait, () => this._pump()); return; }
    const items = this._inbox;
    this._inbox = [];
    const seq = this.seq;
    try { this.proc.write(items.map((i) => i[0]).join('')); } catch { for (const [, done] of items) done(null); return; }
    this._lastInputAt = Date.now();
    for (const [, done] of items) done(seq);
  }

  _dropInput() {
    const items = this._inbox;
    this._inbox = [];
    for (const [, done] of items) done(null);
  }

  resize(cols, rows) {
    cols = Math.max(2, cols | 0); rows = Math.max(1, rows | 0);
    if (this.waitingForSize) {
      // the size the window gives: the pty starts with it, so the shell sees no resize while it starts
      this.cols = cols; this.rows = rows;
      try { this.term.resize(cols, rows); } catch { /* disposed */ }
      this._startLater();
      return;
    }
    this._wantSize = { cols, rows };
    this._applySize();
  }

  // A resize right after input waits until settleMs after it (the input before the resize, see TIMING).
  _applySize() {
    const want = this._wantSize;
    if (!want || this._killed) return;
    if (want.cols === this.cols && want.rows === this.rows) { this._wantSize = null; return; }
    const live = !this.exited && this.proc;
    const wait = live ? this._lastInputAt + this._timing.settleMs - Date.now() : 0;
    if (wait > 0) { if (!this._timers.resize) this._timer('resize', wait, () => this._applySize()); return; }
    this._wantSize = null;
    this.cols = want.cols; this.rows = want.rows;
    this.lastResizeAt = Date.now();
    this.term.resize(want.cols, want.rows);
    if (live) { try { this.proc.resize(want.cols, want.rows); } catch { /* the process may have exited */ } }
  }

  // Stop the process for good (close or restart). Listeners get a 'killed' event and are then
  // dropped, so a late exit of this pty cannot be taken for the exit of a new one with the same id.
  kill() {
    if (this._killed) return;
    this._killed = true;
    for (const name of Object.keys(this._timers)) this._clearTimer(name);
    this._dropInput();
    if (!this.exited && this.proc) { try { this.proc.kill(); } catch { /* ignore */ } }
    this.exited = true;
    try { this.term.dispose(); } catch { /* ignore */ }
    this.emit('killed');
    this.removeAllListeners();
  }

  // Resolves with true once the pty has closed for good (its exit delivered), or with false after ms
  // (no ms: no time limit). A tab that never started a process (deferred) has nothing to wait for.
  closed(ms) {
    if (!this._closed) return Promise.resolve(true);
    const done = this._closed.then(() => true);
    if (ms == null) return done;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
    return Promise.race([done, late]).finally(() => clearTimeout(timer));
  }

  // Wait until the headless terminal has parsed everything received so far.
  flush() {
    return new Promise((resolve) => {
      const seq = this.seq;
      try { this.term.write('', () => resolve(seq)); } catch { resolve(seq); }
    });
  }

  // The screen as escape sequences plus the seq it corresponds to: serialized in the parser
  // callback, before any later output is parsed, so seq and data match exactly.
  snapshot() {
    return new Promise((resolve) => {
      const seq = this.seq;
      const take = () => {
        let data = '';
        try { data = this.serializer.serialize({ scrollback: 2000 }); } catch { /* disposed */ }
        resolve({ seq, data });
      };
      try { this.term.write('', take); } catch { take(); }
    });
  }

  // Output after `seq` from the recent-output log (see outlog.js).
  outputSince(seq) { return this.output.since(seq); }

  async text({ lines, all } = {}) {
    await this.flush();
    const buf = this.term.buffer.active;
    const start = all ? 0 : buf.baseY;
    const end = all ? buf.length : Math.min(buf.length, buf.baseY + this.term.rows);
    const out = [];
    for (let y = start; y < end; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const s = line.translateToString(true);
      if (line.isWrapped && out.length) out[out.length - 1] += s;
      else out.push(s);
    }
    while (out.length && out[out.length - 1].trim() === '') out.pop();
    const res = lines ? out.slice(-lines) : out;
    return res.join('\n');
  }

  cursor() {
    const buf = this.term.buffer.active;
    return { x: buf.cursorX, y: buf.cursorY };
  }

  info() {
    return {
      id: this.id,
      name: this.name,
      workspace: this.workspaceId,
      cwd: this.cwd,
      shell: this.shellKey,
      status: this.status,
      unread: this.unread,
      title: this.title,
      pid: this.pid,
      exited: this.exited,
      exitCode: this.exitCode,
      command: this.command,
      remote: this.ssh ? { host: this.ssh.destination, cmd: this.ssh.cmd } : null,
      rerun: this.rerun,
      voice: this.voice,
      deferred: this.deferred,
      seq: this.seq,
      cols: this.cols,
      rows: this.rows,
      createdAt: this.createdAt,
      lastOutputAt: this.lastOutputAt,
    };
  }
}

module.exports = { Session, stripAnsi, TIMING };
