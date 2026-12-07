'use strict';
// Small pieces of window logic without DOM access, shared with the unit tests.
(function (root) {
  // A letter shortcut on any layout. A Latin layout (QWERTY, Dvorak, Colemak) gives the letter in
  // e.key, and that is what the user pressed. A non-Latin one (Russian: Ctrl+C gives 'с') does not,
  // then the physical key decides: e.code 'KeyC' / keyCode 67, where C is on QWERTY.
  function isKey(e, letter) {
    const L = letter.toUpperCase();
    if (typeof e.key === 'string' && /^[a-z]$/i.test(e.key)) return e.key.toUpperCase() === L;
    return e.code === 'Key' + L || e.keyCode === L.charCodeAt(0);
  }

  // The key belongs to an IME composition (Chinese, Japanese, Korean input): leave it alone.
  function isComposing(e) { return !!e.isComposing || e.keyCode === 229; }

  // What a key in a terminal does with the clipboard: 'copy-clear', 'copy', 'paste' or null (the key
  // goes to the program in the tab).
  //   Ctrl+C          copy-clear with a selection; without one it is the program's Ctrl+C (interrupt)
  //   Ctrl+Shift+C    copy
  //   Ctrl+V, Ctrl+Shift+V, Shift+Insert   paste
  //   Ctrl+Insert     copy, with a selection
  //   Cmd+C / Cmd+V   a Mac keyboard on Windows (Cmd arrives as the Windows key, metaKey): copy with a
  //                   selection / paste. Windows itself keeps some Win+letter shortcuts (Win+V is the
  //                   clipboard history) and never passes them to an app.
  function clipboardAction(e, hasSelection) {
    if (e.type !== 'keydown' || e.altKey) return null; // AltGr is Ctrl+Alt: it types characters
    const ctrl = !!e.ctrlKey; const shift = !!e.shiftKey; const meta = !!e.metaKey;
    if (e.code === 'Insert' || e.key === 'Insert') {
      if (shift && !ctrl && !meta) return 'paste';
      if (ctrl && !shift && !meta) return hasSelection ? 'copy' : null;
      return null;
    }
    if (ctrl && meta) return null;
    if (ctrl) {
      if (isKey(e, 'c')) return shift ? 'copy' : (hasSelection ? 'copy-clear' : null);
      if (isKey(e, 'v')) return 'paste';
      return null;
    }
    if (meta && !shift) {
      if (isKey(e, 'c')) return hasSelection ? 'copy' : null;
      if (isKey(e, 'v')) return 'paste';
    }
    return null;
  }

  // A size the user picked in the window (font zoom, sidebar width) is remembered together with the
  // settings.json value it was picked over; once settings.json says something else, settings.json wins.
  function storedSize(storage, key, base, dflt) {
    const raw = storage.getItem(key);
    if (raw == null) return null;
    let v = null;
    try { v = JSON.parse(raw); } catch { /* garbage */ }
    if (typeof v === 'number' && v > 0) {
      // saved by an older version without the base: valid only if settings.json does not set the option
      if (base === undefined || base === null || base === dflt) return v;
    } else if (v && typeof v.value === 'number' && v.value > 0 && v.base === (base === undefined ? null : base)) {
      return v.value;
    }
    storage.removeItem(key);
    return null;
  }
  function storeSize(storage, key, value, base) {
    storage.setItem(key, JSON.stringify({ value, base: base === undefined ? null : base }));
  }

  const UiLogic = { isKey, isComposing, clipboardAction, storedSize, storeSize };
  if (typeof module === 'object' && module.exports) module.exports = UiLogic;
  else root.UiLogic = UiLogic;
})(typeof self !== 'undefined' ? self : this);
