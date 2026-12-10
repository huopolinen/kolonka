'use strict';
// settings.json: JSON with // and /* */ comments and trailing commas, like the example in README.
// Only what the user sets is stored in the file; the defaults live here, so changing a default
// in a new version reaches everyone who has not set that option.
const fs = require('fs');

const DEFAULT_SETTINGS = {
  language: 'en',
  defaultShell: 'bash',
  fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
  fontSize: 14,
  lineHeight: 1.15,
  cursorStyle: 'bar',
  cursorBlink: true,
  scrollback: 10000,
  apiPort: 47811,
  notifications: true,
  updates: 'auto', // auto | notify | off (src/shared/update-policy.js)
  closeOnExit: false,
  backgroundMaterial: 'mica',
  startDir: null,
  sidebarWidth: 264,
  // when Kolonka starts: "fresh" runs commands only of tabs marked rerun (opened by a server over ssh),
  // "rerun" runs the command of every tab that has one
  restore: 'fresh',
  dictation: {
    enabled: true,
    key: 'Space',
    holdMs: 300,
    engine: 'local',
    language: 'auto',
    device: '',
    autoEnter: false,
    newTabs: true, // voice input in a new tab; each tab can turn it off or on for itself
  },
  // remote control over ssh (OSC 7711, see README)
  remote: {
    enabled: true,
    allowHosts: [],       // hosts that may open tabs without asking
    ssh: '',              // path to ssh.exe; empty = Windows OpenSSH, then Git for Windows
    fromLocalTabs: false, // let tabs that are not ssh sessions ask to open tabs too
    maxTabs: 30,          // at most this many open tabs opened by servers
  },
};

// Written on the first run instead of a copy of the defaults.
const TEMPLATE = `// Kolonka settings. Restart Kolonka to apply.
// Only the options you set here override the defaults; comments and trailing commas are fine.
// All options: https://github.com/huopolinen/kolonka#configuration
{
  // "language": "auto",          // en | ru | auto (follow Windows)
  // "defaultShell": "pwsh",      // bash | pwsh | powershell | cmd | your own key
  // "fontSize": 14,
  // "updates": "auto",           // auto (download in the background, install on quit) | notify | off
  // "dictation": { "key": "Space", "language": "auto" },
}
`;

// The language line of the template, uncommented: a migrated 0.1.0 file that had "auto" keeps it.
const TEMPLATE_AUTO = TEMPLATE.replace('  // "language": "auto",          //', '  "language": "auto",             //');

// Kolonka 0.1.0 wrote a copy of all its defaults into settings.json on the first run (language "auto"
// in the first build, "en" after). Such a file pins every default, so a file that is exactly one of
// these dumps is replaced by the template once; a file the user edited is left as it is.
const DUMP_0_1_0 = {
  defaultShell: 'bash',
  fontFamily: "'Cascadia Mono', 'JetBrains Mono', Consolas, monospace",
  fontSize: 14,
  lineHeight: 1.15,
  cursorStyle: 'bar',
  cursorBlink: true,
  scrollback: 10000,
  apiPort: 47811,
  notifications: true,
  closeOnExit: false,
  backgroundMaterial: 'mica',
  startDir: null,
  sidebarWidth: 264,
  dictation: { enabled: true, key: 'Space', holdMs: 300, engine: 'local', language: 'auto', device: '', autoEnter: false },
};

function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a); const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

// 'en' / 'auto' when `user` (parsed from `text`) is an untouched 0.1.0 dump, otherwise null.
function dumpOf010(text, user) {
  if (!user || (user.language !== 'en' && user.language !== 'auto')) return null;
  if (stripJsonc(text) !== text) return null; // comments or trailing commas: written by a person
  const { language, ...rest } = user;
  return deepEqual(rest, DUMP_0_1_0) ? language : null;
}

// Every option of the 0.1.0 dump is present: probably a dump the user then edited.
function looksLikeEditedDump(user) {
  return !!user && Object.keys(DUMP_0_1_0).every((k) => k in user) && 'language' in user;
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// Remove comments and trailing commas, leaving strings alone.
function stripJsonc(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('unterminated /* comment');
      out += ' ';
      i = end + 2;
    } else if (c === ',') {
      // a comma followed only by whitespace / comments and then } or ] is a trailing one
      let j = i + 1;
      for (;;) {
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] === '/' && src[j + 1] === '/') { while (j < n && src[j] !== '\n') j++; continue; }
        if (src[j] === '/' && src[j + 1] === '*') { const e = src.indexOf('*/', j + 2); j = e < 0 ? n : e + 2; continue; }
        break;
      }
      if (src[j] !== '}' && src[j] !== ']') out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function parseSettings(text) {
  const body = stripJsonc(String(text).replace(/^﻿/, ''));
  if (!body.trim()) return {};
  const v = JSON.parse(body);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SyntaxError('settings.json must contain an object { … }');
  return v;
}

// The user's settings on top of the defaults; nested objects (dictation) are merged one level deep.
function normalize(user) {
  const out = Object.assign({}, DEFAULT_SETTINGS, user);
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    const d = DEFAULT_SETTINGS[k];
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      const u = user && user[k];
      out[k] = Object.assign({}, d, u && typeof u === 'object' && !Array.isArray(u) ? u : {});
    }
  }
  return out;
}

// -> { settings, user, error, log }. A broken file is left as it is: the defaults are used and the error is reported.
function loadSettings(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') return { settings: normalize({}), user: {}, error: `${file}: ${e.message}`, log: [] };
    try { fs.writeFileSync(file, TEMPLATE); } catch { /* read-only folder: defaults */ }
    return { settings: normalize({}), user: {}, error: null, log: [] };
  }
  let user;
  try { user = parseSettings(text); } catch (e) {
    return { settings: normalize({}), user: {}, error: `${file}: ${e.message}`, log: [] };
  }
  const log = [];
  const lang = dumpOf010(text, user);
  if (lang) {
    const backup = file + '.bak-0.1.0';
    try {
      if (!fs.existsSync(backup)) fs.writeFileSync(backup, text);
      writeAtomic(file, lang === 'auto' ? TEMPLATE_AUTO : TEMPLATE);
      user = lang === 'auto' ? { language: 'auto' } : {};
      log.push(`settings.json from Kolonka 0.1.0 (a copy of the old defaults) replaced by the short template; the old file is ${backup}`);
    } catch (e) {
      log.push(`settings.json from Kolonka 0.1.0 could not be replaced by the template: ${e.message}`);
    }
  } else if (looksLikeEditedDump(user)) {
    log.push('settings.json lists every option, like the copy of the defaults Kolonka 0.1.0 wrote, but it was edited: left as it is. Options set there override new defaults; delete the lines you do not need.');
  }
  return { settings: normalize(user), user, error: null, log };
}

// ---------- editing settings.json from the window ----------
// The file is the user's: an option picked in the window is written into it in place, and every
// comment, blank line and the order of options stay as they were.

// Strings, punctuation and bare words (numbers, true, false, null) with their offsets; whitespace and
// comments are skipped.
function tokenize(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (/\s/.test(c) || c === '﻿') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n' && src[i] !== '\r') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('unterminated /* comment');
      i = end + 2; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      if (j >= n) throw new SyntaxError('unterminated string');
      out.push({ t: 'str', s: i, e: j + 1, v: JSON.parse(src.slice(i, j + 1)) });
      i = j + 1; continue;
    }
    if ('{}[]:,'.includes(c)) { out.push({ t: c, s: i, e: i + 1 }); i++; continue; }
    let j = i;
    while (j < n && !/[\s{}[\]:,"/]/.test(src[j])) j++;
    if (j === i) throw new SyntaxError(`unexpected character at ${i}`);
    out.push({ t: 'word', s: i, e: j });
    i = j;
  }
  return out;
}

// A value starting at token k -> { s, e, end (next token index), obj: { open, close, members } }
function parseValue(toks, k) {
  const tk = toks[k];
  if (!tk) throw new SyntaxError('unexpected end of settings.json');
  if (tk.t === 'str' || tk.t === 'word') return { s: tk.s, e: tk.e, end: k + 1 };
  if (tk.t === '[') {
    let j = k + 1;
    while (toks[j] && toks[j].t !== ']') {
      if (toks[j].t === ',') { j++; continue; }
      j = parseValue(toks, j).end;
    }
    if (!toks[j]) throw new SyntaxError('unterminated array');
    return { s: tk.s, e: toks[j].e, end: j + 1 };
  }
  if (tk.t === '{') {
    const members = [];
    let j = k + 1;
    while (toks[j] && toks[j].t !== '}') {
      if (toks[j].t === ',') { j++; continue; }
      const key = toks[j];
      if (key.t !== 'str' || !toks[j + 1] || toks[j + 1].t !== ':') throw new SyntaxError(`expected "name": at ${key.s}`);
      const value = parseValue(toks, j + 2);
      members.push({ key: key.v, keyTok: j, value });
      j = value.end;
    }
    if (!toks[j]) throw new SyntaxError('unterminated object');
    return { s: tk.s, e: toks[j].e, end: j + 1, obj: { open: k, close: j, members } };
  }
  throw new SyntaxError(`unexpected "${tk.t}" at ${tk.s}`);
}

function lineIndent(src, pos) {
  const start = src.lastIndexOf('\n', pos - 1) + 1;
  return /^[ \t]*/.exec(src.slice(start))[0];
}

// Build `{ "a": { "b": value } }` for the rest of a path.
function nested(keys, value) {
  return keys.reduceRight((v, k) => `{ ${JSON.stringify(k)}: ${v} }`, JSON.stringify(value));
}

// settings.json text with the option at `keys` (['dictation', 'key']) set to `value`.
function setJsoncValue(text, keys, value) {
  const src = String(text);
  const toks = tokenize(src);
  if (!toks.length) {
    const sep = src && !/\n$/.test(src) ? '\n' : '';
    return `${src}${sep}{\n  ${JSON.stringify(keys[0])}: ${nested(keys.slice(1), value)}\n}\n`;
  }
  let node = parseValue(toks, 0);
  if (!node.obj) throw new SyntaxError('settings.json must contain an object { … }');
  for (let d = 0; d < keys.length; d++) {
    const obj = node.obj;
    const last = d === keys.length - 1;
    const found = obj.members.filter((m) => m.key === keys[d]).pop(); // the last duplicate is the one that counts
    if (found && (last || !found.value.obj)) {
      // the option is there (or is not an object where one is needed): its value is replaced
      const v = last ? JSON.stringify(value) : nested(keys.slice(d + 1), value);
      return src.slice(0, found.value.s) + v + src.slice(found.value.e);
    }
    if (found) { node = found.value; continue; }
    // not there: added as the last member of this object
    const before = toks[obj.close - 1];
    const close = toks[obj.close];
    const indent = obj.members.length ? lineIndent(src, toks[obj.members[0].keyTok].s) : lineIndent(src, toks[obj.open].s) + '  ';
    const member = `${JSON.stringify(keys[d])}: ${last ? JSON.stringify(value) : nested(keys.slice(d + 1), value)}`;
    const comma = before.t === '{' || before.t === ',' ? '' : ',';
    // the closing brace goes on its own line if it shared one with the last member
    const closeOnOwnLine = src.slice(before.e, close.s).includes('\n');
    const tail = closeOnOwnLine ? '' : '\n' + lineIndent(src, close.s);
    return src.slice(0, before.e) + `${comma}\n${indent}${member}${tail}` + src.slice(before.e);
  }
  return src;
}

// Write one option into settings.json (created from the template if missing). A file that cannot be
// read as settings is never overwritten.
function saveSetting(file, keys, value) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    text = TEMPLATE;
  }
  parseSettings(text); // throws for a broken file: it is left as it is
  const next = setJsoncValue(text, keys, value);
  // the edit must read back as the value it set
  let v = parseSettings(next);
  for (const k of keys) v = v == null ? undefined : v[k];
  if (JSON.stringify(v) !== JSON.stringify(value)) throw new Error('settings.json could not be updated in place');
  writeAtomic(file, next);
}

module.exports = { DEFAULT_SETTINGS, TEMPLATE, TEMPLATE_AUTO, DUMP_0_1_0, stripJsonc, parseSettings, normalize, loadSettings, setJsoncValue, saveSetting };
