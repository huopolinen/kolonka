'use strict';
// Keys that can be picked for hold-to-talk in the window (settings.json → dictation.key accepts any
// KeyboardEvent.code; these are the ones that make sense and do not lose anything you type):
// Space keeps a short tap as a space; a right-hand modifier, the Menu key and F-keys are free in most
// programs. CapsLock is not offered: Windows switches the caps lock on every press, so every dictation
// would leave it toggled.
(function (root) {
  const F_KEYS = Array.from({ length: 24 }, (_, i) => 'F' + (i + 1));
  const VOICE_KEYS = ['Space', 'ControlRight', 'AltRight', 'ShiftRight', 'ContextMenu', 'Pause', 'ScrollLock', ...F_KEYS];

  function isVoiceKey(code) { return typeof code === 'string' && VOICE_KEYS.includes(code); }

  // A readable name for a KeyboardEvent.code; t() translates the named keys (voicekey.* in i18n.js).
  function voiceKeyLabel(code, t = (k) => k) {
    if (!code) return '';
    if (/^F\d{1,2}$/.test(code)) return code;
    const named = { Space: 'space', ControlRight: 'ctrlRight', AltRight: 'altRight', ShiftRight: 'shiftRight', ContextMenu: 'menu', Pause: 'pause', ScrollLock: 'scrollLock' };
    if (named[code]) return t('voicekey.' + named[code]);
    // anything else set in settings.json: shown as it is written there
    return code;
  }

  const VoiceKeys = { VOICE_KEYS, isVoiceKey, voiceKeyLabel };
  if (typeof module === 'object' && module.exports) module.exports = VoiceKeys;
  else root.VoiceKeys = VoiceKeys;
})(typeof self !== 'undefined' ? self : this);
