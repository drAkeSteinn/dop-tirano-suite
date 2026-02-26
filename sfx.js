import { enqueueAudioTask } from './audio_bus.js';

/* 
  SillyTavern UI Extension: SFX Triggers (Keywords & Emotions)
  - Plays sounds when the latest AI (character) message contains trigger keywords like |golpe|, |lluvia|...
  - Can also play sounds based on detected character emotion/expression (best-effort via DOM).

  Notes:
  - Uses ONLY the stable public API: SillyTavern.getContext()
  - Settings are persisted in extensionSettings under MODULE_NAME.
*/

const MODULE_NAME = 'sfx_triggers';

// Small id helper used for entries (bg/sprite/emotion).
// We keep it local to avoid depending on any external ST helper.
function uid(len = 8) {
  return Math.random().toString(16).slice(2, 2 + len);
}

// Unified queue (TTS + SFX) is ON by default for dop-tirano-suite.
// TTS adapter exposes window.dopTiranoSpeak(), and we schedule a strict timeline here.
try {
  const w = (typeof window !== 'undefined') ? window : globalThis;
  if (w.__DOP_TIRANO_UNIFIED_QUEUE__ === undefined) w.__DOP_TIRANO_UNIFIED_QUEUE__ = true;
} catch { /* ignore */ }

// UI state (not persisted)
let keywordSearchTerm = '';
const expandedKeywordIds = new Set();

let bgSearchTerm = '';
let spriteSearchTerm = '';
let emotionSearchTerm = '';
let spritePackSearchTerm = '';
// UI-only selection for sprite key libraries manager
let spriteLibUiSelection = { action: '', pose: '', clothes: '' };


const expandedBgIds = new Set();
const expandedSpriteIds = new Set();
const expandedEmotionIds = new Set();
const expandedSpritePackIds = new Set();

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,

  // How to scan incoming messages:
  // - "pipes": only tokens explicitly wrapped like |golpe|
  // - "pipes+text": tokens in pipes + plain words in the whole message
  scanMode: 'pipes',

  // Tag delimiters used when scanMode includes pipes/tags
  // Default keeps backward compatibility with |token|
  tagDelimiters: { start: '|', end: '|' },

  // Fuzzy matching uses Fuse.js (bundled with SillyTavern).
  fuzzyEnabled: true,
  // Fuse threshold: 0 = strict, 1 = very loose. Recommended 0.2–0.35.
  fuzzyThreshold: 0.25,

  // Safety limits to prevent spam
  maxSoundsPerMessage: 3,
  globalCooldownMs: 150,

  // Global mixer
  globalVolume: 0.85,

  // Sound packs index (folder -> list of files)
  // Used by the Keyword trigger dropdown.
  // It can be loaded from ./sounds/packs.json (bundled) or scanned from a local folder via the UI.
  soundPacksIndex: { packs: {}, lastUpdated: 0 },

  // Realtime detection during streaming (plays as tokens appear while the message is being written)
  realtimeEnabled: true,
  realtimeDebounceMs: 120,

  // If a trigger has multiple audio sources in the `src` field (comma-separated), which one to play?
  // 'random' = random each time; 'shuffle' = cycle through a shuffled list
  multiSoundMode: 'random',


  // Background triggers (scene switching)
  playBackgroundTriggers: true,
  // Separate cooldown to avoid rapid flicker
  backgroundGlobalCooldownMs: 250,

  // If a background trigger has multiple names in the `backgroundName` field
  // (comma-separated), this decides which one to use.
  // 'random' = random each time; 'shuffle-cycle' = cycle through a shuffled list
  backgroundMultiMode: 'random',

  // Sprite triggers (character expressions / emotes)
  // If a trigger keyword appears, this tries to set the character expression using the /emote slash command.
  playSpriteTriggers: true,
  // Separate cooldown to avoid rapid sprite flicker
  spriteGlobalCooldownMs: 250,
  // Delay after message render before applying sprite (lets ST's classifier/DOM settle)
  spriteApplyDelayMs: 180,

  // If a sprite trigger has multiple expression names in `expressionName` (comma-separated)
  // 'random' = random each time; 'shuffle-cycle' = cycle through a shuffled list
  spriteMultiMode: 'random',


  // Sprite lock (keep expression fixed after a keyword trigger sets it)
  spriteLockEnabled: false,
  // 0 = infinite
  spriteLockDurationMs: 0,
  // Re-apply interval while locked (prevents ST fallback reset)
  spriteLockReapplyIntervalMs: 450,

  // Sprite triggers: keyword -> expression label
  // Tip: expressionName should match the label you see under Character Expressions (e.g. patalear)
  spriteTriggers: [
    {
      id: 'patalear',
      requirePipes: false,
      keywords: ['patalear'],
      expressionName: 'patalear',
      cooldownMs: 1200,
    },
  ],

  // -------------------------
  // Custom Sprite Packs (independent of SillyTavern Character Expressions)
  // -------------------------
  playSpritePackTriggers: true,
  // Separate cooldown to avoid rapid sprite flicker
  spritePackGlobalCooldownMs: 250,

  // Sprite packs behave like background packs:
  // 1) any pack keyword must match the message
  // 2) then an item is selected when ALL Keys Sprite are present
  spritePacks: [
    // {
    //   id, title, active,
    //   requirePipes, caseSensitive,
    //   keywords: [], cooldownMs,
    //   items: [ { spriteLabel, keys, enabled } ]
    // }
  ],

  // Libraries for structured sprite keys (reusable across packs)
  // Each entry: { id, name, prefix } -> trigger key becomes `${prefix}${name}`
  spriteLibraries: { actions: [], poses: [], clothes: [] },

  // Cached index of available custom sprites (label + thumbnail)  // Cached index of available custom sprites (label + thumbnail)
  spriteIndex: { sprites: [], lastUpdated: 0, source: '' },

  // Background packs (scene switching)
  // A pack triggers when BOTH:
  //  1) any pack keyword matches the message, and
  //  2) any BG-key inside that pack matches the message.
  // If a pack keyword matches but no BG-key matches, we keep the current background.
  backgroundPacks: [
    // {
    //   id, title, active,
    //   requirePipes, caseSensitive, requireBgKey,
    //   keywords: [], cooldownMs,
    //   items: [ { backgroundLabel, key } ]
    // }
  ],

  // Cached index of available SillyTavern backgrounds (label + thumbnail)
  backgroundIndex: { backgrounds: [], lastUpdated: 0 },

  // Legacy (pre-pack) background triggers (kept for migration)
  backgroundTriggers: [],

  // Emotion triggers
  playEmotionSounds: true,
  playEmotionOnChangeOnly: true,
  emotionSource: 'sprite+tags', // 'sprite' | 'tags' | 'sprite+tags'

  // Keyword trigger rules
  triggers: [
    {
      id: 'impact',
      keywords: ['golpe', 'impacto', 'puñetazo', 'punch'],
      src: 'sounds/impact_1.mp3',
      audioDataUrl: '',
      volume: 1.0,
      cooldownMs: 800,
    },
    {
      id: 'rain',
      keywords: ['lluvia', 'llovizna', 'tormenta', 'rain'],
      src: 'sounds/rain_1.mp3',
      audioDataUrl: '',
      volume: 0.8,
      cooldownMs: 1200,
    },
  ],

  // Emotion-trigger rules (matches detected expression/emotion name)
  emotionTriggers: [
    {
      id: 'angry',
      keywords: ['enojado', 'furioso', 'angry', 'mad'],
      src: 'sounds/emotion_angry_1.mp3',
      audioDataUrl: '',
      volume: 0.8,
      cooldownMs: 1400,
      repeatCount: 1,
    },
    {
      id: 'sad',
      keywords: ['triste', 'sad', 'crying'],
      src: 'sounds/emotion_sad_1.mp3',
      audioDataUrl: '',
      volume: 0.8,
      cooldownMs: 1400,
      repeatCount: 1,
    },
  ],
});

/** -------------------------
 *  Utilities
 *  ------------------------- */

function nowMs() { return Date.now(); }

function normalizeToken(s) {
  const raw = (s ?? '').toString().trim().toLowerCase();
  if (!raw) return '';
  const deacc = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, ''); // remove accents

  // keep letters/numbers/space/_/-
  const kept = deacc.replace(/[^\p{L}\p{N}\s_-]/gu, '');

  // If we removed everything (e.g., emoji token like 💦), keep the raw token
  // so users can bind sounds to emoji tags like |💦|.
  return kept || raw;
}


function ensureTriggerFlags(settings) {
  if (!settings) return;
  const list = settings.triggers ?? [];
  if (Array.isArray(list)) {
    for (const t of list) {
      if (!Object.hasOwn(t, 'requirePipes')) t.requirePipes = true; // keep legacy behavior
      if (!Object.hasOwn(t, 'active')) t.active = true;
      if (!Object.hasOwn(t, 'title')) t.title = '';
      if (!Object.hasOwn(t, 'repeatCount')) t.repeatCount = 1;
      const rc = safeInt(t.repeatCount, 1);
      t.repeatCount = (rc < 1) ? 1 : rc;
    }
  }
}

function ensureEmotionTriggerFlags(settings) {
  if (!settings || !Array.isArray(settings.emotionTriggers)) return;
  for (const t of settings.emotionTriggers) {
    if (!t) continue;
    if (!Object.hasOwn(t, 'active')) t.active = true;
    if (!Object.hasOwn(t, 'title')) t.title = '';
    if (!Object.hasOwn(t, 'requirePipes')) t.requirePipes = false;
    if (!Object.hasOwn(t, 'soundPack')) t.soundPack = SOUND_PACK_CUSTOM;
    if (!Array.isArray(t.keywords)) t.keywords = [];
    if (!Object.hasOwn(t, 'repeatCount')) t.repeatCount = 1;
    // allow 0 = infinite loop, otherwise clamp to >= 1
    const rc = safeInt(t.repeatCount, 1);
    t.repeatCount = (rc < 0) ? 1 : rc;
  }
}

function ensureBackgroundTriggerFlags(settings) {
  if (!settings) return;
  if (!Array.isArray(settings.backgroundTriggers)) settings.backgroundTriggers = [];
  for (const t of settings.backgroundTriggers) {
    if (!t) continue;
    if (!Object.hasOwn(t, 'active')) t.active = true;
    if (!Object.hasOwn(t, 'title')) t.title = '';
    if (!Object.hasOwn(t, 'requirePipes')) t.requirePipes = false;
    if (!Array.isArray(t.keywords)) t.keywords = [];
    if (!Object.hasOwn(t, 'backgroundName')) t.backgroundName = '';
    if (!Object.hasOwn(t, 'cooldownMs')) t.cooldownMs = 1500;
  }
}

function ensureBackgroundPackFlags(settings) {
  if (!settings) return;
  if (!Array.isArray(settings.backgroundPacks)) settings.backgroundPacks = [];
  for (const p of settings.backgroundPacks) {
    if (!p) continue;
    if (!Object.hasOwn(p, 'active')) p.active = true;
    if (!Object.hasOwn(p, 'title')) p.title = '';
    if (!Object.hasOwn(p, 'requirePipes')) p.requirePipes = false;
    if (!Object.hasOwn(p, 'caseSensitive')) p.caseSensitive = false;
    // When true, a BG-key must be present or we keep current background
    if (!Object.hasOwn(p, 'requireBgKey')) p.requireBgKey = true;
    if (!Array.isArray(p.keywords)) p.keywords = [];
    if (!Object.hasOwn(p, 'cooldownMs')) p.cooldownMs = 1500;
    if (!Array.isArray(p.items)) p.items = [];
    for (const it of p.items) {
      if (!it) continue;
      if (!Object.hasOwn(it, 'backgroundLabel')) it.backgroundLabel = '';
      if (!Object.hasOwn(it, 'key')) it.key = '';
      // Optional per-background overlay
      // overlayLabel: label/filename from background index (typically a PNG/WebP with alpha)
      // overlayPlacement: 'none' | 'back' | 'front'
      if (!Object.hasOwn(it, 'overlayLabel')) it.overlayLabel = '';
      if (!Object.hasOwn(it, 'overlayPlacement')) it.overlayPlacement = 'none';
    }
  }
}

function ensureSpritePackFlags(settings) {
  if (!settings) return;
  if (!Array.isArray(settings.spritePacks)) settings.spritePacks = [];
  for (const p of settings.spritePacks) {
    if (!p) continue;
    if (!Object.hasOwn(p, 'active')) p.active = true;
    if (!Object.hasOwn(p, 'title')) p.title = '';
    if (!Object.hasOwn(p, 'requirePipes')) p.requirePipes = false;
    if (!Object.hasOwn(p, 'caseSensitive')) p.caseSensitive = false;
    if (!Array.isArray(p.keywords)) p.keywords = [];
    if (!Object.hasOwn(p, 'cooldownMs')) p.cooldownMs = 800;
    if (!Array.isArray(p.items)) p.items = [];
    for (const it of p.items) {
      if (!it) continue;
      if (!Object.hasOwn(it, 'spriteLabel')) it.spriteLabel = '';
      if (!Object.hasOwn(it, 'keys')) it.keys = '';
      if (!Object.hasOwn(it, 'actionId')) it.actionId = '';
      if (!Object.hasOwn(it, 'poseId')) it.poseId = '';
      if (!Object.hasOwn(it, 'clothesId')) it.clothesId = '';
      // Idle sprite is a label/filename from the sprite index (NOT a library entry).
      if (!Object.hasOwn(it, 'idleSpriteLabel')) it.idleSpriteLabel = '';
      if (!Object.hasOwn(it, 'returnToIdleMs')) it.returnToIdleMs = 0;
      // Back-compat (older builds stored idleId as a pose library id)
      if (!Object.hasOwn(it, 'idleId')) it.idleId = '';
      if (!Object.hasOwn(it, 'enabled')) it.enabled = true;
    }
  }
}


function ensureSpriteLibraries(settings) {
  if (!settings) return;
  if (!settings.spriteLibraries || typeof settings.spriteLibraries !== 'object') {
    settings.spriteLibraries = { actions: [], poses: [], clothes: [] };
  }
  for (const k of ['actions','poses','clothes']) {
    if (!Array.isArray(settings.spriteLibraries[k])) settings.spriteLibraries[k] = [];
    // normalize entries
    settings.spriteLibraries[k] = settings.spriteLibraries[k].filter(Boolean).map(e => {
      const id = (e.id ?? '').toString() || `lib_${k}_${uid()}`;
      const name = (e.name ?? e.label ?? '').toString();
      const prefix = (e.prefix ?? '').toString();
      return { id, name, prefix };
    });
  }
}

function ensureSpriteIndex(settings) {
  if (!settings) return;
  if (!settings.spriteIndex || typeof settings.spriteIndex !== 'object') {
    settings.spriteIndex = { sprites: [], lastUpdated: 0, source: '' };
  }
  if (!Array.isArray(settings.spriteIndex.sprites)) settings.spriteIndex.sprites = [];
  if (!Object.hasOwn(settings.spriteIndex, 'lastUpdated')) settings.spriteIndex.lastUpdated = 0;
  if (!Object.hasOwn(settings.spriteIndex, 'source')) settings.spriteIndex.source = '';
}

function ensureBackgroundIndex(settings) {
  if (!settings) return;
  if (!settings.backgroundIndex || typeof settings.backgroundIndex !== 'object') {
    settings.backgroundIndex = { backgrounds: [], lastUpdated: 0 };
  }
  if (!Array.isArray(settings.backgroundIndex.backgrounds)) settings.backgroundIndex.backgrounds = [];
  if (!Object.hasOwn(settings.backgroundIndex, 'lastUpdated')) settings.backgroundIndex.lastUpdated = 0;
}

function migrateLegacyBackgroundTriggersToPacks(settings) {
  if (!settings) return;
  if (!Array.isArray(settings.backgroundTriggers) || settings.backgroundTriggers.length === 0) return;
  if (Array.isArray(settings.backgroundPacks) && settings.backgroundPacks.length > 0) return;

  const packs = [];
  for (const t of settings.backgroundTriggers) {
    if (!t) continue;
    const bgLabel = (t.backgroundName ?? '').toString().trim();
    const kw = Array.isArray(t.keywords) ? t.keywords : [];
    packs.push({
      id: t.id || `bgpack_${Math.random().toString(16).slice(2, 6)}`,
      title: t.title || '',
      active: (t.active !== false),
      requirePipes: !!t.requirePipes,
      caseSensitive: false,
      // Legacy triggers didn't have BG-key requirement
      requireBgKey: false,
      keywords: kw,
      cooldownMs: safeInt(t.cooldownMs, 1500),
      items: bgLabel ? [{ backgroundLabel: bgLabel, key: '' }] : [],
    });
  }

  settings.backgroundPacks = packs;
}

function ensureSpriteTriggerFlags(settings) {
  if (!settings) return;
  if (!Array.isArray(settings.spriteTriggers)) settings.spriteTriggers = [];
  for (const t of settings.spriteTriggers) {
    if (!t) continue;
    if (!Object.hasOwn(t, 'active')) t.active = true;
    if (!Object.hasOwn(t, 'title')) t.title = '';
    if (!Object.hasOwn(t, 'requirePipes')) t.requirePipes = false;
    if (!Array.isArray(t.keywords)) t.keywords = [];
    if (!Object.hasOwn(t, 'expressionName')) t.expressionName = '';
    if (!Object.hasOwn(t, 'cooldownMs')) t.cooldownMs = 1200;
  }
}

// Sound pack helpers (for the dropdown UI)
const SOUND_PACK_ROOT = '__root__';
const SOUND_PACK_CUSTOM = '__custom__';

function ensureSoundPacksIndex(settings) {
  if (!settings) return;
  if (!settings.soundPacksIndex || typeof settings.soundPacksIndex !== 'object') {
    settings.soundPacksIndex = { packs: {}, lastUpdated: 0 };
  }
  if (!settings.soundPacksIndex.packs || typeof settings.soundPacksIndex.packs !== 'object') {
    settings.soundPacksIndex.packs = {};
  }
  if (!Object.hasOwn(settings.soundPacksIndex, 'lastUpdated')) settings.soundPacksIndex.lastUpdated = 0;
}

function inferSoundPackFromSrc(src) {
  const raw = (src ?? '').toString().trim();
  if (!raw) return '';
  if (raw.includes(',')) return SOUND_PACK_CUSTOM;
  const m = raw.match(/^sounds\/([^\/]+)\//i);
  if (m && m[1]) return m[1];
  if (/^sounds\//i.test(raw)) return SOUND_PACK_ROOT; // file directly in sounds/
  return SOUND_PACK_CUSTOM;
}

function ensureTriggerSoundPackFields(settings) {
  if (!settings) return;
  const kinds = [settings.triggers, settings.emotionTriggers];
  for (const list of kinds) {
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (!t) continue;
      if (!Object.hasOwn(t, 'soundPack') || !t.soundPack) {
        // If user already uses inline audio, keep it; otherwise infer from src.
        t.soundPack = inferSoundPackFromSrc(t.src);
      }
    }
  }
}


function sleepMs(ms) {
  return new Promise((res) => setTimeout(res, Math.max(0, ms | 0)));
}


function uniq(arr) {
  return Array.from(new Set(arr));
}

function clamp01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function safeInt(x, fallback) {
  const n = Number.parseInt(x, 10);
  return Number.isFinite(n) ? n : fallback;
}

function safeFloat(x, fallback) {
  const n = Number.parseFloat(x);
  return Number.isFinite(n) ? n : fallback;
}

function isUserMessage(msg) {
  if (!msg) return true;
  if (msg.is_user === true) return true;
  if (msg.isUser === true) return true;
  if (msg.role === 'user') return true;
  return false;
}

function isSystemMessage(msg) {
  if (!msg) return false;
  if (msg.is_system === true) return true;
  if (msg.isSystem === true) return true;
  if (msg.role === 'system') return true;
  return false;
}

function getMessageText(msg) {
  if (!msg) return '';
  return (msg.mes ?? msg.message ?? msg.content ?? msg.text ?? '').toString();
}

/** -------------------------
 *  Persistent settings (ST API)
 *  ------------------------- */

function getSettings() {
  const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();

  if (!extensionSettings[MODULE_NAME]) {
    extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    saveSettingsDebounced();
  }

  // Ensure default keys exist after updates
  const s = extensionSettings[MODULE_NAME];
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(s, key)) s[key] = structuredClone(DEFAULT_SETTINGS[key]);
  }
  if (!Array.isArray(s.triggers)) s.triggers = structuredClone(DEFAULT_SETTINGS.triggers);
  if (!Array.isArray(s.emotionTriggers)) s.emotionTriggers = structuredClone(DEFAULT_SETTINGS.emotionTriggers);
  if (!Array.isArray(s.backgroundTriggers)) s.backgroundTriggers = structuredClone(DEFAULT_SETTINGS.backgroundTriggers);
  if (!Array.isArray(s.backgroundPacks)) s.backgroundPacks = structuredClone(DEFAULT_SETTINGS.backgroundPacks);
  if (!s.backgroundIndex || typeof s.backgroundIndex !== 'object') s.backgroundIndex = structuredClone(DEFAULT_SETTINGS.backgroundIndex);
  if (!Array.isArray(s.spriteTriggers)) s.spriteTriggers = structuredClone(DEFAULT_SETTINGS.spriteTriggers);
  ensureTriggerFlags(s);
  ensureEmotionTriggerFlags(s);
  ensureBackgroundTriggerFlags(s);
  ensureBackgroundPackFlags(s);
  ensureBackgroundIndex(s);
  ensureSpritePackFlags(s);
  ensureSpriteIndex(s);
  ensureSpriteLibraries(s);
  migrateLegacyBackgroundTriggersToPacks(s);
  ensureSpriteTriggerFlags(s);
  // Sprite triggers (expressions) are intentionally disabled/retired.
  // IMPORTANT: Do not touch the Realtime/streaming pipeline, as it is shared
  // by keyword triggers, background triggers, and TTS adapters.
  s.playSpriteTriggers = false;
  if (Array.isArray(s.spriteTriggers) && s.spriteTriggers.length) s.spriteTriggers = [];
  s.spriteLockEnabled = false;
  ensureSoundPacksIndex(s);
  ensureTriggerSoundPackFields(s);
  return s;
}

function saveSettings() {
  const { saveSettingsDebounced } = SillyTavern.getContext();
  saveSettingsDebounced();
}

/** -------------------------
 *  Audio engine
 *  ------------------------- */

const lastPlayedById = new Map();   // triggerId -> timestamp
const lastBgById = new Map();        // bgTriggerId -> timestamp
let lastBgChangeAt = 0;
let lastGlobalPlayAt = 0;

const lastSpriteById = new Map(); // spriteTriggerId -> timestamp
let lastSpriteChangeAt = 0;

// Custom sprite pack cooldown
const lastSpritePackById = new Map(); // packId -> timestamp
let lastSpritePackChangeAt = 0;


// Sprite lock state (keeps the expression fixed even if ST falls back to neutral)
let spriteLockState = {
  active: false,
  expression: '',
  until: 0, // timestamp ms; 0 means no expiry
  lastApplyAt: 0,
};
let spriteLockIntervalHandle = null;

let playChain = Promise.resolve();  // ensures sequential play to avoid chaos
let audioUnlocked = false;

// Emotion loop channel (repeatCount = 0)
let emotionLoopAudio = null;
let emotionLoopTriggerId = '';

/** -------------------------
 *  Background switching (best-effort)
 *  ------------------------- */

function isBgCooldownReady(triggerId, cooldownMs, globalCooldownMs) {
  const t = nowMs();
  const last = lastBgById.get(triggerId) ?? 0;
  if (cooldownMs > 0 && (t - last) < cooldownMs) return false;
  if (globalCooldownMs > 0 && (t - lastBgChangeAt) < globalCooldownMs) return false;
  return true;
}

function markBgChanged(triggerId) {
  const t = nowMs();
  lastBgById.set(triggerId, t);
  lastBgChangeAt = t;
}

/** -------------------------
 *  Sprite switching (best-effort)
 *  ------------------------- */

function isSpriteCooldownReady(triggerId, cooldownMs, globalCooldownMs) {
  const t = nowMs();
  const last = lastSpriteById.get(triggerId) ?? 0;
  if (cooldownMs > 0 && (t - last) < cooldownMs) return false;
  if (globalCooldownMs > 0 && (t - lastSpriteChangeAt) < globalCooldownMs) return false;
  return true;
}

function markSpriteChanged(triggerId) {
  const t = nowMs();
  lastSpriteById.set(triggerId, t);
  lastSpriteChangeAt = t;
}

function isSpritePackCooldownReady(packId, cooldownMs, globalCooldownMs) {
  const t = nowMs();
  const last = lastSpritePackById.get(packId) ?? 0;
  if (cooldownMs > 0 && (t - last) < cooldownMs) return false;
  if (globalCooldownMs > 0 && (t - lastSpritePackChangeAt) < globalCooldownMs) return false;
  return true;
}

function markSpritePackChanged(packId) {
  const t = nowMs();
  lastSpritePackById.set(packId, t);
  lastSpritePackChangeAt = t;
}

function clearSpriteLock({ keepCurrent = true } = {}) {
  spriteLockState.active = false;
  spriteLockState.expression = '';
  spriteLockState.until = 0;
  spriteLockState.lastApplyAt = 0;
  if (spriteLockIntervalHandle) {
    clearInterval(spriteLockIntervalHandle);
    spriteLockIntervalHandle = null;
  }
  // Optionally we could revert to neutral here, but by default keep whatever is on screen.
  return keepCurrent;
}

function activateSpriteLock(expressionName, durationMs) {
  const expr = (expressionName ?? '').toString().trim();
  if (!expr) return false;
  const t = nowMs();
  spriteLockState.active = true;
  spriteLockState.expression = expr;
  const dur = safeInt(durationMs, 0);
  spriteLockState.until = dur > 0 ? (t + dur) : 0;
  // Start / keep the re-apply loop
  ensureSpriteLockLoop();
  // Re-apply shortly after activation to win races with ST fallback
  queueMicrotask(() => {
    scheduleSpriteLockReapply(40);
  });
  return true;
}

function ensureSpriteLockLoop() {
  if (spriteLockIntervalHandle) return;
  spriteLockIntervalHandle = setInterval(async () => {
    try {
      if (!spriteLockState.active) return;
      const t = nowMs();
      if (spriteLockState.until > 0 && t >= spriteLockState.until) {
        clearSpriteLock();
        return;
      }
      const settings = getSettings();
      if (!settings.spriteLockEnabled) {
        clearSpriteLock();
        return;
      }
      const interval = safeInt(settings.spriteLockReapplyIntervalMs, 450);
      if (interval <= 0) return;
      if ((t - (spriteLockState.lastApplyAt || 0)) < interval) return;
      await setSpriteExpressionByName(spriteLockState.expression);
      spriteLockState.lastApplyAt = t;
    } catch {}
  }, 120);
}

function scheduleSpriteLockReapply(delayMs) {
  const d = Math.max(0, safeInt(delayMs, 0));
  setTimeout(async () => {
    try {
      if (!spriteLockState.active) return;
      const settings = getSettings();
      if (!settings.spriteLockEnabled) return;
      const t = nowMs();
      if (spriteLockState.until > 0 && t >= spriteLockState.until) {
        clearSpriteLock();
        return;
      }
      await setSpriteExpressionByName(spriteLockState.expression);
      spriteLockState.lastApplyAt = nowMs();
    } catch {}
  }, d);
}

function buildSpriteExpressions(trigger) {
  const raw = (trigger.expressionName ?? '').toString().trim();
  if (!raw) return [];
  return raw.split(/,/g).map(x => x.trim()).filter(Boolean);
}

// Multi-expression cycling state for sprites
const spriteShuffleState = new Map(); // triggerId -> { order:number[], idx:number }

function pickSpriteExpression(trigger) {
  const settings = getSettings();
  const names = buildSpriteExpressions(trigger);
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];

  const mode = (settings.spriteMultiMode ?? 'random').toString();
  if (mode === 'shuffle') {
    const st = spriteShuffleState.get(trigger.id) ?? { order: [], idx: 0 };
    if (st.order.length !== names.length) {
      st.order = [...Array(names.length).keys()];
      for (let i = st.order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [st.order[i], st.order[j]] = [st.order[j], st.order[i]];
      }
      st.idx = 0;
    }
    const pick = names[st.order[st.idx] ?? 0] ?? names[0];
    st.idx = (st.idx + 1) % st.order.length;
    spriteShuffleState.set(trigger.id, st);
    return pick;
  }

  // default: random
  return names[Math.floor(Math.random() * names.length)];
}

async function setSpriteExpressionByName(expressionName) {
  const raw = (expressionName ?? '').toString().trim();
  if (!raw) return false;

  // Primary: /emote <expression> (documented by ST in Character Expressions UI)
  try { await runSlashCommand(`/emote ${raw}`); return true; } catch {}

  // Fallbacks (some builds/extensions use other command names)
  try { await runSlashCommand(`/emotion ${raw}`); return true; } catch {}
  try { await runSlashCommand(`/expression ${raw}`); return true; } catch {}

  return false;
}

async function runSpriteTriggers(hits) {
  const settings = getSettings();
  if (!settings.playSpriteTriggers) return;
  if (!Array.isArray(hits) || hits.length === 0) return;

  for (const t of hits) {
    const cd = safeInt(t.cooldownMs, 1200);
    const gcd = safeInt(settings.spriteGlobalCooldownMs, 250);
    if (!isSpriteCooldownReady(t.id, cd, gcd)) continue;

    const expr = pickSpriteExpression(t) || t.id;
    const delay = safeInt(settings.spriteApplyDelayMs, 180);
    // Delay helps avoid classifier overwriting immediately after render
    if (delay > 0) await sleepMs(delay);
    const ok = await setSpriteExpressionByName(expr);
    if (ok) markSpriteChanged(t.id);
    if (ok) {
      const settings = getSettings();
      if (settings.spriteLockEnabled) {
        activateSpriteLock(expr, settings.spriteLockDurationMs);
      }
    }
    // Only one sprite change per message to avoid flicker
    break;
  }
}

// Try to set background by name/label (best-effort across ST versions/themes).
// We attempt, in order:
//  1) Run /bg <name> slash command (doesn't require the picker UI)
//  2) If possible, open the Background picker and click the matching tile
//
// NOTE: SillyTavern's DOM and APIs change across versions, so this is intentionally defensive.

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function isVisible(el) {
  if (!el) return false;
  try {
    const st = window.getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
  } catch {}
  try {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  } catch {}
  return true;
}

function dispatchClickSequence(el) {
  if (!el) return;
  const rect = (() => { try { return el.getBoundingClientRect(); } catch { return null; } })();
  const cx = rect ? rect.left + rect.width / 2 : 0;
  const cy = rect ? rect.top + rect.height / 2 : 0;

  const mk = (Ctor, type) => {
    try {
      return new Ctor(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: cx,
        clientY: cy,
        button: 0,
      });
    } catch {
      return null;
    }
  };

  // Pointer events help on some themes
  const events = [
    mk(window.PointerEvent || window.MouseEvent, 'pointerdown'),
    mk(window.MouseEvent, 'mousedown'),
    mk(window.MouseEvent, 'mouseup'),
    mk(window.PointerEvent || window.MouseEvent, 'pointerup'),
    mk(window.MouseEvent, 'click'),
  ].filter(Boolean);

  for (const ev of events) {
    try { el.dispatchEvent(ev); } catch {}
  }

  // Native click as last step
  try { el.click?.(); } catch {}
}

async function runSlashCommand(cmd) {
  const command = (cmd ?? '').toString().trim();
  if (!command) return false;

  // 1) Try exposed helpers (varies by build / extensions)
  try {
    const ctx = SillyTavern?.getContext?.();
    const fn =
      ctx?.executeSlashCommands ||
      ctx?.runSlashCommands ||
      ctx?.executeCommands ||
      window?.executeSlashCommands ||
      window?.runSlashCommands;

    if (typeof fn === 'function') {
      const r = fn(command);
      if (r && typeof r.then === 'function') await r;
      return true;
    }
  } catch {}

  // 2) Fallback: inject into the main textarea and "send"
  const ta = document.getElementById('send_textarea') || document.querySelector('textarea#send_textarea');
  if (!ta) return false;

  const prev = ta.value;
  try {
    ta.focus?.();
    ta.value = command;
    ta.dispatchEvent(new Event('input', { bubbles: true }));

    if (typeof window.sendTextareaMessage === 'function') {
      window.sendTextareaMessage();
    } else {
      const sendBtn = document.querySelector('#send_but, #send_button, button#send, button[title="Send"], button[title="Enviar"]');
      if (sendBtn) {
        sendBtn.click();
      } else {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      }
    }
  } catch {}

  // Restore user draft if it got cleared
  try {
    setTimeout(() => {
      try {
        if (prev && ta && !ta.value) {
          ta.value = prev;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } catch {}
    }, 0);
  } catch {}

  return true;
}

function getStDocument() {
  // Some ST builds can render extension UI inside an iframe.
  // The Backgrounds drawer is owned by the main ST document.
  try {
    if (window.top && window.top.document) return window.top.document;
  } catch {}
  try {
    if (window.parent && window.parent.document) return window.parent.document;
  } catch {}
  return document;
}

function getBgRoots(stDoc = document) {
  const roots = [];
  const rootSelectors = [
    // Common containers / dialogs across versions
    '#Backgrounds', '#backgrounds', '#backgrounds_grid', '#background_gallery', '#bg_gallery',
    '#background_menu', '#bg_menu', '#bg_menu_content', '#bg_menu_panel',
    '#background_select', '#background_select_list', '#backgroundSelect',
    '#bg_picker', '#bgPicker', '#backgroundPicker',
    '.backgrounds', '.backgrounds-grid', '.backgrounds_grid',
    '.bg-grid', '.bg_grid', '.bg-gallery', '.bg_gallery', '.bg-picker', '.bg_picker',
    '.drawer-content', '.drawer', '.popup', '.modal',

// Extra containers (newer layouts)
'#background_settings', '#bg_settings', '#backgroundSettings', '#bgSettings',
'#background_list', '#backgrounds_list', '#bg_list', '#bgList',
'.background-list', '.backgrounds-list', '.bg-list', '.bg_list',
'#rightNavDrawer', '#leftNavDrawer', '#rightDrawer', '#leftDrawer',
'.drawer-body', '.drawer_body', '.drawerBody',
'#bgModal', '#backgroundModal', '.bg-modal', '.background-modal',
  ];
  for (const sel of rootSelectors) {
    try {
      const el = stDoc.querySelector(sel);
      if (el) roots.push(el);
    } catch {}
  }
  return roots;
}

async function ensureBgPickerOpen() {
  const stDoc = getStDocument();
  if (!stDoc) return false;

  const drawer = stDoc.querySelector('#Backgrounds');
  const toggle = stDoc.querySelector('#backgrounds-drawer-toggle');

  const isOpen = () => {
    try { return !!drawer?.classList?.contains('openDrawer'); } catch { return false; }
  };

  // If we don't have the modern drawer/toggle, we can't reliably open it.
  if (!drawer || !toggle) return true;

  // Force-open if closed. (Visibility checks are unreliable because the drawer can be off-canvas.)
  if (!isOpen()) {
    try { dispatchClickSequence(toggle); } catch {}
    // Wait for the openDrawer class to appear (animated).
    for (let i = 0; i < 20 && !isOpen(); i++) {
      await delay(80);
    }
  }

  // Give SillyTavern time to lazily render tiles after opening.
  const menu = stDoc.querySelector('#bg_menu_content');
  for (let i = 0; i < 30; i++) {
    try {
      if (menu?.querySelector?.('.bg_example[bgfile]')) break;
    } catch {}
    await delay(80);
  }

  return isOpen();
}

function findBgTileByName(normName) {
  const stDoc = getStDocument();
  const roots = getBgRoots(stDoc).filter(isVisible);
  if (roots.length === 0) roots.push(stDoc);

  const tileSelectors = [
    // SillyTavern background tiles
    '.bg_example',
    '[data-background-name]', '[data-bg-name]', '[data-bg]', '[data-filename]', '[data-file]',
    '.bg_thumb', '.bg-thumb', '.bg_item', '.bg-item', '.bg_grid_item', '.bg-grid-item',
    '.bg_list_item', '.bg-list-item', '.background-thumb', '.background_item', '.background-item',
    '.bg-card', '.bgCard', '.bg-entry', '.bg_entry', '.bg-choice', '.bg_choice',
    '[role="button"]', 'button', 'a', 'img'
  ];

  let best = null;

  for (const root of roots) {
    const candidates = [];
    for (const sel of tileSelectors) {
      try { candidates.push(...root.querySelectorAll(sel)); } catch {}
    }

    for (const el of candidates) {
      const text = normalizeToken(
        el.getAttribute?.('data-background-name')
        || el.getAttribute?.('data-bg-name')
        || el.getAttribute?.('data-bg')
        || el.getAttribute?.('data-filename')
        || el.getAttribute?.('data-file')
        || el.getAttribute?.('title')
        || el.getAttribute?.('alt')
        || el.textContent
      );
      if (!text) continue;
      if (text === normName || text.includes(normName) || normName.includes(text)) {
        best = el;
        break;
      }
    }
    if (best) break;
  }

  if (!best) return null;

  const tile = best.closest?.(
    '[data-background-name],[data-bg-name],[data-bg],[data-filename],[data-file],.bg_thumb,.bg-thumb,.bg_item,.bg-item,.bg_grid_item,.bg-grid-item,.bg_list_item,.bg-list-item,.background-thumb,.background_item,.background-item,.bg-card,.bgCard,.bg-entry,.bg_entry,.bg-choice,.bg_choice,[role="button"],button,a'
  ) ?? best;

  return tile;
}

function tryExtractFilename(tile) {
  if (!tile) return '';

  // SillyTavern background tiles keep the original file name in this attribute
  try {
    const bgfile = (tile.getAttribute?.('bgfile') || '').toString().trim();
    if (bgfile) return bgfile;
  } catch {}

  const attrs = [
    'data-filename', 'data-file', 'data-bg', 'data-src', 'href', 'title', 'alt'
  ];
  for (const a of attrs) {
    try {
      const v = tile.getAttribute?.(a);
      if (v && /\.[a-z0-9]{3,4}$/i.test(v.trim())) return v.trim();
    } catch {}
  }
  // Look for an <img src=".../name.ext">
  try {
    const img = tile.querySelector?.('img');
    const src = img?.getAttribute?.('src') || '';
    const m = src.match(/([^\/?#]+)\.(png|jpg|jpeg|webp|gif)(?:[?#].*)?$/i);
    if (m?.[0]) return m[0];
  } catch {}
  // Look in visible text for name.ext
  try {
    const t = (tile.textContent || '').toString();
    const m = t.match(/([^\s\/\\]+)\.(png|jpg|jpeg|webp|gif)/i);
    if (m?.[0]) return m[0];
  } catch {}
  return '';
}

async function setBackgroundByName(backgroundName) {
  const raw = (backgroundName ?? '').toString().trim();
  const norm = normalizeToken(raw);
  if (!norm) return false;

  // 1) Try slash command (works even if picker is closed). We still continue to DOM-click,
  // because /bg may expect filename and some users will input label.
  try { await runSlashCommand(`/bg ${raw}`); } catch {}

  // 2) Open picker (if needed) and click the tile that matches name/label/filename
  try { await ensureBgPickerOpen(); } catch {}

  const tile = findBgTileByName(norm);
  if (tile) {
    // Some builds use radio/checkbox inputs.
    try {
      const inp = tile.querySelector?.('input[type="radio"], input[type="checkbox"]');
      if (inp) {
        inp.checked = true;
        inp.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } catch {}

    // Click image then tile (some handlers are bound on different nodes)
    try {
      const img = tile.querySelector?.('img');
      if (img) dispatchClickSequence(img);
    } catch {}
    dispatchClickSequence(tile);

    // Also try a couple ancestors (event delegation differences)
    try {
      let p = tile.parentElement;
      for (let i = 0; i < 3 && p; i++) { dispatchClickSequence(p); p = p.parentElement; }
    } catch {}

    // If we can extract a filename, also attempt /bg <filename> (more reliable on some builds)
    const file = tryExtractFilename(tile);
    if (file && file !== raw) {
      try { await runSlashCommand(`/bg ${file}`); } catch {}
    }

    return true;
  }

  // 3) As a fallback, if user provided a label without extension, try common extensions via /bg
  if (!raw.includes('.')) {
    const exts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
    for (const ext of exts) {
      try { await runSlashCommand(`/bg ${raw}${ext}`); } catch {}
    }
  }

  console.warn('[SFX Triggers] Background not found:', backgroundName);
  return false;
}

function setBackgroundByUrl(url) {
  const clean = (url ?? '').toString().trim();
  if (!clean) return false;

  // Prefer SillyTavern's native background container when present.
  const stBgHost =
    document.getElementById('bg1') ||
    document.getElementById('bg2') ||
    document.querySelector('.background') ||
    null;

  if (stBgHost) {
    stBgHost.style.backgroundRepeat = 'no-repeat';
    stBgHost.style.backgroundPosition = 'center center';
    stBgHost.style.backgroundSize = 'cover';
    stBgHost.style.backgroundImage = `url("${clean.replace(/\"/g, '%22')}")`;
    return true;
  }

  // Fallback: dedicated background layer.
  let layer = document.getElementById('dop-bg-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'dop-bg-layer';
    layer.style.position = 'fixed';
    layer.style.inset = '0';
    layer.style.backgroundRepeat = 'no-repeat';
    layer.style.backgroundPosition = 'center center';
    layer.style.backgroundSize = 'cover';
    // z-index 0 tends to work better across ST themes/layouts.
    layer.style.zIndex = '0';
    layer.style.pointerEvents = 'none';
    document.body.appendChild(layer);
  }

  layer.style.backgroundImage = `url("${clean.replace(/\"/g, '%22')}")`;
  return true;
}

// -------------------------
// Scene overlays (alpha layer behind/front of sprite)
// -------------------------

function getOverlayUrlByLabel(label) {
  // Overlays are sourced from the same background index.
  return getBgUrlByLabel(label);
}

function findExpressionEl() {
  const selectors = [
    '#dop-sprite-media',
    '#dop-sprite-holder',
    '#expression-image',
    '#expression_image',
    '#expression-holder img',
    '#expression_holder img',
    'img#expression',
    'img.expression',
    '[data-expression]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function readZIndex(el) {
  if (!el) return NaN;
  try {
    const zi = window.getComputedStyle(el).zIndex;
    const n = parseInt(zi, 10);
    return Number.isFinite(n) ? n : NaN;
  } catch {
    return NaN;
  }
}

function ensureOverlayLayer(which) {
  const id = which === 'front' ? 'dop-overlay-front' : 'dop-overlay-back';
  let layer = document.getElementById(id);
  if (!layer) {
    layer = document.createElement('div');
    layer.id = id;
    layer.style.position = 'fixed';
    layer.style.inset = '0';
    layer.style.backgroundRepeat = 'no-repeat';
    layer.style.backgroundPosition = 'center center';
    layer.style.backgroundSize = 'cover';
    layer.style.pointerEvents = 'none';
    layer.style.display = 'none';
    document.body.appendChild(layer);
  }
  return layer;
}

function syncOverlayZ() {
  const back = ensureOverlayLayer('back');
  const front = ensureOverlayLayer('front');

  // Best-effort: place relative to the expression element's z-index.
  // If it can't be determined, fallback to a safe ordering.
  const expr = findExpressionEl();
  let z = readZIndex(expr);

  if (!Number.isFinite(z)) {
    // Some themes set z-index on a parent container.
    try {
      let p = expr?.parentElement;
      for (let i = 0; i < 4 && p; i++) {
        z = readZIndex(p);
        if (Number.isFinite(z)) break;
        p = p.parentElement;
      }
    } catch {}
  }

  if (!Number.isFinite(z)) {
    // Fallback (works on most ST layouts): BG is 0-ish, expressions are above.
    z = 10;
  }

  back.style.zIndex = String(Math.max(0, z - 1));
  front.style.zIndex = String(Math.max(0, z + 1));
}

function clearSceneOverlays() {
  const back = document.getElementById('dop-overlay-back');
  const front = document.getElementById('dop-overlay-front');
  if (back) {
    back.style.backgroundImage = '';
    back.style.display = 'none';
  }
  if (front) {
    front.style.backgroundImage = '';
    front.style.display = 'none';
  }
}

function applySceneOverlay(overlayUrl, placement) {
  const place = (placement ?? 'none').toString();
  if (!overlayUrl || place === 'none') {
    clearSceneOverlays();
    return;
  }

  syncOverlayZ();

  if (place === 'back') {
    const back = ensureOverlayLayer('back');
    back.style.backgroundImage = `url("${overlayUrl.replace(/\"/g, '%22')}")`;
    back.style.display = 'block';
    // Ensure front is cleared
    const front = ensureOverlayLayer('front');
    front.style.backgroundImage = '';
    front.style.display = 'none';
    return;
  }

  if (place === 'front') {
    const front = ensureOverlayLayer('front');
    front.style.backgroundImage = `url("${overlayUrl.replace(/\"/g, '%22')}")`;
    front.style.display = 'block';
    const back = ensureOverlayLayer('back');
    back.style.backgroundImage = '';
    back.style.display = 'none';
    return;
  }

  // Unknown placement: clear
  clearSceneOverlays();
}

// -------------------------
// Custom Sprite Layer (independent from ST Character Expressions)
// -------------------------

let lastAppliedCustomSpriteUrl = '';
let spriteIdleReturnTimer = null;

function ensureCustomSpriteHolder() {
  let wrapper = document.getElementById('dop-sprite-wrapper');
  if (!wrapper) {
    wrapper = document.createElement('div');
    wrapper.id = 'dop-sprite-wrapper';
    wrapper.style.position = 'fixed';
    wrapper.style.inset = '0';
    wrapper.style.pointerEvents = 'none';
    wrapper.style.zIndex = '11'; // between overlays
    document.body.appendChild(wrapper);
  }

  let holder = document.getElementById('dop-sprite-holder');
  if (!holder) {
    holder = document.createElement('div');
    holder.id = 'dop-sprite-holder';
    // Reuse ST draggable visual style if available
    holder.className = 'expression-holder';
    holder.style.position = 'absolute';
    holder.style.inset = 'auto 0 0 300px';
    holder.style.margin = 'unset';
    holder.style.width = '240px';
    holder.style.height = '480px';
    holder.style.minWidth = '100px';
    holder.style.minHeight = '100px';
    holder.style.resize = 'both';
    holder.style.overflow = 'hidden';
    holder.style.pointerEvents = 'auto';

    const header = document.createElement('div');
    header.id = 'dop-sprite-holderheader';
    header.className = 'fa-solid fa-grip drag-grabber';
    header.style.cursor = 'move';
    header.style.userSelect = 'none';
    // Make the grabber reliably clickable (ST styles are often scoped to #expression-holderheader)
    header.style.display = 'block';
    header.style.width = '100%';
    header.style.height = '22px';
    header.style.lineHeight = '22px';
    header.style.boxSizing = 'border-box';
    header.style.padding = '0 8px';
    header.style.background = 'rgba(0,0,0,0.35)';
    header.style.borderBottom = '1px solid rgba(255,255,255,0.08)';

    const media = document.createElement('div');
    media.id = 'dop-sprite-media';
    media.style.width = '100%';
    media.style.height = '100%';
    // Account for the header height so the media doesn't sit under the grabber.
    media.style.height = 'calc(100% - 22px)';
    media.style.marginTop = '22px';
    media.style.display = 'flex';
    media.style.alignItems = 'center';
    media.style.justifyContent = 'center';

    holder.appendChild(header);
    holder.appendChild(media);
    wrapper.appendChild(holder);

    // Drag behavior (pointer events; mouse + touch; reliable on any theme)
try {
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  let dragging = false;
  let startX = 0, startY = 0;
  let startLeft = 0, startTop = 0;

  const begin = (clientX, clientY) => {
    const r = holder.getBoundingClientRect();
    startX = clientX;
    startY = clientY;
    // If left/top aren't set yet, derive them from the current rect.
    startLeft = Number.isFinite(parseFloat(holder.style.left)) ? parseFloat(holder.style.left) : r.left;
    startTop  = Number.isFinite(parseFloat(holder.style.top))  ? parseFloat(holder.style.top)  : r.top;
    // Switch to left/top positioning for dragging.
    holder.style.inset = 'auto';
    holder.style.right = 'auto';
    holder.style.bottom = 'auto';
    holder.style.left = `${startLeft}px`;
    holder.style.top = `${startTop}px`;
  };

  header.addEventListener('pointerdown', (ev) => {
    // Only primary button for mouse; allow touch/pen.
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    dragging = true;
    begin(ev.clientX, ev.clientY);
    header.setPointerCapture?.(ev.pointerId);
    ev.preventDefault();
  });

  header.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const dx = ev.clientX - startX;
    const dy = ev.clientY - startY;
    const newLeft = startLeft + dx;
    const newTop  = startTop + dy;

    // Keep within viewport with a small margin.
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const r = holder.getBoundingClientRect();
    const w = r.width || 0;
    const h = r.height || 0;
    const margin = 6;

    holder.style.left = `${clamp(newLeft, margin, Math.max(margin, vw - w - margin))}px`;
    holder.style.top  = `${clamp(newTop,  margin, Math.max(margin, vh - h - margin))}px`;
    ev.preventDefault();
  });

  const end = (ev) => {
    if (!dragging) return;
    dragging = false;
    try { header.releasePointerCapture?.(ev.pointerId); } catch {}
  };

  header.addEventListener('pointerup', end);
  header.addEventListener('pointercancel', end);
} catch {}
  }

  return holder;
}

function clearCustomSpriteLayer() {
  const media = document.getElementById('dop-sprite-media');
  if (!media) return;
  media.innerHTML = '';
}

function applyCustomSprite(url) {
  if (!url) return;
  ensureCustomSpriteHolder();
  applyCustomSpriteMedia(url);
  // Track last applied so timers (idle return) can avoid overriding newer sprites.
  lastAppliedCustomSpriteUrl = (url ?? '').toString();
  // overlays should re-sync around this sprite layer
  syncOverlayZ();
}

function applyCustomSpriteMedia(url) {
  const holder = ensureCustomSpriteHolder();
  const media = document.getElementById('dop-sprite-media');
  if (!media) return;
  media.innerHTML = '';

  const u = (url ?? '').toString();
  const lower = u.toLowerCase();
  const isVideo = lower.endsWith('.webm') || lower.endsWith('.mp4') || lower.endsWith('.mov');
  if (isVideo) {
    const v = document.createElement('video');
    v.src = u;
    v.autoplay = true;
    v.loop = true;
    v.muted = true;
    v.playsInline = true;
    v.style.maxWidth = '100%';
    v.style.maxHeight = '100%';
    v.style.objectFit = 'contain';
    v.style.pointerEvents = 'none';
    media.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = u;
    img.style.maxWidth = '100%';
    img.style.maxHeight = '100%';
    img.style.objectFit = 'contain';
    img.style.pointerEvents = 'none';
    media.appendChild(img);
  }

  // Keep z on holder predictable
  try { holder.style.zIndex = '11'; } catch {}
}

// --- Sprite location presets (saved per Background item) ---
function getCustomSpriteRect() {
  const holder = document.getElementById('dop-sprite-holder');
  if (!holder) return null;
  const r = holder.getBoundingClientRect();
  if (!r) return null;
  if (![r.left, r.top, r.width, r.height].every(n => Number.isFinite(n))) return null;
  return {
    left: Math.round(r.left),
    top: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  };
}

function applyCustomSpriteRect(loc) {
  if (!loc) return false;
  const holder = ensureCustomSpriteHolder();
  if (!holder) return false;
  const left = safeInt(loc.left, null);
  const top = safeInt(loc.top, null);
  const width = safeInt(loc.width, null);
  const height = safeInt(loc.height, null);
  if (left === null || top === null || width === null || height === null) return false;

  // Use left/top for drag compatibility.
  holder.style.inset = 'auto';
  holder.style.left = `${left}px`;
  holder.style.top = `${top}px`;
  holder.style.width = `${Math.max(50, width)}px`;
  holder.style.height = `${Math.max(50, height)}px`;
  return true;
}

function findBackgroundItem(pack, bgLabel) {
  const items = Array.isArray(pack?.items) ? pack.items : [];
  return items.find(i => (i?.backgroundLabel ?? '').toString() === bgLabel) || null;
}

function applySavedSpriteLocationForBackground(pack, bgLabel) {
  try {
    const it = findBackgroundItem(pack, bgLabel);
    const loc = it?.spriteLoc;
    if (loc) return applyCustomSpriteRect(loc);
  } catch {}
  return false;
}

async function runBackgroundTriggers(hit) {
  // NEW: Background Packs
  // hit = { pack, packId, backgroundLabel }
  const settings = getSettings();
  if (!settings.playBackgroundTriggers) return;
  if (!hit || !hit.packId || !hit.backgroundLabel) return;

  const p = hit.pack || settings.backgroundPacks?.find(x => x?.id === hit.packId);
  const cd = safeInt(p?.cooldownMs, 1500);
  const gcd = safeInt(settings.backgroundGlobalCooldownMs, 250);
  if (!isBgCooldownReady(hit.packId, cd, gcd)) return;

  const ok = hit.backgroundUrl
    ? setBackgroundByUrl(hit.backgroundUrl)
    : await setBackgroundByName(hit.backgroundLabel);
  if (ok) {
    // Apply/clear overlay (if configured)
    const overlayUrl = (hit.overlayUrl ?? '').toString().trim();
    const placement = (hit.overlayPlacement ?? 'none').toString();
    if (overlayUrl && placement && placement !== 'none') applySceneOverlay(overlayUrl, placement);
    else clearSceneOverlays();

    // Apply saved sprite location for this background (if any)
    applySavedSpriteLocationForBackground(p, hit.backgroundLabel);

    markBgChanged(hit.packId);
  }
}

async function runSpritePackTriggers(hit) {
  const settings = getSettings();
  if (!settings.playSpritePackTriggers) return;
  if (!hit || !hit.packId || !hit.spriteUrl) return;

  const p = hit.pack || settings.spritePacks?.find(x => x?.id === hit.packId);
  const cd = safeInt(p?.cooldownMs, 400);
  const gcd = safeInt(settings.spritePackGlobalCooldownMs, 250);
  if (!isSpritePackCooldownReady(hit.packId, cd, gcd)) return;

  try {
    applyCustomSprite(hit.spriteUrl);
    markSpritePackChanged(hit.packId);
    spriteChangedThisMessage = true;

    // Optional: return to an idle sprite after a delay.
    // This makes action/pose sprites feel temporary without needing a dedicated state machine.
    try {
      if (spriteIdleReturnTimer) {
        clearTimeout(spriteIdleReturnTimer);
        spriteIdleReturnTimer = null;
      }
      const idleLabel = (hit.idleSpriteLabel ?? '').toString().trim();
      const ms = safeInt(hit.returnToIdleMs, 0);
      if (idleLabel && ms > 0) {
        const idleUrl = getSpriteUrlByLabel(idleLabel) || '';
        const fromUrl = (hit.spriteUrl ?? '').toString();
        if (idleUrl) {
          spriteIdleReturnTimer = setTimeout(() => {
            // Only apply if nothing else replaced the sprite since this trigger.
            if (lastAppliedCustomSpriteUrl === fromUrl) {
              applyCustomSprite(idleUrl);
            }
          }, ms);
        }
      }
    } catch {}
  } catch (e) {
    console.warn('[SFX Triggers] sprite pack trigger failed', e);
  }
}

// Realtime

// Realtime (streaming) scanning state
let streamObserver = null;
let expressionObserver = null;
let expressionDebounceTimer = null;
let lastSpriteToken = '';

let streamDebounceTimer = null;
let lastStreamMsgKey = '';
let lastStreamCounts = new Map(); // triggerId -> count in current message
let playedThisMessage = 0;
let bgChangedThisMessage = false;
let spriteChangedThisMessage = false;
let ttsPrefetchMsgKey = '';
let ttsPrefetchCache = new Map(); // key -> Promise<Blob> (prefetch during streaming)
let didPrimeExisting = false; // prevents playing old triggers on initial page load

function enqueuePlay(fn) {
  enqueueAudioTask(fn, 'sfx');
}

function resolveAudioUrl(source) {
  if (!source) return '';
  if (source.audioDataUrl) return source.audioDataUrl;

  const src = (source.src ?? '').toString().trim();
  if (!src) return '';

  // Allow absolute URLs too
  try {
    // If src is absolute, URL() returns it. If relative, it resolves from extension root.
    return new URL(src, import.meta.url).toString();
  } catch {
    return src;
  }
}

async function tryUnlockAudio() {
  if (audioUnlocked) return true;
  // Attempt silent play to unlock audio policies
  try {
    const a = new Audio();
    a.volume = 0.0;
    a.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA='; // tiny silence
    await a.play();
    a.pause();
    audioUnlocked = true;
    return true;
  } catch {
    return false;
  }
}

function stopEmotionLoop() {
  try {
    if (emotionLoopAudio) {
      emotionLoopAudio.pause();
      emotionLoopAudio.src = '';
      emotionLoopAudio = null;
    }
  } catch {}
  emotionLoopTriggerId = '';
}

async function startEmotionLoop(trigger) {
  if (!trigger) return;
  // If already looping same trigger, keep it
  if (emotionLoopAudio && emotionLoopTriggerId === trigger.id && !emotionLoopAudio.paused) return;

  // Replace any existing loop
  stopEmotionLoop();

  const settings = getSettings();
  if (!settings.enabled || !settings.playEmotionSounds) return;

  const src = pickAudioSource(trigger, settings);
  if (!src) return;

  try { await tryUnlockAudio(); } catch {}

  try {
    const a = new Audio();
    a.loop = true;
    a.volume = clamp01(trigger.volume ?? 1);
    a.src = resolveAudioUrl(src);
    emotionLoopAudio = a;
    emotionLoopTriggerId = trigger.id;
    await a.play();
  } catch (err) {
    // Autoplay restrictions or missing file
    console.warn('[SFX Triggers] Failed to start emotion loop', err);
    stopEmotionLoop();
  }
}

// Multi-sound support (comma-separated `src` list)
const shuffleState = new Map(); // triggerId -> { order: number[], idx: number }

// Background multi-name cycling state
const bgShuffleState = new Map(); // triggerId -> { order: number[], idx: number }

function buildBackgroundNames(trigger) {
  const raw = (trigger.backgroundName ?? '').toString().trim();
  if (!raw) return [];
  return raw.split(/,/g).map(s => s.trim()).filter(Boolean);
}

function pickBackgroundName(trigger) {
  const settings = getSettings();
  const names = buildBackgroundNames(trigger);
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];

  const modeRaw = (settings.backgroundMultiMode ?? 'random').toString();
  const mode = (modeRaw === 'shuffle-cycle') ? 'shuffle' : modeRaw;

  if (mode === 'shuffle') {
    const st = bgShuffleState.get(trigger.id) ?? { order: [], idx: 0 };
    if (st.order.length !== names.length) {
      st.order = [...Array(names.length).keys()];
      for (let i = st.order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [st.order[i], st.order[j]] = [st.order[j], st.order[i]];
      }
      st.idx = 0;
    }
    const pick = names[st.order[st.idx] ?? 0] ?? names[0];
    st.idx = (st.idx + 1) % st.order.length;
    bgShuffleState.set(trigger.id, st);
    return pick;
  }

  return names[Math.floor(Math.random() * names.length)];
}

// --------------------------
// Sound packs (folder-based sources)
// --------------------------
let bundledSoundPacks = null; // loaded from ./sounds/packs.json

async function loadBundledSoundPacks() {
  if (bundledSoundPacks) return bundledSoundPacks;
  try {
    const url = new URL('./sounds/packs.json', import.meta.url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    bundledSoundPacks = j;
    return bundledSoundPacks;
  } catch (e) {
    console.warn('[SFX Triggers] Failed to load bundled sounds/packs.json', e);
    bundledSoundPacks = { packs: {} };
    return bundledSoundPacks;
  }
}

function getSoundPackIndexMerged() {
  const s = getSettings();
  const userPacks = s.soundPacksIndex?.packs || {};
  const bundledPacks = bundledSoundPacks?.packs || {};

  // User packs win over bundled packs
  return {
    ...bundledPacks,
    ...userPacks,
  };
}

function getSoundPackNames() {
  const packs = getSoundPackIndexMerged();
  const names = Object.keys(packs || {});
  // Keep root at top, then alphabetical
  const rest = names.filter(n => n !== SOUND_PACK_ROOT).sort((a, b) => a.localeCompare(b));
  return names.includes(SOUND_PACK_ROOT) ? [SOUND_PACK_ROOT, ...rest] : rest;
}

function getSoundPackFiles(packName) {
  if (!packName || packName === SOUND_PACK_CUSTOM) return [];
  const packs = getSoundPackIndexMerged();
  const files = packs?.[packName];
  return Array.isArray(files) ? files : [];
}

function updateSoundPacksStatus(root) {
  const el = root.querySelector('#sfxtrig_packs_status');
  if (!el) return;
  const s = getSettings();
  const userCount = Object.keys(s.soundPacksIndex?.packs || {}).length;
  const bundledCount = Object.keys(bundledSoundPacks?.packs || {}).length;
  const activeCount = Object.keys(getSoundPackIndexMerged() || {}).length;
  const ts = s.soundPacksIndex?.lastUpdated ? new Date(s.soundPacksIndex.lastUpdated).toLocaleString() : '';
  const tail = ts ? ` · last scan: ${ts}` : '';
  el.textContent = `Packs: ${activeCount} (bundled: ${bundledCount}, user: ${userCount})${tail}`;
}

function renderSoundPackOptions(selected) {
  const sel = (selected || '').toString();
  const names = getSoundPackNames();
  const opts = [];
  opts.push(`<option value="${SOUND_PACK_CUSTOM}" ${sel === SOUND_PACK_CUSTOM ? 'selected' : ''}>Custom (manual list)</option>`);
  for (const name of names) {
    const label = (name === SOUND_PACK_ROOT) ? '(root) sounds/' : name;
    opts.push(`<option value="${escapeHtml(name)}" ${sel === name ? 'selected' : ''}>${escapeHtml(label)}</option>`);
  }
  return opts.join('');
}

async function scanSoundsFolderWithPicker() {
  if (!('showDirectoryPicker' in window)) {
    alert('Your browser does not support folder picking (showDirectoryPicker). Use Reload bundled packs instead.');
    return null;
  }
  try {
    // User should pick the "sounds" folder inside the extension.
    const dir = await window.showDirectoryPicker({ id: 'sfxtrig-sounds', mode: 'read' });
    const packs = {};

    // Root files
    packs[SOUND_PACK_ROOT] = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file') {
        const lower = name.toLowerCase();
        if (/(\.mp3|\.wav|\.ogg|\.m4a|\.flac|\.webm)$/i.test(lower)) {
          packs[SOUND_PACK_ROOT].push(`sounds/${name}`);
        }
      }
    }

    // Subfolders = packs
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind !== 'directory') continue;
      const files = [];
      for await (const [fname, fhandle] of handle.entries()) {
        if (fhandle.kind !== 'file') continue;
        const lower = fname.toLowerCase();
        if (/(\.mp3|\.wav|\.ogg|\.m4a|\.flac|\.webm)$/i.test(lower)) {
          files.push(`sounds/${name}/${fname}`);
        }
      }
      files.sort((a, b) => a.localeCompare(b));
      packs[name] = files;
    }

    packs[SOUND_PACK_ROOT].sort((a, b) => a.localeCompare(b));

    const s = getSettings();
    s.soundPacksIndex.packs = packs;
    s.soundPacksIndex.lastUpdated = Date.now();
    saveSettings();
    return packs;
  } catch (e) {
    if (e?.name === 'AbortError') return null;
    console.warn('[SFX Triggers] scanSoundsFolderWithPicker failed', e);
    alert('Failed to scan folder. See console for details.');
    return null;
  }
}

async function scanExtensionBackgroundsWithPicker(root) {
  if (!('showDirectoryPicker' in window)) {
    alert('Your browser does not support folder picking (showDirectoryPicker).');
    return null;
  }

  const isBgFile = (filename) => /(\.png|\.jpg|\.jpeg|\.gif|\.webp|\.bmp|\.svg|\.mp4|\.webm|\.mov)$/i.test((filename ?? '').toString());

  try {
    // Pick the extension's "backgrounds" folder (recommended: SillyTavern/data/extensions/dop-tirano-suite/backgrounds)
    const dir = await window.showDirectoryPicker({ id: 'sfxtrig-backgrounds', mode: 'read' });

    /** @type {{label:string, filename:string, thumb:string, pack:string}[]} */
    const backgrounds = [];

    // Collect subdirectories as packs + optional root files.
    /** @type {Map<string, string[]>} */
    const packFiles = new Map(); // packName -> [relativeFilename]
    const rootPackName = '(root)';
    packFiles.set(rootPackName, []);

    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file') {
        if (!isBgFile(name)) continue;
        packFiles.get(rootPackName).push(name);
        continue;
      }

      if (handle.kind === 'directory') {
        const packName = name;
        if (!packFiles.has(packName)) packFiles.set(packName, []);

        for await (const [fname, fhandle] of handle.entries()) {
          if (fhandle.kind !== 'file') continue;
          if (!isBgFile(fname)) continue;
          packFiles.get(packName).push(fname);
        }
      }
    }

    // Build flattened index
    for (const [packName, files] of packFiles.entries()) {
      files.sort((a, b) => a.localeCompare(b));
      for (const fileName of files) {
        const rel = packName === rootPackName
          ? `${dir.name}/${fileName}`
          : `${dir.name}/${packName}/${fileName}`;
        const label = packName === rootPackName ? `${rootPackName}/${fileName}` : `${packName}/${fileName}`;
        // URL-safe path for spaces & non-ascii folder names (e.g. "Baño")
        const urlRel = rel
          .split('/')
          .map(seg => encodeURIComponent(seg))
          .join('/');
        const url = new URL(urlRel, import.meta.url).href;
        backgrounds.push({ label, filename: rel, thumb: url, pack: packName });
      }
    }
    backgrounds.sort((a, b) => a.label.localeCompare(b.label));

    const s = getSettings();
    s.backgroundIndex = s.backgroundIndex ?? { backgrounds: [], lastUpdated: 0, source: '' };
    s.backgroundIndex.backgrounds = backgrounds;
    s.backgroundIndex.lastUpdated = Date.now();
    s.backgroundIndex.source = `picker:${dir.name}`;

    // Auto-create / update Background Packs based on folder structure.
    // Each subfolder becomes a pack (plus an optional (root) pack if it contains files).
    s.backgroundPacks = Array.isArray(s.backgroundPacks) ? s.backgroundPacks : [];

    const ensurePack = (title) => {
      let pack = s.backgroundPacks.find(p => (p.title ?? '').toString() === title);
      if (!pack) {
        pack = {
          id: `bg_${(crypto?.randomUUID ? crypto.randomUUID() : uid())}`,
          title,
          active: true,
          keywords: [],
          requireBgKey: false,
          mode: 'random',
          items: [],
          __auto: true,
        };
        s.backgroundPacks.push(pack);
      }
      return pack;
    };

    for (const [packName, files] of packFiles.entries()) {
      if (files.length === 0) continue;
      const pack = ensurePack(packName);

      // Preserve existing per-item keys when refreshing.
      const prev = new Map((pack.items ?? []).map(it => [
        it.backgroundLabel,
        {
          key: (it?.key ?? ''),
          overlayLabel: (it?.overlayLabel ?? ''),
          overlayPlacement: (it?.overlayPlacement ?? 'none'),
        }
      ]));
      pack.items = files.map(fn => {
        const label = packName === rootPackName ? `${rootPackName}/${fn}` : `${packName}/${fn}`;
        const keep = prev.get(label) || {};
        return {
          backgroundLabel: label,
          key: keep.key ?? '',
          overlayLabel: keep.overlayLabel ?? '',
          overlayPlacement: keep.overlayPlacement ?? 'none',
          enabled: true,
        };
      });
    }

    saveSettings();

    // Sanity check: if the folder is not actually served, the first URL will 404.
    if (backgrounds[0]) {
      try {
        const res = await fetch(backgrounds[0].thumb, { method: 'HEAD' });
        if (!res.ok) {
          console.warn('[SFX Triggers] BG scan: first asset not reachable', res.status, backgrounds[0].thumb);
          alert('Scanned BGs, but the chosen folder does not seem to be served by SillyTavern.\nPick the dop-tirano-suite/backgrounds folder inside SillyTavern/data/extensions.');
        }
      } catch (_) {}
    }

    if (root) renderUI(root);
    return backgrounds;
  } catch (e) {
    if (e?.name === 'AbortError') return null;
    console.warn('[SFX Triggers] scanExtensionBackgroundsWithPicker failed', e);
    alert('Failed to scan BG folder. See console for details.');
    return null;
  }
}

async function scanExtensionSpritesWithPicker(root) {
  if (!('showDirectoryPicker' in window)) {
    alert('Your browser does not support folder picking (showDirectoryPicker).');
    return null;
  }

  // Note: we support static images + animated formats.
  // - webp/apng can be animated and will loop in <img>
  // - webm/mp4/mov loop in <video>
  const isSpriteFile = (filename) => /\.(png|jpg|jpeg|gif|webp|bmp|svg|apng|mp4|webm|mov)$/i.test((filename ?? "").toString());

  try {
    // Pick the extension's "Sprites" folder (recommended: SillyTavern/data/extensions/dop-tirano-suite/Sprites)
    const dir = await window.showDirectoryPicker({ id: 'sfxtrig-sprites', mode: 'read' });

    /** @type {{label:string, filename:string, thumb:string, pack:string}[]} */
    const sprites = [];

    /** @type {Map<string, string[]>} */
    const packFiles = new Map();
    const rootPackName = '(root)';
    packFiles.set(rootPackName, []);

    // Recursive scan. We group packs by the FIRST folder under the chosen root.
    // This means you can nest arbitrarily deep without losing files.
    /** @param {FileSystemDirectoryHandle} dirHandle @param {string[]} relParts */
    const walk = async (dirHandle, relParts = []) => {
      for await (const [name, handle] of dirHandle.entries()) {
        if (handle.kind === 'directory') {
          await walk(handle, [...relParts, name]);
          continue;
        }
        if (handle.kind !== 'file') continue;
        if (!isSpriteFile(name)) continue;

        // Determine pack = first-level folder, or (root) for files directly under the chosen dir.
        const packName = relParts.length ? relParts[0] : rootPackName;
        if (!packFiles.has(packName)) packFiles.set(packName, []);

        // Store the relative path INSIDE the pack so we can still resolve nested files.
        // Example: Sprites/Bedroom/Poses/idle.webp -> packName=Bedroom, stored=Poses/idle.webp
        const insidePack = relParts.length > 1 ? [...relParts.slice(1), name].join('/') : name;
        packFiles.get(packName).push(insidePack);
      }
    };

    await walk(dir, []);

    for (const [packName, files] of packFiles.entries()) {
      files.sort((a, b) => a.localeCompare(b));
      for (const fileName of files) {
        const rel = packName === rootPackName
          ? `${dir.name}/${fileName}`
          : `${dir.name}/${packName}/${fileName}`;
        // The label keeps the packName prefix and then the path inside that pack.
        const label = packName === rootPackName ? `${rootPackName}/${fileName}` : `${packName}/${fileName}`;
        const urlRel = rel.split('/').map(seg => encodeURIComponent(seg)).join('/');
        const url = new URL(urlRel, import.meta.url).href;
        sprites.push({ label, filename: rel, thumb: url, pack: packName });
      }
    }
    sprites.sort((a, b) => a.label.localeCompare(b.label));

    const s = getSettings();
    s.spriteIndex = s.spriteIndex ?? { sprites: [], lastUpdated: 0, source: '' };
    s.spriteIndex.sprites = sprites;
    s.spriteIndex.lastUpdated = Date.now();
    s.spriteIndex.source = `picker:${dir.name}`;

    // Auto-create / update Sprite Packs based on folder structure.
    s.spritePacks = Array.isArray(s.spritePacks) ? s.spritePacks : [];
    const ensurePack = (title) => {
      let pack = s.spritePacks.find(p => (p.title ?? '').toString() === title);
      if (!pack) {
        pack = {
          id: `spack_${(crypto?.randomUUID ? crypto.randomUUID() : uid())}`,
          title,
          active: true,
          keywords: [],
          requirePipes: true,
          caseSensitive: false,
          cooldownMs: 800,
          items: [],
          __auto: true,
        };
        s.spritePacks.push(pack);
      }
      return pack;
    };

    for (const [packName, files] of packFiles.entries()) {
      if (files.length === 0) continue;
      const pack = ensurePack(packName);
      const prev = new Map((pack.items ?? []).map(it => [it.spriteLabel, { keys: (it?.keys ?? ''), enabled: (it?.enabled !== false) }]));
      pack.items = files.map(fn => {
        const label = packName === rootPackName ? `${rootPackName}/${fn}` : `${packName}/${fn}`;
        const keep = prev.get(label) || {};
        return {
          spriteLabel: label,
          keys: keep.keys ?? '',
          enabled: keep.enabled !== false,
        };
      });
    }

    saveSettings();

    // Sanity: ensure the first sprite is reachable (folder must be served by ST)
    if (sprites[0]) {
      try {
        const res = await fetch(sprites[0].thumb, { method: 'HEAD' });
        if (!res.ok) {
          console.warn('[SFX Triggers] Sprite scan: first asset not reachable', res.status, sprites[0].thumb);
          alert('Scanned sprites, but the chosen folder does not seem to be served by SillyTavern.\nPick the dop-tirano-suite/Sprites folder inside SillyTavern/data/extensions.');
        }
      } catch (_) {}
    }

    if (root) renderUI(root);
    return sprites;
  } catch (e) {
    if (e?.name === 'AbortError') return null;
    console.warn('[SFX Triggers] scanExtensionSpritesWithPicker failed', e);
    alert('Failed to scan sprites folder. See console for details.');
    return null;
  }
}

function buildSources(trigger) {
  const sources = [];

  // Inline audio takes priority but can coexist
  if (trigger.audioDataUrl) sources.push({ src: '', audioDataUrl: trigger.audioDataUrl });

  // Folder-based sources (Sound Pack)
  const pack = (trigger.soundPack ?? '').toString().trim();
  if (pack && pack !== SOUND_PACK_CUSTOM) {
    const files = getSoundPackFiles(pack);
    for (const f of files) sources.push({ src: f, audioDataUrl: '' });
  }

  // Custom/manual list
  if (!pack || pack === SOUND_PACK_CUSTOM) {
    const raw = (trigger.src ?? '').toString().trim();
    if (raw) {
      // Allow comma-separated list (recommended). Example:
      // sounds/impact_1.mp3, sounds/impact_2.mp3
      const parts = raw.split(/,/g).map(x => x.trim()).filter(Boolean);
      for (const p of parts) sources.push({ src: p, audioDataUrl: '' });
    }
  }

  return sources;
}

function pickSource(trigger) {
  const settings = getSettings();
  const sources = buildSources(trigger).filter(s => s && (s.src || s.audioDataUrl));
  if (sources.length === 0) return null;
  if (sources.length === 1) return sources[0];

  const mode = (settings.multiSoundMode ?? 'random').toString();

  if (mode === 'shuffle') {
    const st = shuffleState.get(trigger.id) ?? { order: [], idx: 0 };

    if (st.order.length !== sources.length) {
      st.order = [...Array(sources.length).keys()];
      // Fisher-Yates shuffle
      for (let i = st.order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [st.order[i], st.order[j]] = [st.order[j], st.order[i]];
      }
      st.idx = 0;
    }

    const pick = sources[st.order[st.idx] ?? 0] ?? sources[0];
    st.idx = (st.idx + 1) % st.order.length;
    shuffleState.set(trigger.id, st);
    return pick;
  }

  // default: random
  return sources[Math.floor(Math.random() * sources.length)];
}

// Back-compat alias used by emotion loop code
function pickAudioSource(trigger) {
  return pickSource(trigger);
}


async function playTriggerSound(trigger) {
  const settings = getSettings();
  const source = pickSource(trigger);
  const url = resolveAudioUrl(source);
  if (!url) return;

  // Ensure audio can play (autoplay policies)
  if (!audioUnlocked) await tryUnlockAudio();

  // Respect cooldowns by WAITING (queue) instead of SKIPPING
  const now = nowMs();
  const globalCd = safeInt(settings.globalCooldownMs, 0);
  const idCd = safeInt(trigger.cooldownMs, 0);

  const globalWait = Math.max(0, (lastGlobalPlayAt + globalCd) - now);
  const idWait = Math.max(0, ((lastPlayedById.get(trigger.id) ?? 0) + idCd) - now);
  const wait = Math.max(globalWait, idWait);
  if (wait > 0) await sleepMs(wait);

  const startedAt = nowMs();
  const vol = clamp01(settings.globalVolume) * clamp01(trigger.volume);

  // Update timestamps at start so subsequent queued items can compute waits correctly
  lastPlayedById.set(trigger.id, startedAt);
  lastGlobalPlayAt = startedAt;

  // Keyword triggers can optionally repeat the SFX N times (back-to-back).
  const repeats = safeInt(trigger.repeatCount, 1);
  const times = Math.max(1, repeats);

  for (let i = 0; i < times; i++) {
    const a = new Audio(url);
    a.volume = vol;
    a.preload = 'auto';

    // Start playback and wait for it to finish so sounds play in sequence
    await a.play();

    await new Promise((resolve) => {
      const done = () => resolve();
      a.addEventListener('ended', done, { once: true });
      a.addEventListener('pause', done, { once: true }); // safety
      a.addEventListener('error', done, { once: true });
    });
  }
}

/** -------------------------
 *  Matching engine (keywords & fuzzy)
 *  ------------------------- */

let fuseIndex = null;
let fuseIndexKind = 'keyword';
let fuseIndexVersion = '';

function buildFuseIndex(kind) {
  const settings = getSettings();
  const list = (kind === 'emotion') ? settings.emotionTriggers
    : (kind === 'background') ? (settings.backgroundPacks ?? [])
    : (kind === 'sprite') ? (settings.spriteTriggers ?? [])
    : settings.triggers;

  const items = [];
  for (const trig of list) {
    if (trig && trig.active === false) continue;
    const keys = Array.isArray(trig.keywords) ? trig.keywords : [];
    for (const k of keys) {
      const nk = normalizeToken(k);
      if (!nk) continue;
      items.push({ key: nk, triggerId: trig.id });
    }
  }

  // Create a stable version key so we rebuild only when needed
  const version = JSON.stringify({
    kind,
    threshold: settings.fuzzyThreshold,
    items: items.map(x => x.key + '::' + x.triggerId),
  });

  if (fuseIndex && fuseIndexKind === kind && fuseIndexVersion === version) return;

  const { Fuse } = SillyTavern.libs ?? {};
  if (!Fuse) {
    fuseIndex = null;
    fuseIndexKind = kind;
    fuseIndexVersion = version;
    return;
  }

  fuseIndex = new Fuse(items, {
    includeScore: true,
    shouldSort: true,
    threshold: clamp01(settings.fuzzyThreshold),
    ignoreLocation: true,
    keys: ['key'],
  });

  fuseIndexKind = kind;
  fuseIndexVersion = version;
}

function getTriggerById(kind, id) {
  const settings = getSettings();
  const list = (kind === 'emotion') ? settings.emotionTriggers
    : (kind === 'background') ? (settings.backgroundPacks ?? [])
    : (kind === 'sprite') ? (settings.spriteTriggers ?? [])
    : settings.triggers;
  return list.find(t => t.id === id) ?? null;
}

function matchCandidatesToTriggers(kind, candidates) {
  const settings = getSettings();
  const list = (kind === 'emotion') ? settings.emotionTriggers
    : (kind === 'background') ? (settings.backgroundPacks ?? [])
    : (kind === 'sprite') ? (settings.spriteTriggers ?? [])
    : settings.triggers;
  const hits = [];

  // Precompute normalized keyword sets for exact matches
  const exactMap = new Map(); // keyword -> triggerId
  for (const trig of list) {
    const keys = Array.isArray(trig.keywords) ? trig.keywords : [];
    for (const k of keys) {
      const nk = normalizeToken(k);
      if (!nk) continue;
      exactMap.set(nk, trig.id);
      // Add a collapsed variant for word-like triggers (helps match gLoOoG -> glog)
      if (!isEmojiToken(nk) && nk.length >= 3) {
        const ck = collapseRepeats(nk);
        if (ck && ck !== nk && ck.length >= 3) exactMap.set(ck, trig.id);
      }
    }
  }

  const normCandidates = uniq(candidates.flatMap((c) => {
    const n = normalizeToken(c);
    if (!n) return [];
    if (isEmojiToken(n)) return [n];
    const cn = collapseRepeats(n);
    if (cn && cn !== n && cn.length >= 3) return [n, cn];
    return [n];
  }));

  // 1) Exact matches
  for (const c of normCandidates) {
    // Emojis must be exact but they may be 2 code units long (surrogates), so don't apply length rules.
    if (isEmojiToken(c)) {
      const id = exactMap.get(c);
      if (id) {
        const trig = getTriggerById(kind, id);
        if (trig && trig.active !== false) hits.push(trig);
      }
      continue;
    }

    if (c.length < 3) continue;

    const id = exactMap.get(c);
    if (id) {
      const trig = getTriggerById(kind, id);
      if (trig && trig.active !== false) hits.push(trig);
    }
  }

  // 2) Fuzzy matches (only if no exact hit for that candidate)
  if (settings.fuzzyEnabled) {
    buildFuseIndex(kind);
    if (fuseIndex) {
      for (const c of normCandidates) {
        if (isEmojiToken(c)) continue; // emojis must be exact
        if (c.length < 3) continue;
        if (exactMap.has(c)) continue; // already matched exactly

        const r = fuseIndex.search(c, { limit: 1 })?.[0];
        if (!r) continue;

        const score = (typeof r.score === 'number') ? r.score : 1;
        if (score <= clamp01(settings.fuzzyThreshold)) {
          const trig = getTriggerById(kind, r.item.triggerId);
          if (trig && trig.active !== false) hits.push(trig);
        }
      }
    }
  }

  // Keep unique trigger ids, in order
  const seen = new Set();
  return hits.filter(t => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

function escapeRegExp(s) {
  return (s ?? '').toString().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isUnifiedAudioTimelineEnabled() {
  try {
    const w = (typeof window !== 'undefined') ? window : globalThis;
    if (w.__DOP_TIRANO_UNIFIED_QUEUE__ === false) return false;
    return typeof w.dopTiranoSpeak === 'function';
  } catch {
    return false;
  }
}

function isTtsEnabled() {
  try {
    // Prefer the UI checkbox state if present (most reliable across ST builds)
    const el = document?.querySelector?.('#tts_enabled');
    if (el && typeof el.checked === 'boolean') return !!el.checked;
  } catch {}

  try {
    // Fallbacks: different SillyTavern builds expose settings differently
    const w = (typeof window !== 'undefined') ? window : globalThis;

    // Some builds attach extension_settings globally
    if (w?.extension_settings?.tts && typeof w.extension_settings.tts.enabled !== 'undefined') {
      return !!w.extension_settings.tts.enabled;
    }

    // Some builds expose it under SillyTavern.getContext().extension_settings
    const ctx = (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) ? SillyTavern.getContext() : null;
    if (ctx?.extension_settings?.tts && typeof ctx.extension_settings.tts.enabled !== 'undefined') {
      return !!ctx.extension_settings.tts.enabled;
    }
  } catch {}

  return false;
}

// When TTS is enabled and unified timeline is active, we intentionally avoid
// realtime (streaming) SFX playback. Instead, we wait for the final message and
// play everything (TTS + SFX) in a strict, deterministic order.
function shouldDeferRealtimeSfxToMessageEnd() {
  return isUnifiedAudioTimelineEnabled() && isTtsEnabled();
}

function buildTagRegex(start, end, captureInner = true) {
  const s = escapeRegExp(start ?? '|');
  const e = escapeRegExp(end ?? '|');
  const inner = captureInner ? '([^\\n]{1,80}?)' : '[^\\n]{1,80}';
  // If start=end (e.g., pipes), this is enough to keep behavior predictable.
  if (start === end) return new RegExp(`${s}${inner}${e}`, 'g');
  // Different delimiters (e.g., « » or [ ]).
  return new RegExp(`${s}${inner}${e}`, 'g');
}

function extractPipeTokens(text) {
  // If TTS adapter is enabled, we can prefetch quote segments during streaming
  // as soon as a pair of quotes closes. Playback is still deferred to the end-of-message handler.
  if (isTtsEnabled()) {
    try {
      // Ensure cache belongs to this message key (in case of DOM key changes)
      if (ttsPrefetchMsgKey !== msgKey) {
        ttsPrefetchMsgKey = msgKey;
        ttsPrefetchCache = new Map();
      }

      const { spans } = getQuoteSpans(text);
      for (const s of spans) {
        if (!s?.content) continue;
        getOrStartTtsPrefetch(s.content, msg?.name);
      }
    } catch (e) {
      console.warn('[SFX Triggers] TTS streaming prefetch failed', e);
    }
  }

  const tokens = [];
  const { tagDelimiters } = getSettings();
  const re = buildTagRegex(tagDelimiters?.start, tagDelimiters?.end, true);
  for (const m of (text ?? '').toString().matchAll(re)) {
    if (m && m[1]) tokens.push(m[1]);
  }
  return tokens;
}

function removePipeSegments(text) {
  // Replace tagged segments with spaces so non-tag scanning doesn't double-count.
  if (!text) return '';
  const { tagDelimiters } = getSettings();
  const re = buildTagRegex(tagDelimiters?.start, tagDelimiters?.end, false);
  return text.toString().replace(re, ' ');
}

function normalizeQuotes(text) {
  return (text ?? '').toString()
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

function getOrStartTtsPrefetch(text, characterName) {
  const w = (typeof window !== 'undefined') ? window : globalThis;
  if (!text) return null;
  if (typeof w.dopTiranoFetchBlob !== 'function') return null;

  const key = `${characterName || ''}::${text}`;
  const existing = ttsPrefetchCache.get(key);
  if (existing) return existing;

  const p = w.dopTiranoFetchBlob(text, characterName).catch((e) => {
    console.warn('[SFX Triggers] TTS prefetch failed', e);
    return null;
  });
  ttsPrefetchCache.set(key, p);
  return p;
}

function getQuoteSpans(text) {
  const spans = [];
  const t = normalizeQuotes(text);
  const re = /"([^\"]+)"/g;
  let m;
  while ((m = re.exec(t)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    spans.push({ start, end, content: m[1] });
  }
  return { normalized: t, spans };
}

function isInsideAnySpan(idx, spans) {
  for (const s of spans) {
    if (idx >= s.start && idx < s.end) return true;
  }
  return false;
}

function buildUnifiedTimelineEvents(messageText, keywordTriggers, settings) {
  const { normalized, spans: quoteSpans } = getQuoteSpans(messageText);

  const events = [];

  // 1) Quote events (TTS)
  for (const q of quoteSpans) {
    events.push({ kind: 'tts', start: q.start, end: q.end, text: q.content });
  }

  // 2) Keyword SFX events (outside quotes)
  const scanMode = (settings.scanMode ?? 'pipes').toString();
  const scanAllowsPipes = (scanMode === 'pipes' || scanMode === 'pipes+text');

  // In the main matcher, we still scan plain words even if scanMode is "pipes",
  // as long as at least one trigger allows non-pipe matching.
  const anyPlainWordTrigger = Array.isArray(keywordTriggers)
    ? keywordTriggers.some(t => t && t.active !== false && ((t.requirePipes ?? t.usePipes) === false))
    : false;
  const scanAllowsPlainWords = (scanMode === 'text' || scanMode === 'pipes+text' || anyPlainWordTrigger);

  const cmpText = normalized.toLowerCase();

  for (const trig of (keywordTriggers || [])) {
    if (!trig || trig.active === false) continue;

    // requirePipes defaults to true unless explicitly set to false.
    const requirePipes = ((trig.requirePipes ?? trig.usePipes) !== false);

    const kwList = Array.isArray(trig.keywords) ? trig.keywords : [];
    const startDel = (trig.startPipe ?? settings.tagDelimiters?.start ?? '|').toString();
    const endDel = (trig.endPipe ?? settings.tagDelimiters?.end ?? '|').toString();

    for (const rawKw of kwList) {
      const kw = (rawKw ?? '').toString().trim();
      if (!kw) continue;

      // 2a) Piped matching
      if (scanAllowsPipes && requirePipes) {
        const needle = `${startDel}${kw}${endDel}`.toLowerCase();
        let from = 0;
        while (true) {
          const idx = cmpText.indexOf(needle, from);
          if (idx === -1) break;
          if (!isInsideAnySpan(idx, quoteSpans)) {
            events.push({ kind: 'sfx', start: idx, end: idx + needle.length, trigger: trig, matched: kw });
          }
          from = idx + Math.max(1, needle.length);
        }
      }

      // 2b) Plain-word matching
      if (scanAllowsPlainWords && !requirePipes) {
        // NOTE: in template literals, `\b` is required for word-boundary.
        // Using `\b` without escaping becomes a backspace control char and breaks matching.
        const re = new RegExp(`\\b${escapeRegExp(kw)}\\b`, 'gi');
        let m;
        while ((m = re.exec(normalized)) !== null) {
          const idx = m.index;
          if (!isInsideAnySpan(idx, quoteSpans)) {
            events.push({ kind: 'sfx', start: idx, end: idx + m[0].length, trigger: trig, matched: m[0] });
          }
        }
      }

      // 2c) If scan mode allows pipes but trigger does NOT require pipes, we also allow matching
      // tagged occurrences so users can still use explicit tags (e.g. |glog|) even when requirePipes=false.
      if (scanAllowsPipes && !requirePipes) {
        const needle = `${startDel}${kw}${endDel}`.toLowerCase();
        let from = 0;
        while (true) {
          const idx = cmpText.indexOf(needle, from);
          if (idx === -1) break;
          if (!isInsideAnySpan(idx, quoteSpans)) {
            events.push({ kind: 'sfx', start: idx, end: idx + needle.length, trigger: trig, matched: kw });
          }
          from = idx + Math.max(1, needle.length);
        }
      }
    }
  }

  events.sort((a, b) => a.start - b.start);

  // Remove overlaps in a predictable way (quotes take priority over SFX).
  const result = [];
  let cursor = 0;
  for (const e of events) {
    if (e.start < cursor) continue;
    result.push(e);
    cursor = e.end;
  }
  return result;
}



function extractWordTokens(text) {
  // Break into "word-like" tokens and also capture standalone emoji.
  // If TTS adapter is enabled, we can prefetch quote segments during streaming
  // as soon as a pair of quotes closes. Playback is still deferred to the end-of-message handler.
  if (isTtsEnabled()) {
    try {
      // Ensure cache belongs to this message key (in case of DOM key changes)
      if (ttsPrefetchMsgKey !== msgKey) {
        ttsPrefetchMsgKey = msgKey;
        ttsPrefetchCache = new Map();
      }

      const { spans } = getQuoteSpans(text);
      for (const s of spans) {
        if (!s?.content) continue;
        getOrStartTtsPrefetch(s.content, msg?.name);
      }
    } catch (e) {
      console.warn('[SFX Triggers] TTS streaming prefetch failed', e);
    }
  }

  const tokens = [];
  const wordRe = /[\p{L}\p{N}_-]{2,40}/gu;
  for (const m of text.matchAll(wordRe)) {
    if (m && m[0]) tokens.push(m[0]);
  }
  // Emoji / pictographs (e.g., 💦)
  try {
    const emojiRe = /\p{Extended_Pictographic}/gu;
    for (const m of text.matchAll(emojiRe)) {
      if (m && m[0]) tokens.push(m[0]);
    }
  } catch {
    // Older JS engines might not support Extended_Pictographic; ignore.
  }
  return tokens;
}

function extractHudTokens(text) {
  const out = [];
  const raw = (text ?? '').toString();
  const re = /\[([^\]]{1,400})\]/g;
  let m;
  while ((m = re.exec(raw))) {
    const inside = (m[1] ?? '').toString();
    if (!inside) continue;
    for (const part of inside.split('|')) {
      const p = (part ?? '').toString().trim();
      if (p) out.push(p);
      // If token looks like a=b, also push the value and key separately
      const eq = p.indexOf('=');
      if (eq > 0 && eq < p.length - 1) {
        const k = p.slice(0, eq).trim();
        const v = p.slice(eq + 1).trim();
        if (k) out.push(k);
        if (v) out.push(v);
      }
    }
  }
  return out;
}

function buildAnyTokenSet({ pipeTokens = [], wordTokens = [], hudTokens = [] }, caseSensitive) {
  const norm = (s) => {
    const t = (s ?? '').toString().trim();
    if (!t) return '';
    return caseSensitive ? t : t.toLowerCase();
  };
  const set = new Set();
  for (const t of [...pipeTokens, ...wordTokens, ...hudTokens]) {
    const v = norm(t);
    if (v) set.add(v);
  }
  return set;
}

function findFirstIndex(haystack, needle, caseSensitive) {
  const h = caseSensitive ? (haystack ?? '').toString() : (haystack ?? '').toString().toLowerCase();
  const n = caseSensitive ? (needle ?? '').toString() : (needle ?? '').toString().toLowerCase();
  if (!h || !n) return -1;
  return h.indexOf(n);
}

function matchBackgroundPacks(text, pipeTokens, wordTokens) {
  const settings = getSettings();
  const packs = Array.isArray(settings.backgroundPacks) ? settings.backgroundPacks : [];
  if (packs.length === 0) return null;

  const rawText = (text ?? '').toString();
  const hudTokens = extractHudTokens(rawText);

  let best = null; // { pack, packId, backgroundLabel, score }

  for (const p of packs) {
    if (!p || p.active === false) continue;
    const caseSensitive = !!p.caseSensitive;
    const requirePipes = !!p.requirePipes;
    const requireBgKey = (p.requireBgKey !== false);
    const kwList = Array.isArray(p.keywords) ? p.keywords.map(x => (x ?? '').toString().trim()).filter(Boolean) : [];
    if (kwList.length === 0) continue;

    const tokenSetAny = buildAnyTokenSet({ pipeTokens, wordTokens, hudTokens }, caseSensitive);
    const tokenSetPipes = buildAnyTokenSet({ pipeTokens, wordTokens: [], hudTokens: [] }, caseSensitive);

    // 1) Pack keyword match
    let kwHitIdx = Infinity;
    let kwMatched = '';
    for (const kw of kwList) {
      const needle = caseSensitive ? kw : kw.toLowerCase();
      const ok = requirePipes
        ? tokenSetPipes.has(needle)
        : (tokenSetAny.has(needle) || findFirstIndex(rawText, kw, caseSensitive) !== -1);
      if (!ok) continue;
      const idx = findFirstIndex(rawText, kw, caseSensitive);
      if (idx !== -1 && idx < kwHitIdx) {
        kwHitIdx = idx;
        kwMatched = kw;
      }
    }
    if (!kwMatched) continue;

    // 2) BG-key match (within pack)
    const items = Array.isArray(p.items) ? p.items : [];
    const matches = [];
    for (const it of items) {
      if (!it) continue;
      const label = (it.backgroundLabel ?? '').toString().trim();
      if (!label) continue;
      const keyRaw = (it.key ?? '').toString().trim();
      if (!keyRaw) continue;
      const keyNeedle = caseSensitive ? keyRaw : keyRaw.toLowerCase();
      const ok = requirePipes
        ? tokenSetPipes.has(keyNeedle)
        : (tokenSetAny.has(keyNeedle) || findFirstIndex(rawText, keyRaw, caseSensitive) !== -1);
      if (!ok) continue;
      const idx = findFirstIndex(rawText, keyRaw, caseSensitive);
      matches.push({ it, idx: (idx === -1 ? Infinity : idx) });
    }

    if (requireBgKey && matches.length === 0) {
      // If pack keyword hits but no BG-key: keep current background
      continue;
    }

    let chosen = null;
    if (matches.length > 0) {
      matches.sort((a, b) => a.idx - b.idx);
      chosen = matches[0]?.it;
    } else {
      // requireBgKey==false fallback (pick any item)
      const usable = items.filter(it => it && (it.backgroundLabel ?? '').toString().trim());
      if (usable.length === 0) continue;
      chosen = usable[Math.floor(Math.random() * usable.length)];
    }

    const score = Math.min(kwHitIdx, Infinity);
    const hit = {
      pack: p,
      packId: p.id,
      backgroundLabel: (chosen?.backgroundLabel ?? '').toString().trim(),
      backgroundUrl: ((chosen?.backgroundUrl ?? '').toString().trim() || getBgUrlByLabel(chosen?.backgroundLabel) || undefined),
      overlayLabel: (chosen?.overlayLabel ?? '').toString().trim(),
      overlayPlacement: (chosen?.overlayPlacement ?? 'none').toString(),
      overlayUrl: ((chosen?.overlayUrl ?? '').toString().trim() || getOverlayUrlByLabel(chosen?.overlayLabel) || undefined),
      score,
    };
    if (!hit.backgroundLabel) continue;
    if (!best || hit.score < best.score) best = hit;
  }

  return best;
}

function parseKeysCsv(raw) {
  return (raw ?? '').toString()
    .split(',')
    .map(x => x.trim())
    .filter(Boolean);
}


function spriteLibKey(entry) {
  if (!entry) return '';
  const prefix = (entry.prefix ?? '').toString().trim();
  const name = (entry.name ?? '').toString().trim();
  if (!prefix || !name) return '';
  return `${prefix}${name}`;
}

function spriteLibEntryById(settings, kind, id) {
  try {
    const arr = settings?.spriteLibraries?.[kind] ?? [];
    return arr.find(e => (e?.id ?? '') === id) || null;
  } catch { return null; }
}

function spriteItemBuiltKeys(settings, item) {
  const out = [];
  const a = spriteLibEntryById(settings, 'actions', item?.actionId);
  const p = spriteLibEntryById(settings, 'poses', item?.poseId);
  const c = spriteLibEntryById(settings, 'clothes', item?.clothesId);
  // NOTE: Idle is a sprite fallback, NOT a required key.
  for (const e of [a, p, c]) {
    const k = spriteLibKey(e);
    if (k) out.push(k);
  }
  // Extra keys from freeform field
  out.push(...parseKeysCsv(item?.keys));
  // de-dup
  const seen = new Set();
  return out.filter(k => {
    const kk = k.toString().trim();
    if (!kk) return false
    if (seen.has(kk)) return false
    seen.add(kk)
    return true
  });
}

function spriteItemRequiredPreview(settings, item) {
  const keys = spriteItemBuiltKeys(settings, item);
  return keys.length ? keys.join(' + ') : '(none)';
}


function matchSpritePacks(text, pipeTokens, wordTokens) {
  const settings = getSettings();
  if (!settings.playSpritePackTriggers) return null;
  const packs = Array.isArray(settings.spritePacks) ? settings.spritePacks : [];
  if (packs.length === 0) return null;

  const rawText = (text ?? '').toString();
  const hudTokens = extractHudTokens(rawText);

  let best = null; // { pack, packId, spriteLabel, score }

  for (const p of packs) {
    if (!p || p.active === false) continue;
    const caseSensitive = !!p.caseSensitive;
    const requirePipes = !!p.requirePipes;

    const kwList = Array.isArray(p.keywords) ? p.keywords.map(x => (x ?? '').toString().trim()).filter(Boolean) : [];
    if (kwList.length === 0) continue;

    const tokenSetAny = buildAnyTokenSet({ pipeTokens, wordTokens, hudTokens }, caseSensitive);
    const tokenSetPipes = buildAnyTokenSet({ pipeTokens, wordTokens: [], hudTokens: [] }, caseSensitive);

    // 1) Pack keyword match (ANY)
    let kwHitIdx = Infinity;
    let kwMatched = '';
    for (const kw of kwList) {
      const needle = caseSensitive ? kw : kw.toLowerCase();
      const ok = requirePipes
        ? tokenSetPipes.has(needle)
        : (tokenSetAny.has(needle) || findFirstIndex(rawText, kw, caseSensitive) !== -1);
      if (!ok) continue;
      const idx = findFirstIndex(rawText, kw, caseSensitive);
      if (idx !== -1 && idx < kwHitIdx) {
        kwHitIdx = idx;
        kwMatched = kw;
      }
    }
    if (!kwMatched) continue;

    // 2) Item keys match (ALL required)
    const items = Array.isArray(p.items) ? p.items : [];
    let chosen = null;
    let chosenKeyCount = 0;
    for (const it of items) {
      if (!it || it.enabled === false) continue;
      const label = (it.spriteLabel ?? '').toString().trim();
      if (!label) continue;

      const keys = spriteItemBuiltKeys(settings, it);
      if (keys.length === 0) continue; // Do not trigger sprites without explicit keys

      let okAll = true;
      for (const k of keys) {
        const needle = caseSensitive ? k : k.toLowerCase();
        const ok = requirePipes
          ? tokenSetPipes.has(needle)
          : (tokenSetAny.has(needle) || findFirstIndex(rawText, k, caseSensitive) !== -1);
        if (!ok) { okAll = false; break; }
      }
      if (!okAll) continue;

      // Prefer the most specific (more keys)
      if (!chosen || keys.length > chosenKeyCount) {
        chosen = it;
        chosenKeyCount = keys.length;
      }
    }
    if (!chosen) continue;

    const score = Math.min(kwHitIdx, Infinity);
    const hit = {
      pack: p,
      packId: p.id,
      item: chosen,
      spriteLabel: (chosen?.spriteLabel ?? '').toString().trim(),
      spriteUrl: ((chosen?.spriteUrl ?? '').toString().trim() || getSpriteUrlByLabel(chosen?.spriteLabel) || undefined),
      // Optional idle fallback
      idleSpriteLabel: (chosen?.idleSpriteLabel ?? '').toString().trim(),
      returnToIdleMs: safeInt(chosen?.returnToIdleMs, 0),
      score,
    };
    if (!hit.spriteLabel || !hit.spriteUrl) continue;
    if (!best || hit.score < best.score) best = hit;
  }

  return best;
}


function isEmojiToken(s) {
  if (!s) return false;
  try {
    return /\p{Extended_Pictographic}/u.test(s);
  } catch {
    // Fallback: treat non-alphanumeric single char as emoji-like
    return (s.length === 1 && !/[\p{L}\p{N}]/u.test(s));
  }
}

function collapseRepeats(s) {
  // Collapse repeated characters (e.g., gloooog -> glog). Only meaningful for word-like tokens.
  if (!s) return '';
  return s.replace(/(.)\1+/g, '$1');
}


function getLastRenderedMessageKeyFromDOM() {
  const chatEl = document.querySelector('#chat');
  if (!chatEl) return '';
  // During streaming ST can append "typing" / helper rows after the last real message.
  // So we must pick the last element that actually looks like a message (has mesid/data-mesid).
  const mes = chatEl.querySelectorAll('.mes');
  if (!mes || mes.length === 0) return '';
  let last = null;
  for (let i = mes.length - 1; i >= 0; i--) {
    const el = mes[i];
    const key = (el.getAttribute('mesid') || el.getAttribute('data-mesid') || el.dataset?.mesid || '').toString();
    const hasText = !!el.querySelector('.mes_text');
    if (key || hasText) {
      last = el;
      // Prefer a real message key when available
      if (key) break;
    }
  }
  if (!last) last = mes[mes.length - 1];
  return (
    last.getAttribute('mesid') ||
    last.getAttribute('data-mesid') ||
    last.dataset?.mesid ||
    last.id ||
    ''
  ).toString();
}


/** -------------------------
 *  Emotion detection (best-effort)
 *  ------------------------- */

let lastDetectedEmotion = '';

function findExpressionElement() {
  const selectors = [
    '#expression-image',
    '#expression_image',
    '#expression-holder img',
    '#expression_holder img',
    'img#expression',
    'img.expression',
    '[data-expression]',
    '[data-emotion]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function handleSpriteExpressionChanged() {
  const settings = getSettings();
  if (!settings.enabled) return;
  if (!settings.playEmotionSounds) return;
  // This observer is meant to make "Only when emotion changes" actually react to sprite changes.
  if (!settings.playEmotionOnChangeOnly) return;

  const sprite = getSpriteExpressionFromDOM();
  if (!sprite) return;

  // Avoid thrashing if the DOM flickers the same sprite value
  if (sprite && sprite === lastSpriteToken) return;
  lastSpriteToken = sprite;

  // Only match against the sprite token here (most reliable source for "emotion changed")
  const matched = matchCandidatesToTriggers('emotion', [sprite]);
  const emo = matched[0];
  if (!emo) return;

  // Use trigger id for change detection
  const curId = emo.id ?? '';
  if (curId && curId === lastDetectedEmotion) return;
  if (curId) lastDetectedEmotion = curId;

  const rc = safeInt(emo.repeatCount, 1);
  if (rc === 0) {
    startEmotionLoop(emo);
  } else {
    stopEmotionLoop();
    const times = Math.max(1, rc);
    for (let i = 0; i < times; i++) {
      enqueuePlay(() => playTriggerSound(emo));
    }
  }
}

function startExpressionObserver() {
  stopExpressionObserver();

  const el = findExpressionElement();
  if (el) {
    try {
      expressionObserver = new MutationObserver(() => {
        if (expressionDebounceTimer) clearTimeout(expressionDebounceTimer);
        expressionDebounceTimer = setTimeout(() => {
          try { handleSpriteExpressionChanged(); } catch (e) { console.error('[SFX Triggers] sprite observer error', e); }
        }, 60);
      });
      expressionObserver.observe(el, { attributes: true, attributeFilter: ['src', 'alt', 'data-expression', 'data-emotion'] });
    } catch (e) {
      console.warn('[SFX Triggers] Failed to observe expression element', e);
    }
  } else {
    // Fallback: observe body for when the expression element appears or changes
    try {
      expressionObserver = new MutationObserver(() => {
        if (expressionDebounceTimer) clearTimeout(expressionDebounceTimer);
        expressionDebounceTimer = setTimeout(() => {
          try { handleSpriteExpressionChanged(); } catch (e) { console.error('[SFX Triggers] sprite observer error', e); }
        }, 120);
      });
      expressionObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'alt', 'data-expression', 'data-emotion'] });
    } catch (e) {
      console.warn('[SFX Triggers] Failed to observe document body for expression changes', e);
    }
  }
}

function stopExpressionObserver() {
  try {
    if (expressionObserver) expressionObserver.disconnect();
  } catch {}
  expressionObserver = null;
  if (expressionDebounceTimer) clearTimeout(expressionDebounceTimer);
  expressionDebounceTimer = null;
}

function getSpriteExpressionFromDOM() {
  // Best-effort: SillyTavern + Expression Images / Sprites may expose an element for the current expression.
  const selectors = [
    '#expression-image',
    '#expression_image',
    '#expression-holder img',
    '#expression_holder img',
    'img#expression',
    'img.expression',
    '[data-expression]',
    '[data-emotion]',
  ];

  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;

    const ds = el.dataset?.expression || el.getAttribute?.('data-expression') ||
               el.dataset?.emotion || el.getAttribute?.('data-emotion') ||
               el.getAttribute?.('alt') || '';

    const cleaned = normalizeToken(ds);
    if (cleaned) return cleaned;

    const src = el.getAttribute?.('src') || '';
    const m = src.match(/\/([^\/?#]+)\.(png|jpg|jpeg|webp|gif)(?:[?#].*)?$/i);
    if (m && m[1]) {
      const fromFile = normalizeToken(m[1]);
      if (fromFile) return fromFile;
    }
  }

  return '';
}

/** -------------------------
 *  Main event handler
 *  ------------------------- */

async function handleCharacterMessageRendered(opts = {}) {
  const isFinal = !!opts.final;

  const settings = getSettings();
  if (!settings.enabled) return;

  const ctx = SillyTavern.getContext();
  const chat = ctx.chat ?? [];
  if (!Array.isArray(chat) || chat.length === 0) return;

  const msg = chat[chat.length - 1];
  if (isUserMessage(msg) || isSystemMessage(msg)) return;

  const text = getMessageText(msg);
  if (!text.trim()) return;

  // Idempotency guard: generation-ended can fire more than once in some flows.
  // Avoid enqueuing the same unified playback repeatedly.
  if (isFinal) {
    const w = (typeof window !== 'undefined') ? window : globalThis;
    const guard = `${chat.length}:${text.length}:${text.slice(0,20)}:${text.slice(-20)}`;
    if (w.__DOP_TIRANO_FINAL_GUARD__ === guard) return;
    w.__DOP_TIRANO_FINAL_GUARD__ = guard;
  }

  // If realtime scanning is enabled, keyword triggers may have already played during streaming.
  // We keep emotion triggers here (single sound) and avoid double-playing keywords.
  const skipKeywordTriggers = !!settings.realtimeEnabled;

  // When realtime is enabled, we DO NOT run unified audio playback on every incremental render.
  // Instead, we wait for a finalization signal (GENERATION_ENDED) to run the unified timeline once.
  const allowUnifiedAudioNow = !settings.realtimeEnabled || isFinal;

  // 1) Keyword triggers
  const pipeTokens = extractPipeTokens(text);
  // We need plain-word tokens if scanMode includes text OR if ANY trigger type
  // (keyword sounds or background triggers) allows non-|pipe| matching.
  const needsWords =
    (settings.scanMode === 'pipes+text')
    || (Array.isArray(settings.triggers) && settings.triggers.some(t => t && t.requirePipes === false))
    || (Array.isArray(settings.backgroundPacks) && settings.backgroundPacks.some(p => p && p.requirePipes === false))
    || (Array.isArray(settings.spritePacks) && settings.spritePacks.some(p => p && p.requirePipes === false))
    || (Array.isArray(settings.spriteTriggers) && settings.spriteTriggers.some(t => t && t.requirePipes === false));
  const wordTokens = needsWords ? extractWordTokens(text) : [];
  const candidates = uniq([...pipeTokens, ...wordTokens]);

  const keywordHits = skipKeywordTriggers ? [] : matchCandidatesToTriggers('keyword', candidates);

  // 1b) Background triggers (separate from sounds)
  const bgHit = matchBackgroundPacks(text, pipeTokens, wordTokens);
  runBackgroundTriggers(bgHit).catch((e) => console.warn('[SFX Triggers] background trigger failed', e));

  // 1b2) Custom sprite packs
  const spHit = matchSpritePacks(text, pipeTokens, wordTokens);
  runSpritePackTriggers(spHit).catch((e) => console.warn('[SFX Triggers] sprite pack trigger failed', e));

  // 1c) Sprite triggers (character expression via /emote)
  const spriteHits = matchCandidatesToTriggers('sprite', candidates);
  runSpriteTriggers(spriteHits).catch((e) => console.warn('[SFX Triggers] sprite trigger failed', e));

  // 2) Emotion triggers
  let emotionHits = [];
  if (settings.playEmotionSounds) {
    const emotionCandidates = [];
    const source = (settings.emotionSource ?? 'sprite+tags').toString();

    if (source.includes('sprite')) {
      const sprite = getSpriteExpressionFromDOM();
      if (sprite) emotionCandidates.push(sprite);
    }
    if (source.includes('tags')) {
      // Allow emotion triggers via pipe tags too (e.g. |enojado|) or plain words if scanMode includes it
      emotionCandidates.push(...pipeTokens);
      if (settings.scanMode === 'pipes+text') emotionCandidates.push(...wordTokens);
    }

    const matched = matchCandidatesToTriggers('emotion', emotionCandidates);

    if (settings.playEmotionOnChangeOnly) {
      const curId = matched[0]?.id ?? '';
      if (curId && curId === lastDetectedEmotion) {
        emotionHits = [];
      } else {
        emotionHits = matched.slice(0, 1);
        if (curId) lastDetectedEmotion = curId;
      }
    } else {
      emotionHits = matched.slice(0, 1);
    }
  }

  const max = safeInt(settings.maxSoundsPerMessage, 3);
  let slots = max;

  const emo = emotionHits?.[0] ?? null;
  if (emo && slots > 0) slots -= 1;

  // Emotion SFX (optionally repeated)
  if (emo) {
    const rc = safeInt(emo.repeatCount, 1);
    if (rc === 0) {
      startEmotionLoop(emo);
    } else {
      // Ensure looping channel is off when doing finite repeats
      stopEmotionLoop();
      const times = Math.max(1, rc);
      for (let i = 0; i < times; i++) {
        enqueuePlay(() => playTriggerSound(emo));
      }
    }
  }

  // Keyword SFX (respect maxSoundsPerMessage budget)
  if (allowUnifiedAudioNow && isUnifiedAudioTimelineEnabled() && isTtsEnabled()) {
    const w = (typeof window !== 'undefined') ? window : globalThis;
    // If TTS is enabled, build a strict timeline mixing quotes (TTS) + keyword sounds.
    // This prevents keyword sounds from firing before the TTS audio is even generated.
    const events = buildUnifiedTimelineEvents(text, settings.triggers ?? [], settings);
    const hasTts = events.some((e) => e.kind === 'tts');

    if (hasTts && typeof w.dopTiranoFetchBlob === 'function' && typeof w.dopTiranoPlayBlob === 'function') {
      // Prefetch ALL TTS segments first (in parallel), then enqueue the final unified playback sequence.
      // This eliminates pauses caused by requesting TTS only when a quote reaches the head of the queue.
      const ttsEvents = events.filter((e) => e.kind === 'tts');
      const blobPromises = ttsEvents.map((e) => getOrStartTtsPrefetch(e.text, msg?.name));

      let blobs = [];
      try {
        blobs = await Promise.all(blobPromises);
      } catch (e) {
        console.warn('[SFX Triggers] TTS prefetch failed', e);
        blobs = [];
      }

      for (let i = 0; i < ttsEvents.length; i++) {
        ttsEvents[i].blob = blobs[i] ?? null;
      }

      let used = 0;
      const budget = Math.max(0, slots);

      for (const e of events) {
        if (e.kind === 'tts') {
          const b = e.blob;
          if (b) {
            enqueueAudioTask(() => w.dopTiranoPlayBlob(b), 'tts');
          } else if (typeof w.dopTiranoSpeak === 'function') {
            enqueueAudioTask(() => w.dopTiranoSpeak(e.text, msg?.name), 'tts');
          }
        } else if (e.kind === 'sfx') {
          if (used >= budget) continue;
          used += 1;
          enqueuePlay(() => playTriggerSound(e.trigger));
        }
      }
      return;
    }
  }

  const kwToPlay = keywordHits.slice(0, Math.max(0, slots));
  for (const trig of kwToPlay) {
    enqueuePlay(() => playTriggerSound(trig));
  }
}


function getLastRenderedMessageTextFromDOM() {
  const chatEl = document.querySelector('#chat');
  if (!chatEl) return '';
  // Like the key helper, avoid picking non-message rows that may appear during streaming.
  const nodes = Array.from(chatEl.querySelectorAll('.mes')).filter((n) => {
    const hasText = !!(n.querySelector('.mes_text') || n.querySelector('.mes_textarea'));
    const hasId = n.hasAttribute('mesid') || n.dataset?.mesid;
    const isTyping = n.classList?.contains('typing') || n.classList?.contains('mes_typing');
    return hasText && (hasId || !isTyping);
  });
  if (!nodes.length) return '';
  const last = nodes[nodes.length - 1];
  const textEl = last.querySelector('.mes_text') || last.querySelector('.mes_textarea') || last;
  // Use textContent for streaming because innerText can lag behind incremental DOM changes.
  return (textEl?.textContent || textEl?.innerText || '').toString();
}

function resetRealtimeState(newKey = '') {
  lastStreamMsgKey = newKey;
  lastStreamCounts = new Map();
  playedThisMessage = 0;
  bgChangedThisMessage = false;
  spriteChangedThisMessage = false;

  // Reset TTS prefetch cache for the new message
  ttsPrefetchMsgKey = newKey;
  ttsPrefetchCache = new Map();
}

function scheduleRealtimeScan() {
  const settings = getSettings();
  if (!settings.enabled || !settings.realtimeEnabled) return;
  // Keep realtime scans alive for visuals (BG/sprites) even if audio is deferred.
  if (streamDebounceTimer) return;
  const delayMs = safeInt(settings.realtimeDebounceMs, 120);
  streamDebounceTimer = setTimeout(() => {
    streamDebounceTimer = null;
    try { handleRealtimeScan(); } catch (err) { console.error('[SFX Triggers] realtime scan error', err); }
  }, Math.max(30, delayMs));
}

function startStreamingObserver() {
  if (streamObserver) return;
  const chatEl = document.querySelector('#chat');
  if (!chatEl) {
    // UI not mounted yet (or selector changed). Retry later.
    setTimeout(startStreamingObserver, 1000);
    return;
  }

  streamObserver = new MutationObserver(() => scheduleRealtimeScan());
  streamObserver.observe(chatEl, {
    subtree: true,
    childList: true,
    characterData: true,
  });
}

function handleRealtimeScan() {
  const settings = getSettings();
  if (!settings.enabled || !settings.realtimeEnabled) return;
  // Audio can be deferred (unified timeline + TTS), but we still want visual triggers (BG/sprites)
  // to respond during streaming.

  const ctx = SillyTavern.getContext();
  const chat = ctx.chat ?? [];
  if (!Array.isArray(chat) || chat.length === 0) return;

  const msg = chat[chat.length - 1];
  if (isUserMessage(msg) || isSystemMessage(msg)) return;

  // Determine a stable message key to reset state between messages
  const domKey = getLastRenderedMessageKeyFromDOM();
  const msgKey = domKey || `${chat.length}`;
  const primeOnly = (!didPrimeExisting && msgKey !== lastStreamMsgKey);
  if (msgKey !== lastStreamMsgKey) {
    resetRealtimeState(msgKey);
  }

  // Read the currently rendered text (updates during streaming)
  const text = getLastRenderedMessageTextFromDOM() || getMessageText(msg);
  if (!text || !text.trim()) return;

  // If TTS adapter is enabled, we can prefetch quote segments during streaming
  // as soon as a pair of quotes closes. Playback is still deferred to the end-of-message handler.
  if (isTtsEnabled()) {
    try {
      // Ensure cache belongs to this message key (in case of DOM key changes)
      if (ttsPrefetchMsgKey !== msgKey) {
        ttsPrefetchMsgKey = msgKey;
        ttsPrefetchCache = new Map();
      }

      const { spans } = getQuoteSpans(text);
      for (const s of spans) {
        if (!s?.content) continue;
        getOrStartTtsPrefetch(s.content, msg?.name);
      }
    } catch (e) {
      console.warn('[SFX Triggers] TTS streaming prefetch failed', e);
    }
  }

  const tokens = [];
  const pipeTokens = extractPipeTokens(text);
  for (const t of pipeTokens) tokens.push({ raw: t, fromPipes: true });

  let wordTokens = [];

  // If any trigger allows plain-word matching, we need word tokens even if scanMode is pipes.
  const needsWords =
    (settings.scanMode === 'pipes+text')
    || (Array.isArray(settings.triggers) && settings.triggers.some(t => t && t.requirePipes === false))
    || (Array.isArray(settings.backgroundPacks) && settings.backgroundPacks.some(p => p && p.requirePipes === false))
    || (Array.isArray(settings.spritePacks) && settings.spritePacks.some(p => p && p.requirePipes === false))
    || (Array.isArray(settings.spriteTriggers) && settings.spriteTriggers.some(t => t && t.requirePipes === false));
  if (needsWords) {
    wordTokens = extractWordTokens(removePipeSegments(text));
    for (const t of wordTokens) tokens.push({ raw: t, fromPipes: false });
  }

  // NOTE: Background/Sprite realtime triggers should not depend on keyword-trigger hits.
  // We still need tokens for matching, but we must not early-return later just because
  // there were no keyword trigger occurrences.
  if (tokens.length === 0) return;

  // Background triggers during streaming (visual; should react immediately once keys appear)
  if (!bgChangedThisMessage) {
    try {
      const bgHit = matchBackgroundPacks(text, pipeTokens, wordTokens);
      if (bgHit && bgHit.backgroundLabel) {
        bgChangedThisMessage = true;
        runBackgroundTriggers(bgHit).catch(() => {});
      }
    } catch (e) {
      console.warn('[SFX Triggers] realtime background trigger failed', e);
    }
  }

  // Sprite triggers during streaming (visual; optional)
  if (!spriteChangedThisMessage) {
    try {
      const spHit = matchSpritePacks(text, pipeTokens, wordTokens);
      if (spHit && spHit.spriteUrl) {
        spriteChangedThisMessage = true;
        runSpritePackTriggers(spHit).catch(() => {});
      } else {
        // Legacy sprite triggers (retired) -- keep for compatibility if re-enabled
        const cand = uniq(tokens.map(t => normalizeToken(t.raw)).filter(Boolean));
        const spHits = matchCandidatesToTriggers('sprite', cand);
        if (spHits && spHits.length > 0) {
          spriteChangedThisMessage = true;
          runSpriteTriggers(spHits).catch(() => {});
        }
      }
    } catch (e) {
      console.warn('[SFX Triggers] realtime sprite trigger failed', e);
    }
  }

  // Build exact match map (keyword -> trigger id)
  const list = settings.triggers ?? [];
  const exactMap = new Map();
  for (const trig of list) {
    const keys = Array.isArray(trig.keywords) ? trig.keywords : [];
    for (const k of keys) {
      const nk = normalizeToken(k);
      if (!nk) continue;
      if (!exactMap.has(nk)) exactMap.set(nk, []);
      exactMap.get(nk).push(trig.id);
    }
  }

  // Compute ordered occurrences for this message so far
  const occurrences = [];
  if (settings.fuzzyEnabled) buildFuseIndex('keyword');

  for (const tok of tokens) {
    const c = normalizeToken(tok.raw);
    if (!c) continue;

    let ids = exactMap.get(c);
    if (!ids && settings.fuzzyEnabled && fuseIndex && fuseIndexKind === 'keyword') {
      const r = fuseIndex.search(c, { limit: 1 })?.[0];
      if (r?.item?.triggerId) ids = r.item.triggerId;
    }
    if (!ids) continue;

    const idList = Array.isArray(ids) ? ids : [ids];
    for (const trigId of idList) {
      const trig = getTriggerById('keyword', trigId);
      if (!trig) continue;

      // Per-trigger rule: if token is from plain text, skip triggers that require |pipes|.
      if (!tok.fromPipes && trig.requirePipes) continue;

      occurrences.push(trig);
    }
  }

  if (occurrences.length === 0) return;

  // Determine which occurrences are NEW since last scan, keeping original order
  const prevCounts = new Map(lastStreamCounts);
  const curCounts = new Map();
  const seenSoFar = new Map();
  const newOnes = [];

  for (const trig of occurrences) {
    const id = trig.id;
    const now = (seenSoFar.get(id) ?? 0) + 1;
    seenSoFar.set(id, now);
    curCounts.set(id, now);

    const prev = prevCounts.get(id) ?? 0;
    if (now > prev) newOnes.push(trig);
  }

  // Keep counts monotonic in case the DOM re-renders and temporarily shows less text
  const nextCounts = new Map(prevCounts);
  for (const [id, now] of curCounts.entries()) {
    const prev = prevCounts.get(id) ?? 0;
    nextCounts.set(id, Math.max(prev, now));
  }
lastStreamCounts = nextCounts;

  // Avoid playing tokens that already existed before the extension started (initial page load)
  if (primeOnly) {
    didPrimeExisting = true;
    return;
  }

  // Enforce max sounds per message across the whole streaming message
  const maxPerMsg = safeInt(settings.maxSoundsPerMessage, 3);
  const remaining = Math.max(0, maxPerMsg - playedThisMessage);
  if (remaining <= 0) return;

  const toPlay = newOnes.slice(0, remaining);
  for (const trig of toPlay) {
    playedThisMessage += 1;
    // Only defer realtime keyword SFX when we are actually going to play a unified
    // TTS+SFX timeline at message end (i.e., unified timeline + TTS enabled).
    // If TTS is disabled, keyword triggers should play immediately during streaming.
    if (!shouldDeferRealtimeSfxToMessageEnd()) {
      enqueuePlay(() => playTriggerSound(trig));
    }
  }
}

/** -------------------------
 *  Settings UI
 *  ------------------------- */

function findExtensionsSettingsContainer() {
  const direct = [
    '#extensions_settings',
    '#extensions-settings',
    '#extensionsSettings',
    '[data-panel="extensions"] .drawer-content',
    '#right-nav-panel .drawer-content',
    '.drawer-content',
  ];
  for (const sel of direct) {
    const el = document.querySelector(sel);
    if (el) return el;
  }

  // Heuristic: find the biggest element that contains "Extensions" toggle list
  const candidates = Array.from(document.querySelectorAll('div'))
    .filter(d => (d.id || '').toLowerCase().includes('extension') || (d.className || '').toString().toLowerCase().includes('extension'))
    .sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
  return candidates[0] ?? null;
}


function bindDopDrawerDelegation() {
    // Custom inline-drawer handling scoped to this extension.
    // We intercept in CAPTURE phase so SillyTavern's global jQuery handler does not also toggle,
    // which can result in "double toggles" (net no-op) and broken nested drawers.
    if (window.__dopDrawerBound) return;
    window.__dopDrawerBound = true;

    document.addEventListener('click', (ev) => {
        const root = document.getElementById('dop_suite_drawer') || document.getElementById('dop_tirano_suite_root');
        if (!root) return;

        const toggle = ev.target.closest('#dop_suite_drawer .inline-drawer-toggle');
        if (!toggle) return;

        // Don't hijack clicks on form controls.
        const t = ev.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.closest('label'))) return;

        // Prevent SillyTavern's global inline-drawer handler (bubble phase) from running too.
        ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
        const drawer = toggle.closest('.inline-drawer');
        if (!drawer) return;

        // Toggle ONLY the direct drawer content (prevents parent click from toggling nested drawer contents).
        const content = drawer.querySelector(':scope > .inline-drawer-content');
        if (!content) return;

        const icon = toggle.querySelector('.inline-drawer-icon');

        const isHidden = getComputedStyle(content).display === 'none';
        content.style.display = isHidden ? 'block' : 'none';

        if (icon) {
            icon.classList.toggle('down', !isHidden);
            icon.classList.toggle('up', isHidden);

            // Support either SillyTavern's built-in chevron style or FA chevrons.
            if (icon.classList.contains('fa-circle-chevron-down') || icon.classList.contains('fa-circle-chevron-up')) {
                icon.classList.toggle('fa-circle-chevron-down', !isHidden);
                icon.classList.toggle('fa-circle-chevron-up', isHidden);
            }
        }
    }, true); // capture
}



async function mountSettingsUI() {
  const settingsUrl = new URL('./settings.html', import.meta.url);
  const html = await (await fetch(settingsUrl)).text();

  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  const root = tmp.firstElementChild;
  if (!root) return;

  const container = findExtensionsSettingsContainer();
  if (container) {
    container.appendChild(root);
  } else {
    // Fallback: floating panel
    root.classList.add('sfxtrig-floating');
    document.body.appendChild(root);
  }

  // Load packaged sound packs before first render (best-effort)
  await loadBundledSoundPacks();

  bindUI(root);
  renderUI(root);
}



function dopEnsureDrawerIcons(root) {
  try {
    const drawers = root.querySelectorAll('.inline-drawer');
    drawers.forEach(drawer => {
      const toggle = drawer.querySelector(':scope > .inline-drawer-toggle');
      const content = drawer.querySelector(':scope > .inline-drawer-content');
      if (!toggle || !content) return;
      const icon = toggle.querySelector('.inline-drawer-icon');
      if (!icon) return;
      const isOpen = content.style.display !== 'none';
      icon.classList.toggle('up', isOpen);
      icon.classList.toggle('down', !isOpen);
      icon.classList.toggle('fa-circle-chevron-up', isOpen);
      icon.classList.toggle('fa-circle-chevron-down', !isOpen);
    });
  } catch (e) {
    console.warn('[dop] ensure drawer icons failed', e);
  }
}

function dopToggleDrawer(toggleEl) {
  const drawer = toggleEl.closest('.inline-drawer');
  if (!drawer) return;

  const content = drawer.querySelector(':scope > .inline-drawer-content') || drawer.querySelector('.inline-drawer-content');
  if (!content) return;

  const isOpen = window.getComputedStyle(content).display !== 'none';
  content.style.display = isOpen ? 'none' : 'block';

  // Find the icon element that should flip (the chevron itself)
  let iconEl = null;
  if (toggleEl.classList && toggleEl.classList.contains('inline-drawer-icon')) {
    iconEl = toggleEl;
  } else {
    iconEl = toggleEl.querySelector?.('.inline-drawer-icon') ||
             drawer.querySelector('.inline-drawer-header .inline-drawer-icon') ||
             drawer.querySelector('.inline-drawer-icon');
  }
  if (!iconEl) return;

  iconEl.classList.toggle('up', !isOpen);
  iconEl.classList.toggle('down', isOpen);
  iconEl.classList.toggle('fa-circle-chevron-up', !isOpen);
  iconEl.classList.toggle('fa-circle-chevron-down', isOpen);
}

function dopBindInlineDrawerDelegation() {
  if (window.__dopDrawerDelegationBound) return;
  window.__dopDrawerDelegationBound = true;

  const handler = (ev) => {
    const root = document.getElementById('dop_suite_drawer') || document.getElementById('dop_tirano_suite_root');
    if (!root) return;
    const toggle = ev.target.closest('.inline-drawer-toggle');
    if (!toggle || !root.contains(toggle)) return;

    // Don't toggle when interacting with form controls or action buttons inside the header
    const t = ev.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON')) {
      return;
    }

    // Header rows often contain actionable icons (add/duplicate/delete/test/etc.).
    // If the click is on such an action, let it pass through to its own handler.
    const isChevron = !!t.closest?.('.inline-drawer-icon');
    const isAction = !!t.closest?.('.menu_button, .duplicate_entry_button, .delete_entry_button, .killSwitch, .sfxtrig-killSwitch, [data-action]');
    if (isAction && !isChevron) return;

    ev.preventDefault();
    ev.stopPropagation();
    dopToggleDrawer(toggle);
  };

  document.addEventListener("click", handler, true);

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const root = document.getElementById('dop_suite_drawer') || document.getElementById('dop_tirano_suite_root');
    if (!root) return;
    const toggle = ev.target.closest?.('.inline-drawer-toggle');
    if (!toggle || !root.contains(toggle)) return;
    ev.preventDefault();
    ev.stopPropagation();
    dopToggleDrawer(toggle);
  }, false);
}

// Legacy per-toggle binder kept for compatibility (no-op)
function dopInitSectionDrawers(root) {
  dopEnsureDrawerIcons(root);
}



function bindUI(root) {
  // Global toggles
  root.querySelector('#sfxtrig_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.enabled = !!e.target.checked;
    if (!s.enabled) stopEmotionLoop();
    saveSettings();
  });

  root.querySelector('#sfxtrig_scan_mode')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.scanMode = e.target.value;
    saveSettings();
    renderUI(root);
  });

  root.querySelector('#sfxtrig_tag_start')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.tagDelimiters = s.tagDelimiters || {};
    s.tagDelimiters.start = ((e.target.value || '|').toString()).slice(0, 3);
    saveSettings();
  });

  root.querySelector('#sfxtrig_tag_end')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.tagDelimiters = s.tagDelimiters || {};
    s.tagDelimiters.end = ((e.target.value || '|').toString()).slice(0, 3);
    saveSettings();
  });


  root.querySelector('#sfxtrig_realtime_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.realtimeEnabled = !!e.target.checked;
    saveSettings();
  });

  root.querySelector('#sfxtrig_realtime_debounce')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.realtimeDebounceMs = safeInt(e.target.value, 120);
    saveSettings();
  });

  root.querySelector('#sfxtrig_fuzzy_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.fuzzyEnabled = !!e.target.checked;
    saveSettings();
  });

  root.querySelector('#sfxtrig_fuzzy_threshold')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.fuzzyThreshold = clamp01(e.target.value);
    root.querySelector('#sfxtrig_fuzzy_threshold_val').textContent = String(s.fuzzyThreshold);
    const c = root.querySelector('#sfxtrig_fuzzy_threshold_counter');
    if (c) c.value = String(s.fuzzyThreshold);
    saveSettings();
  });

  root.querySelector('#sfxtrig_fuzzy_threshold_counter')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.fuzzyThreshold = clamp01(e.target.value);
    const r = root.querySelector('#sfxtrig_fuzzy_threshold');
    if (r) r.value = String(s.fuzzyThreshold);
    root.querySelector('#sfxtrig_fuzzy_threshold_val').textContent = String(s.fuzzyThreshold);
    saveSettings();
  });

  root.querySelector('#sfxtrig_global_volume')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.globalVolume = clamp01(e.target.value);
    root.querySelector('#sfxtrig_global_volume_val').textContent = String(s.globalVolume);
    const c = root.querySelector('#sfxtrig_global_volume_counter');
    if (c) c.value = String(s.globalVolume);
    saveSettings();
  });

  root.querySelector('#sfxtrig_global_volume_counter')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.globalVolume = clamp01(e.target.value);
    const r = root.querySelector('#sfxtrig_global_volume');
    if (r) r.value = String(s.globalVolume);
    root.querySelector('#sfxtrig_global_volume_val').textContent = String(s.globalVolume);
    saveSettings();
  });

  root.querySelector('#sfxtrig_multi_sound_mode')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.multiSoundMode = e.target.value;
    saveSettings();
  });

  root.querySelector('#sfxtrig_max_sounds')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.maxSoundsPerMessage = safeInt(e.target.value, 3);
    saveSettings();
  });

  root.querySelector('#sfxtrig_global_cooldown')?.addEventListener('input', (e) => {
    const s = getSettings();
    s.globalCooldownMs = safeInt(e.target.value, 150);
    saveSettings();
  });

  // Emotion toggles
  root.querySelector('#sfxtrig_bg_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.playBackgroundTriggers = !!e.target.checked;
    saveSettings();
  });

  root.querySelector('#sfxtrig_bg_global_cooldown')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.backgroundGlobalCooldownMs = safeInt(e.target.value, 250);
    saveSettings();
  });

  root.querySelector('#sfxtrig_bg_multi_mode')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.backgroundMultiMode = e.target.value;
    saveSettings();
  });

  // Custom Sprite Packs toggles
  root.querySelector('#sfxtrig_spack_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.playSpritePackTriggers = !!e.target.checked;
    // If disabled, clear the on-screen sprite.
    if (!s.playSpritePackTriggers) clearCustomSpriteLayer();
    saveSettings();
  });

  root.querySelector('#sfxtrig_spack_global_cooldown')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.spritePackGlobalCooldownMs = safeInt(e.target.value, 250);
    saveSettings();
  });

  // Sprite toggles
  root.querySelector('#sfxtrig_sprite_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.playSpriteTriggers = !!e.target.checked;
    saveSettings();
  });

  root.querySelector('#sfxtrig_sprite_global_cooldown')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.spriteGlobalCooldownMs = safeInt(e.target.value, 250);
    saveSettings();
  });

  root.querySelector('#sfxtrig_sprite_apply_delay')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.spriteApplyDelayMs = safeInt(e.target.value, 180);
    saveSettings();
  });

  root.querySelector('#sfxtrig_sprite_multi_mode')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.spriteMultiMode = e.target.value;
    saveSettings();
  });

// Sprite lock
root.querySelector('#sfxtrig_sprite_lock_enabled')?.addEventListener('change', (e) => {
  const s = getSettings();
  s.spriteLockEnabled = !!e.target.checked;
  // If turning off lock, stop the loop
  if (!s.spriteLockEnabled) clearSpriteLock();
  saveSettings();
});

root.querySelector('#sfxtrig_sprite_lock_duration')?.addEventListener('change', (e) => {
  const s = getSettings();
  s.spriteLockDurationMs = safeInt(e.target.value, 0);
  saveSettings();
});

root.querySelector('#sfxtrig_sprite_lock_interval')?.addEventListener('change', (e) => {
  const s = getSettings();
  s.spriteLockReapplyIntervalMs = safeInt(e.target.value, 450);
  saveSettings();
});

root.querySelector('#sfxtrig_sprite_unlock')?.addEventListener('click', () => {
  clearSpriteLock();
  alert('Sprite lock cleared ✅');
});

  root.querySelector('#sfxtrig_emotion_enabled')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.playEmotionSounds = !!e.target.checked;
    if (!s.playEmotionSounds) stopEmotionLoop();
    saveSettings();
  });

  root.querySelector('#sfxtrig_emotion_change_only')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.playEmotionOnChangeOnly = !!e.target.checked;
    saveSettings();
  });

  root.querySelector('#sfxtrig_emotion_source')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.emotionSource = e.target.value;
    saveSettings();
  });

  // Keyword triggers toolbar
  root.querySelector('#sfxtrig_add_keyword')?.addEventListener('click', () => {
    const s = getSettings();
    const taken = new Set((s.triggers ?? []).map(t => t.id));
    let id;
    do {
      id = `kw_${Math.random().toString(16).slice(2, 10)}`;
    } while (taken.has(id));

    s.triggers.push({
      id,
      title: '',
      active: true,
      keywords: [],
      soundPack: SOUND_PACK_CUSTOM,
      src: '',
      audioDataUrl: '',
      volume: 1.0,
      repeatCount: 1,
      cooldownMs: 0,
      requirePipes: true,
    });

    expandedKeywordIds.add(id);
    saveSettings();
    renderUI(root);
  });

  root.querySelector('#sfxtrig_keyword_refresh')?.addEventListener('click', () => {
    renderUI(root);
  });

  root.querySelector('#sfxtrig_keyword_search')?.addEventListener('input', (e) => {
    keywordSearchTerm = e.target.value ?? '';
    renderKeywordCards(root);
  });

  // Sound pack management
  root.querySelector('#sfxtrig_scan_sounds')?.addEventListener('click', async () => {
    await loadBundledSoundPacks();
    const packs = await scanSoundsFolderWithPicker();
    if (packs) {
      renderUI(root);
    }
  });

  root.querySelector('#sfxtrig_reload_packs')?.addEventListener('click', async () => {
    bundledSoundPacks = null;
    await loadBundledSoundPacks();
    renderUI(root);
  });
  // Background packs (scene)
  root.querySelector('#sfxtrig_bg_scan_picker')?.addEventListener('click', async () => {
    await scanExtensionBackgroundsWithPicker(root);
    renderUI(root);
  });

  root.querySelector('#sfxtrig_bg_create_pack')?.addEventListener('click', () => {
    openBgPackModal(root, null);
  });

  root.querySelector('#sfxtrig_bg_refresh')?.addEventListener('click', () => {
    renderUI(root);
  });

  // Sync = re-scan the background folder (useful after dropping new files)
  root.querySelector('#sfxtrig_bg_sync')?.addEventListener('click', async () => {
    await scanExtensionBackgroundsWithPicker(root);
    renderUI(root);
  });

  root.querySelector('#sfxtrig_bg_search')?.addEventListener('input', (e) => {
    bgSearchTerm = e.target.value ?? '';
    renderBackgroundCards(root);
  });

  // Custom Sprite packs
  root.querySelector('#sfxtrig_spack_scan_picker')?.addEventListener('click', async () => {
    await scanExtensionSpritesWithPicker(root);
    renderUI(root);
  });


  const bindSpriteLibKind = (key, arrName) => {
    const sel = root.querySelector('#sfxtrig_spack_lib_' + key);
    const btnAdd = root.querySelector('#sfxtrig_spack_lib_' + key + '_add');
    const btnRen = root.querySelector('#sfxtrig_spack_lib_' + key + '_rename');
    const btnDel = root.querySelector('#sfxtrig_spack_lib_' + key + '_del');
    sel?.addEventListener('change', () => {
      spriteLibUiSelection[key] = (sel.value ?? '').toString();
    });
    btnAdd?.addEventListener('click', async () => {
      const res = await openSpriteLibEditorModal({ title: 'Add custom ' + key });
      if (!res) return;
      const s = getSettings();
      ensureSpriteLibraries(s);
      const arr = s.spriteLibraries[arrName];
      arr.push({ id: 'lib_' + uid(), name: res.name, prefix: res.prefix });
      saveSettings();
      renderUI(root);
    });
    btnRen?.addEventListener('click', async () => {
      const id = (sel?.value ?? '').toString();
      if (!id) return;
      const s = getSettings();
      ensureSpriteLibraries(s);
      const arr = s.spriteLibraries[arrName];
      const e = arr.find(x => (x?.id ?? '').toString() == id);
      if (!e) return;
      const res = await openSpriteLibEditorModal({ title: 'Rename custom ' + key, name: (e.name ?? ''), prefix: (e.prefix ?? '') });
      if (!res) return;
      e.name = res.name;
      e.prefix = res.prefix;
      saveSettings();
      renderUI(root);
    });
    btnDel?.addEventListener('click', async () => {
      const id = (sel?.value ?? '').toString();
      if (!id) return;
      if (!confirm('Delete this ' + key + ' entry? It will be removed from all sprites that use it.')) return;
      const s = getSettings();
      ensureSpriteLibraries(s);
      deleteSpriteLibEntryAndClearUsages(s, arrName, id);
      saveSettings();
      renderUI(root);
    });
  };
  bindSpriteLibKind('action', 'actions');
  bindSpriteLibKind('pose', 'poses');
  bindSpriteLibKind('clothes', 'clothes');


  root.querySelector('#sfxtrig_spack_create_pack')?.addEventListener('click', () => {
    openSpritePackModal(root, null);
  });

  root.querySelector('#sfxtrig_spack_refresh')?.addEventListener('click', () => {
    renderUI(root);
  });

  root.querySelector('#sfxtrig_spack_sync')?.addEventListener('click', async () => {
    await scanExtensionSpritesWithPicker(root);
    renderUI(root);
  });

  root.querySelector('#sfxtrig_spack_search')?.addEventListener('input', (e) => {
    spritePackSearchTerm = e.target.value ?? '';
    renderSpriteLibrariesUI(root);
  renderSpritePackCards(root);
  });
  root.querySelector('#sfxtrig_add_sprite')?.addEventListener('click', () => {
    const s = getSettings();
    const id = `sp_${uid()}`;
    (s.spriteTriggers ??= []).push({
      id,
      title: '',
      active: true,
      keywords: [''],
      expressionName: '',
      expressionLabel: '',
      requirePipes: false,
      applyDelayMs: null,
      spriteFolderOverride: '',
      savedSpriteHolder: null,
      savedChatLayout: null,
    });
    expandedSpriteIds.add(id);
    saveSettings();
    // Re-render the whole UI so the new card is immediately visible without a manual refresh.
    renderUI(root);
    requestAnimationFrame(() => {
      root.querySelector(`.sfxtrig-entry[data-kind="sprite"][data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
    });
  });


  root.querySelector('#sfxtrig_add_emotion')?.addEventListener('click', () => {
    const s = getSettings();
    const id = `emo_${Math.random().toString(16).slice(2, 10)}`;
    s.emotionTriggers.push({
      id,
      title: '',
      active: true,
      requirePipes: false,
      keywords: [''],
      soundPack: SOUND_PACK_CUSTOM,
      src: '',
      audioDataUrl: '',
      volume: 0.8,
      repeatCount: 1,
      cooldownMs: 1400,
    });
    expandedEmotionIds.add(id);
    saveSettings();
    renderUI(root);
  });

  root.querySelector('#sfxtrig_emotion_refresh')?.addEventListener('click', () => {
    renderUI(root);
  });

  root.querySelector('#sfxtrig_emotion_search')?.addEventListener('input', (e) => {
    emotionSearchTerm = e.target.value ?? '';
    renderEmotionCards(root);
  });

  // Export / Import
  root.querySelector('#sfxtrig_export')?.addEventListener('click', async () => {
    const s = getSettings();
    const payload = JSON.stringify(s, null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      alert('SFX Triggers: settings copied to clipboard ✅');
    } catch {
      prompt('Copy settings JSON:', payload);
    }
  });

  root.querySelector('#sfxtrig_import')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = JSON.parse(text);
      const { extensionSettings } = SillyTavern.getContext();
      extensionSettings[MODULE_NAME] = imported;
      saveSettings();
      renderUI(root);
      alert('SFX Triggers: imported ✅');
    } catch (err) {
      console.error(err);
      alert('SFX Triggers: failed to import JSON (see console).');
    } finally {
      e.target.value = '';
    }
  });

  // Unlock audio button
  root.querySelector('#sfxtrig_unlock_audio')?.addEventListener('click', async () => {
    const ok = await tryUnlockAudio();
    alert(ok ? 'Audio unlocked ✅' : 'Audio unlock failed. Interact with the page, then try again.');
  });

  // Delegate actions + keyword entry UI (drawer / active toggle)
  root.addEventListener('click', (e) => {
    const getExpandedSet = (kind) => {
      if (kind === 'background') return expandedBgIds;
      if (kind === 'spritepack') return expandedSpritePackIds;
      if (kind === 'sprite') return expandedSpriteIds;
      if (kind === 'emotion') return expandedEmotionIds;
      return expandedKeywordIds;
    };

    const renderKind = (kind) => {
      if (kind === 'background') return renderBackgroundCards(root);
      if (kind === 'spritepack') return renderSpritePackCards(root);
      if (kind === 'sprite') return renderSpriteCards(root);
      if (kind === 'emotion') return renderEmotionCards(root);
      return renderKeywordCards(root);
    };

    // Drawer toggle (all kinds)
    const toggle = e.target?.closest?.('.sfxtrig-entry .inline-drawer-toggle');
    if (toggle) {
      const entry = toggle.closest('.sfxtrig-entry');
      const id = entry?.getAttribute('data-id');
      const kind = entry?.getAttribute('data-kind') || 'keyword';
      const content = entry?.querySelector?.('.inline-drawer-content');
      if (!id || !content) return;

      const isOpen = content.style.display !== 'none';
      const set = getExpandedSet(kind);

      if (!isOpen) {
        content.style.display = '';
        set.add(id);
        toggle.classList.remove('fa-circle-chevron-down', 'down');
        toggle.classList.add('fa-circle-chevron-up', 'up');
      } else {
        content.style.display = 'none';
        set.delete(id);
        toggle.classList.remove('fa-circle-chevron-up', 'up');
        toggle.classList.add('fa-circle-chevron-down', 'down');
      }
      return;
    }

    // Expand/Collapse all entries (toolbars)
    const expAllBtn = e.target?.closest?.('#sfxtrig_kw_expand_all, #sfxtrig_kw_collapse_all, #sfxtrig_bg_expand_all, #sfxtrig_bg_collapse_all, #sfxtrig_spack_expand_all, #sfxtrig_spack_collapse_all, #sfxtrig_sp_expand_all, #sfxtrig_sp_collapse_all, #sfxtrig_em_expand_all, #sfxtrig_em_collapse_all');
    if (expAllBtn && expAllBtn.id) {
      const s = getSettings();
      const id = expAllBtn.id;

      const expandAll = (set, list) => {
        set.clear();
        for (const t of list) set.add(t.id);
      };

      if (id === 'sfxtrig_kw_expand_all') {
        expandAll(expandedKeywordIds, (s.triggers ?? []));
        renderKeywordCards(root);
      } else if (id === 'sfxtrig_kw_collapse_all') {
        expandedKeywordIds.clear();
        renderKeywordCards(root);
      } else if (id === 'sfxtrig_bg_expand_all') {
        expandAll(expandedBgIds, s.backgroundPacks);
        renderBackgroundCards(root);
      } else if (id === 'sfxtrig_bg_collapse_all') {
        expandedBgIds.clear();
        renderBackgroundCards(root);
      } else if (id === 'sfxtrig_spack_expand_all') {
        expandAll(expandedSpritePackIds, (s.spritePacks ?? []));
        renderSpriteLibrariesUI(root);
  renderSpritePackCards(root);
      } else if (id === 'sfxtrig_spack_collapse_all') {
        expandedSpritePackIds.clear();
        renderSpriteLibrariesUI(root);
  renderSpritePackCards(root);
      } else if (id === 'sfxtrig_sp_expand_all') {
        expandAll(expandedSpriteIds, s.spriteTriggers);
        renderSpriteCards(root);
      } else if (id === 'sfxtrig_sp_collapse_all') {
        expandedSpriteIds.clear();
        renderSpriteCards(root);
      } else if (id === 'sfxtrig_em_expand_all') {
        expandAll(expandedEmotionIds, s.emotionTriggers);
        renderEmotionCards(root);
      } else if (id === 'sfxtrig_em_collapse_all') {
        expandedEmotionIds.clear();
        renderEmotionCards(root);
      }
      return;
    }

    // Active toggle (all kinds)
    const kill = e.target?.closest?.('.sfxtrig-entry .sfxtrig-killSwitch');
    if (kill) {
      const entry = kill.closest('.sfxtrig-entry');
      const id = entry?.getAttribute('data-id');
      const kind = entry?.getAttribute('data-kind') || 'keyword';
      if (!id) return;
      const s = getSettings();
      const list = (kind === 'emotion') ? s.emotionTriggers
        : (kind === 'background') ? (s.backgroundPacks ?? [])
        : (kind === 'spritepack') ? (s.spritePacks ?? [])
        : (kind === 'sprite') ? (s.spriteTriggers ?? [])
        : (s.triggers ?? []);
      const t = list.find(x => x.id === id);
      if (!t) return;
      t.active = !(t.active !== false);
      saveSettings();
      renderKind(kind);
      return;
    }

    // Generic actions (buttons or icons)
    const btn = e.target?.closest?.('[data-action][data-kind][data-id]');
    if (!btn) return;

    // Prevent clicks on action buttons from bubbling into other UI handlers
    // (e.g. inline-drawer header toggles) and accidentally collapsing packs.
    try {
      e.preventDefault?.();
      e.stopPropagation?.();
    } catch {}

    const kind = btn.getAttribute('data-kind');
    const id = btn.getAttribute('data-id');
    const action = btn.getAttribute('data-action');

    if (!kind || !id || !action) return;

    const s = getSettings();
    const list = (kind === 'emotion') ? s.emotionTriggers
    : (kind === 'background') ? (s.backgroundPacks ?? [])
    : (kind === 'spritepack') ? (s.spritePacks ?? [])
    : (kind === 'sprite') ? (s.spriteTriggers ?? [])
    : s.triggers;
    const idx = list.findIndex(t => t.id === id);
    if (idx === -1) return;

    // Background pack specific actions
    if (kind === 'background' && action === 'edit_pack') {
      openBgPackModal(root, id);
      return;
    }

    // Custom Sprite Pack actions
    if (kind === 'spritepack' && action === 'edit') {
      openSpritePackModal(root, id);
      return;
    }
    if (kind === 'spritepack' && action === 'remove_sprite_item') {
      const spriteLabel = btn.getAttribute('data-sprite-label') || '';
      if (!spriteLabel) return;
      const pack = list[idx];
      pack.items = (pack.items ?? []).filter(x => (x?.spriteLabel ?? '') !== spriteLabel);
      saveSettings();
      renderSpriteLibrariesUI(root);
  renderSpritePackCards(root);
      return;
    }
    if (kind === 'background' && action === 'remove_bg_item') {
      const bgLabel = btn.getAttribute('data-bg-label') || '';
      if (!bgLabel) return;
      const pack = list[idx];
      pack.items = (pack.items ?? []).filter(x => (x?.backgroundLabel ?? '') !== bgLabel);
      saveSettings();
      renderBackgroundCards(root);
      return;
    }

    if (action === 'delete') {
      list.splice(idx, 1);
      saveSettings();
      renderUI(root);
      return;
    }

    if (action === 'duplicate') {
      const src = list[idx];
      const taken = new Set(list.map(x => x.id));
      let newId;
      do {
        newId = `${src.id}_copy_${Math.random().toString(16).slice(2, 6)}`;
      } while (taken.has(newId));

      const copy = structuredClone(src);
      copy.id = newId;
      if (Object.hasOwn(copy, 'title')) {
        copy.title = (copy.title ? `${copy.title} (copy)` : 'Copy');
      }
      list.splice(idx + 1, 0, copy);
      getExpandedSet(kind).add(newId);
      saveSettings();
      renderUI(root);
      return;
    }

    if (action === 'test') {
      if (kind === 'background') {
        try {
          const bgLabel = btn.getAttribute('data-bg-label') || (list[idx]?.items?.[0]?.backgroundLabel ?? '');
          if (bgLabel) {
            const pack = list[idx];
            const item = (pack?.items ?? []).find(i => (i?.backgroundLabel ?? '') === bgLabel) || pack?.items?.[0];
            const url = (item?.backgroundUrl ?? '').toString().trim() || getBgUrlByLabel(bgLabel);
            if (url) setBackgroundByUrl(url);
            else setBackgroundByName(bgLabel).catch(() => {});

            // Also test overlay (if configured)
            const ovLabel = (item?.overlayLabel ?? '').toString().trim();
            const ovPlace = (item?.overlayPlacement ?? 'none').toString();
            const ovUrl = (item?.overlayUrl ?? '').toString().trim() || getOverlayUrlByLabel(ovLabel);
            if (ovUrl && ovPlace && ovPlace !== 'none') applySceneOverlay(ovUrl, ovPlace);
            else clearSceneOverlays();

            // Apply saved sprite location for this background (if any)
            applySavedSpriteLocationForBackground(pack, bgLabel);
          }
        } catch (e) { console.warn(e); }
      } else if (kind === 'spritepack') {
        try {
          const spriteLabel = btn.getAttribute('data-sprite-label') || (list[idx]?.items?.[0]?.spriteLabel ?? '');
          if (!spriteLabel) return;
          const url = getSpriteUrlByLabel(spriteLabel);
          if (url) applyCustomSprite(url);
        } catch (e) { console.warn(e); }
      } else if (kind === 'sprite') {
        try {
          const expr = pickSpriteExpression(list[idx]) || list[idx].id;
          setSpriteExpressionByName(expr).catch(() => {});
        } catch (e) { console.warn(e); }
      } else if (kind === 'spritepack') {
        try {
          const spriteLabel = btn.getAttribute('data-sprite-label') || (list[idx]?.items?.[0]?.spriteLabel ?? '');
          const url = getSpriteUrlByLabel(spriteLabel);
          if (url) applyCustomSpriteMedia(url);
        } catch (e) { console.warn(e); }
      } else {
        enqueuePlay(() => playTriggerSound(list[idx]));
      }
      return;
    }

    if (action === 'pick_overlay' && kind === 'background') {
      try {
        const bgLabel = btn.getAttribute('data-bg-label') || '';
        const pack = list[idx];
        const item = (pack?.items ?? []).find(i => (i?.backgroundLabel ?? '') === bgLabel);
        if (!item) return;
        openOverlayPickModal(root, item.overlayLabel || '', (picked) => {
          item.overlayLabel = (picked ?? '').toString();
          // If user picked an overlay but placement was none, default to behind sprite
          if ((item.overlayLabel ?? '').toString().trim() && (item.overlayPlacement ?? 'none') === 'none') {
            item.overlayPlacement = 'back';
          }
          saveSettings();
          renderUI(root);
        });
      } catch (e) { console.warn(e); }
      return;
    }

    if (action === 'save_sprite_loc' && kind === 'background') {
      try {
        const bgLabel = btn.getAttribute('data-bg-label') || '';
        const pack = list[idx];
        const item = findBackgroundItem(pack, bgLabel);
        if (!item) return;
        const rect = getCustomSpriteRect();
        if (!rect) {
          toastr?.warning?.('No custom sprite is currently visible to save its location.');
          return;
        }
        item.spriteLoc = rect;
        saveSettings();
        renderBackgroundCards(root);
        toastr?.success?.('Saved sprite location for this background.');
      } catch (e) { console.warn(e); }
      return;
    }

    if (action === 'apply_sprite_loc' && kind === 'background') {
      try {
        const bgLabel = btn.getAttribute('data-bg-label') || '';
        const pack = list[idx];
        const item = findBackgroundItem(pack, bgLabel);
        if (!item?.spriteLoc) {
          toastr?.info?.('No saved sprite location for this background.');
          return;
        }
        applyCustomSpriteRect(item.spriteLoc);
      } catch (e) { console.warn(e); }
      return;
    }

    if (action === 'clear_overlay' && kind === 'background') {
      try {
        const bgLabel = btn.getAttribute('data-bg-label') || '';
        const pack = list[idx];
        const item = (pack?.items ?? []).find(i => (i?.backgroundLabel ?? '') === bgLabel);
        if (!item) return;
        item.overlayLabel = '';
        item.overlayPlacement = 'none';
        saveSettings();
        clearSceneOverlays();
        renderUI(root);
      } catch (e) { console.warn(e); }
      return;
    }
  });

  root.addEventListener('change', async (e) => {
    const input = e.target;
    const row = input?.closest?.('[data-kind][data-id]');
    if (!row) return;

    const kind = row.getAttribute('data-kind');
    const id = row.getAttribute('data-id');
    const field = input.getAttribute('data-field');

    const s = getSettings();
    const list = (kind === 'emotion') ? s.emotionTriggers
      : (kind === 'background') ? (s.backgroundPacks ?? [])
      : (kind === 'spritepack') ? (s.spritePacks ?? [])
      : (kind === 'sprite') ? (s.spriteTriggers ?? [])
      : s.triggers;
    const t = list.find(x => x.id === id);
    if (!t) return;

    if (field === 'requirePipes') {
      t.requirePipes = !!input.checked;
      saveSettings();
      return;
    }

    // Background packs (scene)
    if (kind === 'background' && field === 'caseSensitive') {
      t.caseSensitive = !!input.checked;
      saveSettings();
      return;
    }

    // Custom Sprite Packs
    if (kind === 'spritepack' && field === 'caseSensitive') {
      t.caseSensitive = !!input.checked;
      saveSettings();
      return;
    }
    if (kind === 'spritepack' && field === 'spriteKeys') {
      const spriteLabel = input.getAttribute('data-sprite-label') || '';
      if (!spriteLabel) return;
      const items = Array.isArray(t.items) ? t.items : [];
      const it = items.find(x => (x?.spriteLabel ?? '') === spriteLabel);
      if (!it) return;
      it.keys = (input.value ?? '').toString();
      t.items = items;
      saveSettings();
      return;
    }

    if (kind === 'spritepack' && (field === 'spriteAction' || field === 'spritePose' || field === 'spriteClothes' || field === 'spriteIdle' || field === 'spriteReturnIdleMs')) {
      const spriteLabel = input.getAttribute('data-sprite-label') || '';
      if (!spriteLabel) return;
      const items = Array.isArray(t.items) ? t.items : [];
      const it = items.find(x => (x?.spriteLabel ?? '') === spriteLabel);
      if (!it) return;
      const val = (input.value ?? '').toString();
      if (field === 'spriteAction') it.actionId = val;
      if (field === 'spritePose') it.poseId = val;
      if (field === 'spriteClothes') it.clothesId = val;
      if (field === 'spriteIdle') it.idleSpriteLabel = val;
      if (field === 'spriteReturnIdleMs') it.returnToIdleMs = safeInt(val, 0);
      t.items = items;
      saveSettings();
      // Update preview without re-rendering
      try {
        const sp = input.closest('.sfxtrig-bg-item')?.querySelector('[data-role="spriteKeysPreview"][data-sprite-label="' + CSS.escape(spriteLabel) + '"]');
        if (sp) {
          const s2 = getSettings();
          const p2 = (Array.isArray(s2.spritePacks) ? s2.spritePacks : []).find(pp => pp?.id === t.id);
          const it2 = (p2?.items ?? []).find(x => (x?.spriteLabel ?? '') === spriteLabel);
          sp.textContent = spriteItemRequiredPreview(s2, it2);
        }
      } catch {}
      return;
    }
    if (kind === 'spritepack' && field === 'itemEnabled') {
      const spriteLabel = input.getAttribute('data-sprite-label') || '';
      if (!spriteLabel) return;
      const items = Array.isArray(t.items) ? t.items : [];
      const it = items.find(x => (x?.spriteLabel ?? '') === spriteLabel);
      if (!it) return;
      it.enabled = !!input.checked;
      t.items = items;
      saveSettings();
      return;
    }
    if (kind === 'background' && field === 'requireBgKey') {
      t.requireBgKey = !!input.checked;
      saveSettings();
      return;
    }
    if (kind === 'background' && field === 'bgKey') {
      const bgLabel = input.getAttribute('data-bg-label') || '';
      if (!bgLabel) return;
      const items = Array.isArray(t.items) ? t.items : [];
      const it = items.find(x => (x?.backgroundLabel ?? '') === bgLabel);
      if (!it) return;
      it.key = (input.value ?? '').toString().trim();
      t.items = items;
      saveSettings();
      return;
    }

    if (kind === 'background' && field === 'overlayPlacement') {
      const bgLabel = input.getAttribute('data-bg-label') || '';
      if (!bgLabel) return;
      const items = Array.isArray(t.items) ? t.items : [];
      const it = items.find(x => (x?.backgroundLabel ?? '') === bgLabel);
      if (!it) return;
      it.overlayPlacement = (input.value ?? 'none').toString();
      t.items = items;
      saveSettings();
      return;
    }

    if (kind === 'background' && field === 'overlayLabel') {
      const bgLabel = input.getAttribute('data-bg-label') || '';
      if (!bgLabel) return;
      const items = Array.isArray(t.items) ? t.items : [];
      const it = items.find(x => (x?.backgroundLabel ?? '') === bgLabel);
      if (!it) return;
      it.overlayLabel = (input.value ?? '').toString().trim();
      // If user types an overlay and placement is none, default to behind sprite
      if (it.overlayLabel && (it.overlayPlacement ?? 'none') === 'none') it.overlayPlacement = 'back';
      t.items = items;
      saveSettings();
      return;
    }

    if (field === 'title') {
      t.title = input.value.toString();
      saveSettings();
      return;
    }

    if (field === 'tagStart') {
      s.tagDelimiters = s.tagDelimiters || { start: '|', end: '|' };
      s.tagDelimiters.start = input.value.toString() || '|';
      saveSettings();
      renderUI(root);
      return;
    }

    if (field === 'tagEnd') {
      s.tagDelimiters = s.tagDelimiters || { start: '|', end: '|' };
      s.tagDelimiters.end = input.value.toString() || '|';
      saveSettings();
      renderUI(root);
      return;
    }

    if (field === 'keywords') {
      t.keywords = input.value.split(',').map(x => x.trim()).filter(x => x.length > 0);
      saveSettings();
      return;
    }

    if (field === 'soundPack') {
      t.soundPack = (input.value || SOUND_PACK_CUSTOM).toString();
      saveSettings();
      // Re-render to show/hide custom src field
      renderUI(root);
      return;
    }

    if (field === 'src') {
      t.src = input.value.trim();
      if (t.src) t.audioDataUrl = '';
      t.soundPack = inferSoundPackFromSrc(t.src);
      saveSettings();
      return;
    }

    if (field === 'volume') {
      t.volume = clamp01(input.value);
      saveSettings();
      return;
    }

    if (field === 'repeatCount') {
      t.repeatCount = safeInt(input.value, 1);
      saveSettings();
      return;
    }

    if (field === 'cooldownMs') {
      t.cooldownMs = Math.max(0, safeInt(input.value, 0));
      saveSettings();
      return;
    }

    if (field === 'backgroundName') {
      // Background label/name to search in ST backgrounds list
      t.backgroundName = input.value.toString().trim();
      saveSettings();
      return;
    }

    if (field === 'expressionName') {
      // Expression label/name to set via /emote
      t.expressionName = input.value.toString().trim();
      saveSettings();
      return;
    }

    if (field === 'file') {
      // Inline audio import (stores base64 in settings) - best for small SFX
      const file = input.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        t.audioDataUrl = reader.result?.toString() ?? '';
        t.src = '';
        saveSettings();
        renderUI(root);
      };
      reader.readAsDataURL(file);
      input.value = '';
      return;
    }
  });

  // Live-update slider value badges
  root.addEventListener('input', (e) => {
    const input = e.target;
    const field = input?.getAttribute?.('data-field');
    if (!field) return;
    if (field !== 'volume' && field !== 'repeatCount' && field !== 'cooldownMs') return;

    const row = input?.closest?.('[data-kind][data-id]');
    if (!row) return;
    const out = row.querySelector?.(`[data-out="${field}"]`);
    if (!out) return;

    if (field === 'volume') {
      out.textContent = clamp01(input.value).toFixed(2);
    } else {
      out.textContent = String(Math.max(0, safeInt(input.value, 0)));
    }
  });
}

function renderTable(root, kind) {
  const s = getSettings();
  const list = (kind === 'emotion') ? s.emotionTriggers
    : (kind === 'background') ? (s.backgroundTriggers ?? [])
    : (kind === 'sprite') ? (s.spriteTriggers ?? [])
    : s.triggers;
  const tbody = root.querySelector(
    kind === 'emotion' ? '#sfxtrig_emotion_tbody'
    : kind === 'background' ? '#sfxtrig_bg_tbody'
    : kind === 'sprite' ? '#sfxtrig_sprite_tbody'
    : '#sfxtrig_keyword_tbody'
  );
  if (!tbody) return;

  tbody.innerHTML = '';
  for (const t of list) {
    const tr = document.createElement('tr');
    tr.setAttribute('data-kind', kind);
    tr.setAttribute('data-id', t.id);

    const kw = (Array.isArray(t.keywords) ? t.keywords : []).join(', ');

    // Common cells
    const pipesCell = (kind === 'emotion')
      ? '<td></td>'
      : `<td style="text-align:center;"><input type="checkbox" class="sfxtrig-input" data-field="requirePipes" ${t.requirePipes ? 'checked' : ''} title="Only trigger on |tokens|"></td>`;

    const repeatCell = (kind === 'emotion')
      ? `<td><input class="sfxtrig-input" data-field="repeatCount" type="number" min="0" step="1" value="${safeInt(t.repeatCount, 1)}" title="Repeat count for emotion SFX. 0 = infinite loop"></td>`
      : '<td></td>';

    if (kind === 'background') {
      tr.innerHTML = `
        <td class="sfxtrig-col-id"><code>${t.id}</code></td>
        ${pipesCell}
        <td><input class="sfxtrig-input" data-field="keywords" value="${escapeHtml(kw)}" placeholder="escuela, bosque, cueva"></td>
        <td><input class="sfxtrig-input" data-field="backgroundName" value="${escapeHtml(t.backgroundName ?? '')}" placeholder="nombre del fondo (label)"></td>
        <td><input class="sfxtrig-input" data-field="cooldownMs" type="number" min="0" step="50" value="${safeInt(t.cooldownMs, 1500)}"></td>
        <td class="sfxtrig-actions">
          <button class="menu_button" data-action="test" data-kind="${kind}" data-id="${t.id}">Test</button>
          <button class="menu_button" data-action="delete" data-kind="${kind}" data-id="${t.id}">Delete</button>
        </td>
      `;
      tbody.appendChild(tr);
      continue;
    }

    if (kind === 'sprite') {
      const expr = escapeHtml(t.expressionName ?? '');
      tr.innerHTML = `
        <td class="sfxtrig-col-id"><code>${t.id}</code></td>
        ${pipesCell}
        <td><input class="sfxtrig-input" data-field="keywords" value="${escapeHtml(kw)}" placeholder="patalear, correr, reir"></td>
        <td><input class="sfxtrig-input" data-field="expressionName" value="${expr}" placeholder="expression label (e.g. patalear)"></td>
        <td><input class="sfxtrig-input" data-field="cooldownMs" type="number" min="0" step="50" value="${safeInt(t.cooldownMs, 1200)}"></td>
        <td class="sfxtrig-actions">
          <button class="menu_button" data-action="test" data-kind="${kind}" data-id="${t.id}">Test</button>
          <button class="menu_button" data-action="delete" data-kind="${kind}" data-id="${t.id}">Delete</button>
        </td>
      `;
      tbody.appendChild(tr);
      continue;
    }

    if (kind === 'keyword') {
      const selPack = (t.soundPack ?? SOUND_PACK_CUSTOM).toString();
      const filesCount = (selPack && selPack !== SOUND_PACK_CUSTOM) ? getSoundPackFiles(selPack).length : 0;
      const packLabel = (selPack === SOUND_PACK_ROOT) ? '(root) sounds/' : selPack;
      const inlineNote = t.audioDataUrl ? 'Inline audio is set and takes priority.' : '';
      const customStyle = (selPack === SOUND_PACK_CUSTOM || !selPack) ? '' : 'style="display:none"';
      tr.innerHTML = `
        <td class="sfxtrig-col-id"><code>${t.id}</code></td>
        ${pipesCell}
        <td><input class="sfxtrig-input" data-field="keywords" value="${escapeHtml(kw)}" placeholder="golpe, impacto, punch"></td>
        <td>
          <select class="sfxtrig-input" data-field="soundPack">
            ${renderSoundPackOptions(selPack)}
          </select>
          <input class="sfxtrig-input" data-field="src" value="${escapeHtml(t.src ?? '')}" placeholder="sounds/impact_1.wav, sounds/impact_2.wav" ${customStyle}>
          <div class="sfxtrig-pack-meta">
            <small>${inlineNote}</small>
            ${selPack && selPack !== SOUND_PACK_CUSTOM ? `<small>Pack: <code>${escapeHtml(packLabel)}</code> (${filesCount} files)</small>` : `<small>Custom list: comma-separated paths</small>`}
          </div>
          <input class="sfxtrig-input-file" data-field="file" type="file" accept="audio/*" title="Import inline audio (base64)">
        </td>
        <td><input class="sfxtrig-input" data-field="volume" type="number" min="0" max="1" step="0.05" value="${Number(t.volume ?? 1).toFixed(2)}"></td>
        ${repeatCell}
        <td><input class="sfxtrig-input" data-field="cooldownMs" type="number" min="0" step="50" value="${safeInt(t.cooldownMs, 800)}"></td>
        <td class="sfxtrig-actions">
          <button class="menu_button" data-action="test" data-kind="${kind}" data-id="${t.id}">Test</button>
          <button class="menu_button" data-action="delete" data-kind="${kind}" data-id="${t.id}">Delete</button>
        </td>
      `;
    } else {
      const srcLabel = t.audioDataUrl ? '(inline audio)' : (t.src ?? '');
      tr.innerHTML = `
        <td class="sfxtrig-col-id"><code>${t.id}</code></td>
        ${pipesCell}
        <td><input class="sfxtrig-input" data-field="keywords" value="${escapeHtml(kw)}" placeholder="angry, sad, laugh"></td>
        <td>
          <input class="sfxtrig-input" data-field="src" value="${escapeHtml(t.src ?? '')}" placeholder="sounds/emotion_angry_1.wav, sounds/emotion_angry_2.wav">
          <div class="sfxtrig-subnote">Current: ${escapeHtml(srcLabel)}</div>
          <input class="sfxtrig-input-file" data-field="file" type="file" accept="audio/*" title="Import inline audio (base64)">
        </td>
        <td><input class="sfxtrig-input" data-field="volume" type="number" min="0" max="1" step="0.05" value="${Number(t.volume ?? 1).toFixed(2)}"></td>
        ${repeatCell}
        <td><input class="sfxtrig-input" data-field="cooldownMs" type="number" min="0" step="50" value="${safeInt(t.cooldownMs, 800)}"></td>
        <td class="sfxtrig-actions">
          <button class="menu_button" data-action="test" data-kind="${kind}" data-id="${t.id}">Test</button>
          <button class="menu_button" data-action="delete" data-kind="${kind}" data-id="${t.id}">Delete</button>
        </td>
      `;
    }
    tbody.appendChild(tr);
  }
}

function renderKeywordCards(root) {
  const s = getSettings();
  const box = root.querySelector('#sfxtrig_keyword_list');
  if (!box) return;

  const q = (keywordSearchTerm ?? '').toString().trim().toLowerCase();
  const list = Array.isArray(s.triggers) ? s.triggers : [];

  const filtered = !q ? list : list.filter((t) => {
    const title = (t?.title ?? '').toString().toLowerCase();
    const id = (t?.id ?? '').toString().toLowerCase();
    const kws = (Array.isArray(t?.keywords) ? t.keywords.join(',') : '').toLowerCase();
    return title.includes(q) || id.includes(q) || kws.includes(q);
  });

  box.innerHTML = '';

  for (const t of filtered) {
    const kw = (Array.isArray(t.keywords) ? t.keywords : []).join(', ');
    const selPack = (t.soundPack ?? SOUND_PACK_CUSTOM).toString();
    const filesCount = (selPack && selPack !== SOUND_PACK_CUSTOM) ? getSoundPackFiles(selPack).length : 0;
    const packLabel = (selPack === SOUND_PACK_ROOT) ? '(root) sounds/' : selPack;
    const inlineNote = t.audioDataUrl ? 'Inline audio is set and takes priority.' : '';
    const showCustom = (selPack === SOUND_PACK_CUSTOM || !selPack);

    const isOpen = expandedKeywordIds.has(t.id);
    const toggleIcon = isOpen ? 'fa-circle-chevron-up up' : 'fa-circle-chevron-down down';
    const contentStyle = isOpen ? '' : 'display:none;';

    const isActive = (t.active !== false);
    const killIcon = isActive ? 'fa-toggle-on' : 'fa-toggle-off';
    const killDim = isActive ? '' : 'opacity50p';

    const vol = Number(t.volume ?? 1);
    const rc = safeInt(t.repeatCount, 1);
    const cd = safeInt(t.cooldownMs, 0);

    const form = document.createElement('form');
    form.className = 'world_entry_form wi-card-entry sfxtrig-kw-entry sfxtrig-entry';
    form.setAttribute('data-kind', 'keyword');
    form.setAttribute('data-id', t.id);

    form.innerHTML = `
      <div class="inline-drawer wide100p">
        <div class="inline-drawer-header gap5px padding0">
          <div class="gap5px world_entry_thin_controls wide100p alignitemscenter">
            <div class="inline-drawer-toggle fa-fw fa-solid inline-drawer-icon interactable ${toggleIcon}" tabindex="0" role="button"></div>
            <div class="fa-solid ${killIcon} killSwitch sfxtrig-killSwitch ${killDim}" title="Toggle entry's active state" tabindex="0" role="button"></div>
            <div class="flex-container alignitemscenter wide100p">
              <div class="WIEntryTitleAndStatus flex-container flex1 alignitemscenter">
                <div class="flex-container flex1">
                  <textarea class="text_pole" rows="1" data-field="title" placeholder="Entry keyword Name">${escapeHtml(t.title ?? '')}</textarea>
                </div>
</div>
              <div class="WIEnteryHeaderControls flex-container">
                <i class="menu_button duplicate_entry_button fa-solid fa-paste interactable" title="Duplicate entry" tabindex="0" role="button" data-action="duplicate" data-kind="keyword" data-id="${escapeHtml(t.id)}"></i>
                <i class="menu_button delete_entry_button fa-solid fa-trash-can interactable" title="Delete entry" tabindex="0" role="button" data-action="delete" data-kind="keyword" data-id="${escapeHtml(t.id)}"></i>
              </div>
            </div>
          </div>
        </div>

        <div class="inline-drawer-content paddingBottom5px" style="${contentStyle}">
          <div class="sfxtrig-kw-grid">
            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" class="sfxtrig-input" data-field="requirePipes" ${t.requirePipes ? 'checked' : ''}>
              <span>Pipes only</span>
            </label>

            <label>
              Start Pipe
              <input class="text_pole" data-field="tagStart" value="${escapeHtml(getSettings().tagDelimiters?.start ?? '|')}">
            </label>
            <label>
              End Pipe
              <input class="text_pole" data-field="tagEnd" value="${escapeHtml(getSettings().tagDelimiters?.end ?? '|')}">
            </label>

            <label>
              Sound Collection
              <select class="text_pole" data-field="soundPack">
                ${renderSoundPackOptions(selPack)}
              </select>
              <div class="sfxtrig-pack-meta">
                <small>${inlineNote}</small>
                ${selPack && selPack !== SOUND_PACK_CUSTOM ? `<small>Pack: <code>${escapeHtml(packLabel)}</code> (${filesCount} files)</small>` : `<small>Custom list: comma-separated paths</small>`}
              </div>
            </label>
          </div>

          <div class="sfxtrig-kw-grid">
            <label>
              Keywords (comma-separated)
              <textarea class="text_pole" rows="2" data-field="keywords" placeholder="lluvia, gotas">${escapeHtml(kw)}</textarea>
            </label>

            <label style="${showCustom ? '' : 'display:none;'}">
              Custom sources (comma-separated)
              <input class="text_pole" data-field="src" value="${escapeHtml(t.src ?? '')}" placeholder="sounds/impact_1.wav, sounds/impact_2.wav">
              <input class="sfxtrig-input-file" data-field="file" type="file" accept="audio/*" title="Import inline audio (base64)">
            </label>

            <div>
              <small>Volume</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="1" step="0.01" data-field="volume" value="${clamp01(vol)}">
                <span class="sfxtrig-range-val" data-out="volume">${clamp01(vol).toFixed(2)}</span>
              </div>
              <small>Repeats</small>
              <div class="sfxtrig-range">
                <input type="range" min="1" max="5" step="1" data-field="repeatCount" value="${rc}">
                <span class="sfxtrig-range-val" data-out="repeatCount">${rc}</span>
              </div>
              <small>Cooldown ms</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="5000" step="50" data-field="cooldownMs" value="${Math.max(0, cd)}">
                <span class="sfxtrig-range-val" data-out="cooldownMs">${Math.max(0, cd)}</span>
              </div>
            </div>
          </div>

          <div class="flex-container justifySpaceBetween alignitemscenter">
            <button class="menu_button" type="button" data-action="test" data-kind="keyword" data-id="${escapeHtml(t.id)}">Test</button>
          </div>
        </div>
      </div>
    `;

    box.appendChild(form);
  }
}

/** -------------------------
 *  Background Packs UI
 *  ------------------------- */

function getBgIndexMap() {
  const s = getSettings();
  const arr = (s.backgroundIndex?.backgrounds ?? []);
  const map = new Map();
  for (const b of arr) {
    const label = (b?.label ?? '').toString().trim();
    if (!label) continue;
    if (!map.has(label)) map.set(label, b);
  }
  return map;
}

function getBgThumb(label) {
  const m = getBgIndexMap();
  const b = m.get((label ?? '').toString().trim());
  return (b?.thumb ?? '').toString();
}

function getBgUrlByLabel(label) {
  const bgLabel = (label ?? '').toString().trim();
  if (!bgLabel) return '';
  const s = getSettings();
  const entry = (s.backgroundIndex?.backgrounds ?? []).find(b => (b?.label ?? '') === bgLabel);
  if (!entry || !entry.filename) return '';
  try {
    return new URL(entry.filename, import.meta.url).href;
  } catch {
    return '';
  }
}

function updateBackgroundIndexStatus(root) {
  const el = root.querySelector('#sfxtrig_bg_index_status');
  if (!el) return;
  const s = getSettings();
  const n = (s.backgroundIndex?.backgrounds ?? []).length;
  const ts = safeInt(s.backgroundIndex?.lastUpdated, 0);
  const packs = (s.backgroundPacks ?? []).length;
  const when = ts ? new Date(ts).toLocaleString() : 'never';
  el.textContent = `Index: ${n} backgrounds (last scan: ${when}) • Packs: ${packs}`;
}

function getSpriteIndexMap() {
  const s = getSettings();
  const list = (s.spriteIndex?.sprites ?? []);
  const m = new Map();
  for (const it of list) {
    const label = (it?.label ?? '').toString().trim();
    if (!label) continue;
    m.set(label, it);
  }
  return m;
}

function getSpriteThumb(label) {
  const m = getSpriteIndexMap();
  const s = m.get((label ?? '').toString().trim());
  return (s?.thumb ?? '').toString();
}

function getSpriteUrlByLabel(label) {
  const spriteLabel = (label ?? '').toString().trim();
  if (!spriteLabel) return '';
  const s = getSettings();
  const entry = (s.spriteIndex?.sprites ?? []).find(b => (b?.label ?? '') === spriteLabel);
  if (!entry || !entry.filename) return '';
  try {
    return new URL(entry.filename, import.meta.url).href;
  } catch {
    return '';
  }
}

function updateSpriteIndexStatus(root) {
  const el = root.querySelector('#sfxtrig_spack_index_status');
  if (!el) return;
  const s = getSettings();
  const n = (s.spriteIndex?.sprites ?? []).length;
  const when = s.spriteIndex?.lastUpdated ? new Date(s.spriteIndex.lastUpdated).toLocaleString() : 'never';
  const src = (s.spriteIndex?.source ?? '').toString();
  el.textContent = `Indexed: ${n} sprites · Updated: ${when}${src ? ` · ${src}` : ''}`;
}

function extractBgLabelFromTile(tile) {
  if (!tile) return '';

  // SillyTavern: tiles render a title element without the file extension
  try {
    const stTitle = tile.querySelector?.('.BGSampleTitle');
    const stText = (stTitle?.textContent ?? '').toString().trim();
    if (stText) return stText;
  } catch {}

  const attr = (tile.getAttribute?.('data-background-name')
    || tile.getAttribute?.('data-bg-name')
    || tile.getAttribute?.('data-bg')
    || tile.getAttribute?.('data-name')
    || tile.getAttribute?.('data-label')
    || tile.getAttribute?.('title')
    || tile.getAttribute?.('alt')
  );
  if (attr) return attr.toString().trim();

  // Common label elements
  try {
    const lbl = tile.querySelector?.('.bg_label,.bg-label,.bg-name,.bg_name,.background_label,.background-label,.name,.title,small,span');
    const t = (lbl?.textContent ?? '').toString().trim();
    if (t) return t;
  } catch {}

  // Fallback: visible text (often includes filename)
  const txt = (tile.textContent ?? '').toString().trim();
  if (txt) return txt.split(/\r?\n/)[0].trim();

  // Last resort: filename
  const file = tryExtractFilename(tile);
  return file ? file.toString().trim() : '';
}

function extractBgThumbFromTile(tile) {
  if (!tile) return '';
  try {
    const img = tile.querySelector?.('img');
    const src = img?.getAttribute?.('src') || img?.src || '';
    if (src) return src.toString();
  } catch {}
  try {
    const style = tile.style?.backgroundImage || '';
    const m = style.match(/url\(["']?([^"')]+)["']?\)/i);
    if (m?.[1]) return m[1];
  } catch {}
  try {
    const el = tile.querySelector?.('[style*="background-image"]');
    const style = el?.style?.backgroundImage || '';
    const m = style.match(/url\(["']?([^"')]+)["']?\)/i);
    if (m?.[1]) return m[1];
  } catch {}
  return '';
}


async function scanSillyTavernBackgroundIndex(forceOpen = false) {
  const s = getSettings();

  const stDoc = getStDocument();

  try {
    if (forceOpen) await ensureBgPickerOpen();
  } catch {}

  // Re-check roots from the ST document (not necessarily the extension document)
  const roots = getBgRoots(stDoc).filter(isVisible);
  const scanRoots = (roots.length > 0) ? roots : [stDoc];

  // If we forced the drawer open, give ST a moment to populate tiles asynchronously
  if (forceOpen) {
    const t0 = Date.now();
    while (Date.now() - t0 < 3000) {
      const n = stDoc.querySelectorAll('.bg_example[bgfile]').length;
      if (n > 0) break;
      await sleep(150);
    }
  }
  const tileSelectors = [
    // SillyTavern background tiles
    '.bg_example',
    '[data-background-name]', '[data-bg-name]', '[data-bg]', '[data-filename]', '[data-file]',
    '.bg_thumb', '.bg-thumb', '.bg_item', '.bg-item', '.bg_grid_item', '.bg-grid-item',
    '.bg_list_item', '.bg-list-item', '.background-thumb', '.background_item', '.background-item',
    '.bg-card', '.bgCard', '.bg-entry', '.bg_entry', '.bg-choice', '.bg_choice',
  ];

  const tiles = new Set();
  for (const r of scanRoots) {
    for (const sel of tileSelectors) {
      try {
        r.querySelectorAll(sel).forEach(el => {
          const t = el.closest?.('[data-background-name],[data-bg-name],[data-bg],[data-filename],[data-file],.bg_thumb,.bg-thumb,.bg_item,.bg-item,.bg_grid_item,.bg-grid-item,.bg_list_item,.bg-list-item,.background-thumb,.background_item,.background-item,.bg-card,.bgCard,.bg-entry,.bg_entry,.bg-choice,.bg_choice') || el;
          if (t) tiles.add(t);
        });
      } catch {}
    }
  }

  // As a fallback, collect images inside bg roots
  if (tiles.size === 0) {
    for (const r of scanRoots) {
      try {
        r.querySelectorAll('img').forEach(img => {
          const t = img.closest?.('[data-background-name],[data-bg-name],[data-bg],[data-filename],[data-file],.bg_thumb,.bg-thumb,.bg_item,.bg-item,.bg_grid_item,.bg-grid-item,.bg_list_item,.bg-list-item,.background-thumb,.background_item,.background-item,.bg-card,.bgCard,.bg-entry,.bg_entry,.bg-choice,.bg_choice') || img;
          if (t) tiles.add(t);
        });
      } catch {}
    }
  }

  const out = [];
  const seen = new Set();
  for (const tile of tiles) {
    const label = extractBgLabelFromTile(tile);
    const clean = label.toString().trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const filename = tryExtractFilename(tile);
    const thumb = extractBgThumbFromTile(tile);
    out.push({ label: clean, filename: filename || '', thumb: thumb || '' });
  }


  // Fallback: if DOM scan found nothing, try ST context first.
  // IMPORTANT: We intentionally avoid calling ST backend endpoints here.
  // SillyTavern enables CSRF protection by default, so extension-side fetches to /api/*
  // will often return 403 (Invalid CSRF token) unless you also reuse ST's internal
  // request helpers / headers. This was the root cause of the "blank" import modal.
  if (out.length === 0) {
    try {
      const ctxList = await tryFetchBackgroundIndexFromStContext();
      if (Array.isArray(ctxList) && ctxList.length > 0) {
        out.push(...ctxList);
      }
    } catch {}
  }

  return out;
}
async function scanAndCacheSillyTavernBackgroundIndex(forceOpen = false) {
  const s = getSettings();
  const out = await scanSillyTavernBackgroundIndex(forceOpen);

  // Keep the old cache if scan returned nothing but we already have a valid index.
  if ((!out || !out.length)
    && s.backgroundIndex
    && Array.isArray(s.backgroundIndex.backgrounds)
    && s.backgroundIndex.backgrounds.length
  ) {
    return s.backgroundIndex.backgrounds;
  }

  s.backgroundIndex = s.backgroundIndex || { backgrounds: [], lastUpdated: 0 };
  s.backgroundIndex.backgrounds = Array.isArray(out) ? out : [];
  s.backgroundIndex.lastUpdated = nowMs();
  saveSettings();
  return s.backgroundIndex.backgrounds;
}
async function tryFetchBackgroundIndexFromStContext() {
  // Best-case: use ST's internal context if exposed to extensions.
  // Very defensive: ST versions differ, and extensions may run in an iframe.
  const basenameNoExt = (p) => {
    const s = String(p || '').split('/').pop() || '';
    return s.replace(/\.[a-z0-9]+$/i, '');
  };
  const maybeAwait = async (v) => (v && typeof v.then === 'function') ? await v : v;

  try {
    const st = (window.top && window.top.SillyTavern) || (window.parent && window.parent.SillyTavern) || window.SillyTavern;
    if (!st || typeof st.getContext !== 'function') return null;

    const ctx = st.getContext();
    if (!ctx) return null;

    // Try common shapes.
    const probes = [];

    if (typeof ctx.getBackgrounds === 'function') {
      try { probes.push(await maybeAwait(ctx.getBackgrounds())); } catch (_) {}
    }

    // Common property names we’ve seen across ST builds/branches.
    for (const k of [
      'backgrounds',
      'background_list',
      'backgroundList',
      'backgroundIndex',
      'bgIndex',
      'bg_list',
      'bgList',
    ]) {
      try { if (ctx && Object.prototype.hasOwnProperty.call(ctx, k)) probes.push(await maybeAwait(ctx[k])); } catch (_) {}
    }

    // Sometimes stored under settings/state.
    try { if (ctx.settings && ctx.settings.backgrounds) probes.push(await maybeAwait(ctx.settings.backgrounds)); } catch (_) {}
    try { if (ctx.state && ctx.state.backgrounds) probes.push(await maybeAwait(ctx.state.backgrounds)); } catch (_) {}

    const raw = probes.find(v => v && (Array.isArray(v) || typeof v === 'object'));
    if (!raw) return null;

    const out = [];

    const pushItem = (label, filename) => {
      const f = String(filename || '').trim();
      if (!f) return;
      const l = String(label || '').trim() || basenameNoExt(f) || f;
      out.push({ label: l, filename: f, thumb: `/thumbnail?type=bg&file=${encodeURIComponent(f)}` });
    };

    if (Array.isArray(raw)) {
      for (const it of raw) {
        if (typeof it === 'string') {
          pushItem('', it);
          continue;
        }
        if (it && typeof it === 'object') {
          const filename = it.filename || it.file || it.bgfile || it.name || it.path;
          const label = it.label || it.title || it.displayName || it.display_name || basenameNoExt(filename);
          pushItem(label, filename);
        }
      }
    } else if (raw && typeof raw === 'object') {
      // Mapping of file -> label/info.
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string') {
          pushItem(v, k);
        } else if (v && typeof v === 'object') {
          const filename = v.filename || v.file || v.bgfile || k;
          const label = v.label || v.title || v.displayName || v.display_name || basenameNoExt(filename);
          pushItem(label, filename);
        } else {
          pushItem('', k);
        }
      }
    }

    // De-dupe by filename.
    const seen = new Set();
    const deduped = [];
    for (const b of out) {
      const key = String(b.filename || '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      deduped.push(b);
    }

    return deduped.length ? deduped : null;
  } catch (err) {
    return null;
  }
}

async function tryFetchBackgroundIndexFromApi() {
  // Fallback: attempt to retrieve the BG list from ST endpoints.
  // Different ST versions expose different routes; we probe several.

  const basenameNoExt = (p) => {
    const s = String(p || '').split('/').pop() || '';
    return s.replace(/\.[a-z0-9]+$/i, '');
  };

  async function safeFetchJson(url, opts = {}) {
    try {
      const res = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Accept': 'application/json',
          ...(opts.headers || {}),
        },
        ...opts,
      });
      if (!res || !res.ok) return null;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('application/json')) {
        // Some endpoints return text; try parsing anyway.
        const t = await res.text();
        try { return JSON.parse(t); } catch (_) { return null; }
      }
      return await res.json();
    } catch (_) {
      return null;
    }
  }

  function normalizeList(data) {
    if (!data) return null;

    // Common containers.
    if (Array.isArray(data)) return data;
    for (const k of ['backgrounds', 'files', 'items', 'list', 'data']) {
      if (Array.isArray(data[k])) return data[k];
    }

    // Mapping.
    if (typeof data === 'object') {
      // Some endpoints return {"file":..., "label":...} single object.
      if (data.file || data.filename || data.bgfile) return [data];
      return data;
    }

    return null;
  }

  function buildIndexFromNormalized(norm) {
    if (!norm) return null;

    const out = [];
    const pushItem = (label, filename) => {
      const f = String(filename || '').trim();
      if (!f) return;
      const l = String(label || '').trim() || basenameNoExt(f) || f;
      out.push({ label: l, filename: f, thumb: `/thumbnail?type=bg&file=${encodeURIComponent(f)}` });
    };

    if (Array.isArray(norm)) {
      for (const it of norm) {
        if (typeof it === 'string') {
          pushItem('', it);
        } else if (it && typeof it === 'object') {
          const filename = it.filename || it.file || it.bgfile || it.name || it.path;
          const label = it.label || it.title || it.displayName || it.display_name || basenameNoExt(filename);
          pushItem(label, filename);
        }
      }
    } else if (typeof norm === 'object') {
      for (const [k, v] of Object.entries(norm)) {
        if (typeof v === 'string') pushItem(v, k);
        else if (v && typeof v === 'object') {
          const filename = v.filename || v.file || v.bgfile || k;
          const label = v.label || v.title || v.displayName || v.display_name || basenameNoExt(filename);
          pushItem(label, filename);
        } else pushItem('', k);
      }
    }

    const seen = new Set();
    const deduped = [];
    for (const b of out) {
      const key = String(b.filename || '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      deduped.push(b);
    }

    return deduped.length ? deduped : null;
  }

  const qs = (o) => Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

  const candidates = [
    // Likely ones.
    { url: '/api/backgrounds', method: 'GET' },
    { url: '/api/backgrounds/list', method: 'GET' },
    { url: '/api/backgrounds/get', method: 'GET' },
    { url: '/api/backgrounds/all', method: 'GET' },

    // Content manager style (GET).
    { url: `/api/content/list?${qs({ path: 'backgrounds' })}`, method: 'GET' },
    { url: `/api/content/list?${qs({ type: 'backgrounds' })}`, method: 'GET' },
    { url: `/api/content/backgrounds`, method: 'GET' },

    // Content manager style (POST JSON).
    { url: '/api/content/list', method: 'POST', body: { path: 'backgrounds' } },
    { url: '/api/content/list', method: 'POST', body: { type: 'backgrounds' } },
    { url: '/api/content/list', method: 'POST', body: { directory: 'backgrounds' } },
    { url: '/api/content/list', method: 'POST', body: { folder: 'backgrounds' } },

    // Some builds use /api/files.
    { url: '/api/files/list', method: 'POST', body: { path: 'backgrounds' } },
    { url: '/api/files/list', method: 'POST', body: { type: 'backgrounds' } },
    { url: '/api/list', method: 'POST', body: { path: 'backgrounds' } },
  ];

  for (const c of candidates) {
    const opts = {};
    if (c.method && c.method !== 'GET') {
      opts.method = c.method;
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(c.body || {});
    }

    const data = await safeFetchJson(c.url, opts);
    const norm = normalizeList(data);
    const index = buildIndexFromNormalized(norm);
    if (index && index.length) return index;
  }

  return null;
}




async function openStBgImportModal() {
  const stDoc = getStDocument();
  if (!stDoc) {
    alert('Could not access the SillyTavern document.');
    return;
  }

  // Remove any previous instance
  stDoc.getElementById('sfxtrig_bg_import_overlay')?.remove();

  // Render the UI in the current document (extension context). We only use `stDoc`
  // to scan SillyTavern's background DOM/API.
  const overlay = stDoc.createElement('div');
  overlay.className = 'sfxtrig-modal-overlay';
  overlay.id = 'sfxtrig_bg_import_overlay';

  overlay.innerHTML = `
    <div class="sfxtrig-modal sfxtrig-modal-large" role="dialog" aria-modal="true">
      <div class="sfxtrig-modal-header">
        <div>
          <h3 style="margin:0;">Import from SillyTavern (UI mode)</h3>
          <div class="sfxtrig-muted">This reads the same Backgrounds list that SillyTavern shows (no filesystem scan). Select the ones you want available for BG Packs.</div>
        </div>
        <button class="menu_button" data-action="close">Close</button>
      </div>

      <div class="sfxtrig-modal-body">
        <div class="sfxtrig-flex" style="gap:8px; align-items:center; flex-wrap:wrap;">
          <input id="sfxtrig_bg_import_search" class="text_pole" type="search" placeholder="Search..." style="min-width:240px; flex:1;" />
          <button class="menu_button" data-action="select-all">Select all</button>
          <button class="menu_button" data-action="select-none">Select none</button>
          <span class="sfxtrig-muted" id="sfxtrig_bg_import_count">0 selected</span>
        </div>

        <div id="sfxtrig_bg_import_grid" class="sfxtrig-bg-grid" role="list"></div>
        <div id="sfxtrig_bg_import_status" class="sfxtrig-muted" style="margin-top:8px;">Loading backgrounds…</div>
      </div>

      <div class="sfxtrig-modal-footer">
        <button class="menu_button menu_button_icon" data-action="import">
          <i class="fa-solid fa-file-arrow-up"></i>
          <span>Import selected</span>
        </button>
        <button class="menu_button" data-action="cancel">Cancel</button>
      </div>
    </div>
  `;

  stDoc.body.appendChild(overlay);

  const modal = overlay.querySelector('.sfxtrig-modal');
  const grid = overlay.querySelector('#sfxtrig_bg_import_grid');
  const status = overlay.querySelector('#sfxtrig_bg_import_status');
  const search = overlay.querySelector('#sfxtrig_bg_import_search');
  const countEl = overlay.querySelector('#sfxtrig_bg_import_count');

  const close = () => overlay.remove();

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });

  overlay.querySelector('[data-action="close"]').addEventListener('click', close);
  overlay.querySelector('[data-action="cancel"]').addEventListener('click', close);

  // Load list from ST UI (this may toggle the ST Backgrounds drawer, which can close the Extensions drawer)
  let idx;
  try {
    // Force-open the drawer so the DOM list is guaranteed to exist.
    idx = await scanSillyTavernBackgroundIndex(true);
  } catch (err) {
    console.error('[DOP] UI import scan error:', err);
    status.textContent = 'Failed to read backgrounds from SillyTavern. Open the Backgrounds drawer once, then try again.';
    return;
  }

  // scanSillyTavernBackgroundIndex returns an array of {filename,label,...}
  const items = Array.isArray(idx) ? idx : [];
  if (!items.length) {
    status.textContent = 'No backgrounds found via UI. Try opening the SillyTavern Backgrounds drawer once, then click Import again.';
    return;
  }

  status.textContent = `Found ${items.length} backgrounds.`;

  // Selection state
  const selected = new Set();

  const norm = (s) => String(s || '').toLowerCase();
  const getThumbUrl = (filename) => `/thumbnail?type=bg&file=${encodeURIComponent(filename)}`;

  function updateCount() {
    countEl.textContent = `${selected.size} selected`;
  }

  function render(filterText = '') {
    const q = norm(filterText).trim();
    grid.innerHTML = '';

    const filtered = items.filter((b) => {
      const f = norm(b.filename);
      const l = norm(b.label);
      return !q || f.includes(q) || l.includes(q);
    });

    for (const b of filtered) {
      const fileKey = norm(b.filename);
      // NOTE: The background index can be scanned from the top SillyTavern document,
      // but this modal overlay is rendered in the extension document. When extensions
      // run in an iframe, those are different documents, and creating nodes from
      // stDoc would throw WRONG_DOCUMENT_ERR when appending into the overlay.
      const card = stDoc.createElement('div');
      card.className = 'sfxtrig-bg-select-card' + (selected.has(fileKey) ? ' selected' : '');
      card.setAttribute('role', 'listitem');
      card.dataset.file = b.filename;

      const safeLabel = (b.label && String(b.label).trim()) ? String(b.label) : b.filename;

      card.innerHTML = `
        <div class="sfxtrig-bg-select-thumb" style="background-image:url('${getThumbUrl(b.filename)}');"></div>
        <div class="sfxtrig-bg-select-meta">
          <div class="sfxtrig-bg-select-title" title="${escapeHtml(safeLabel)}">${escapeHtml(safeLabel)}</div>
          <div class="sfxtrig-bg-select-sub" title="${escapeHtml(b.filename)}">${escapeHtml(b.filename)}</div>
        </div>
      `;

      card.addEventListener('click', () => {
        if (selected.has(fileKey)) selected.delete(fileKey);
        else selected.add(fileKey);
        card.classList.toggle('selected');
        updateCount();
      });

      grid.appendChild(card);
    }

    // If the filter hides all selected items, keep count unchanged (still imported)
  }

  function escapeHtml(str) {
    return String(str)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  // Default: preselect all
  for (const b of items) selected.add(norm(b.filename));
  updateCount();
  render('');

  search.addEventListener('input', () => render(search.value));

  overlay.querySelector('[data-action="select-all"]').addEventListener('click', () => {
    const q = norm(search.value).trim();
    for (const b of items) {
      const f = norm(b.filename);
      const l = norm(b.label);
      if (!q || f.includes(q) || l.includes(q)) selected.add(f);
    }
    render(search.value);
    updateCount();
  });

  overlay.querySelector('[data-action="select-none"]').addEventListener('click', () => {
    const q = norm(search.value).trim();
    if (!q) {
      selected.clear();
    } else {
      for (const b of items) {
        const f = norm(b.filename);
        const l = norm(b.label);
        if (f.includes(q) || l.includes(q)) selected.delete(f);
      }
    }
    render(search.value);
    updateCount();
  });

  overlay.querySelector('[data-action="import"]').addEventListener('click', async () => {
    const chosen = items.filter((b) => selected.has(norm(b.filename)));
    if (!chosen.length) {
      alert('No backgrounds selected.');
      return;
    }

    // Save as the index used by BG Packs
    s.backgroundIndex = {
      backgrounds: chosen.map((b) => ({
        filename: b.filename,
        label: b.label || b.filename,
        source: 'ui-import',
        importedAt: Date.now(),
      })),
      scannedAt: Date.now(),
      scanId: `ui-import-${Date.now()}`,
    };

    await saveSettings(s);
    showToast(`Imported ${chosen.length} backgrounds for BG Packs.`);
    close();
  });

  // Keep the modal visible even if ST closes other drawers
  // Ensure it stays above drawers
  modal.style.zIndex = '100000';
}

function openBgPackModal(root, packId) {
  const s = getSettings();
  const packs = (s.backgroundPacks ??= []);
  const existing = packId ? packs.find(p => p?.id === packId) : null;

  const bgList = (s.backgroundIndex?.backgrounds ?? []);
  if (!Array.isArray(bgList) || bgList.length === 0) {
    alert('No backgrounds indexed yet. Use "Scan BG folder (Picker)" first.');
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'sfxtrig-modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'sfxtrig-modal';

  const titleText = existing ? `Edit Background Pack` : `Create Background Pack`;

  const initialSelected = new Set((existing?.items ?? []).map(it => (it?.backgroundLabel ?? '').toString()));

  modal.innerHTML = `
    <div class="sfxtrig-modal-header">
      <div class="sfxtrig-modal-title">${escapeHtml(titleText)}</div>
      <button class="menu_button" type="button" data-action="close">Close</button>
    </div>
    <div class="sfxtrig-modal-body">
      <div class="sfxtrig-modal-grid">
        <div>
          <label>Pack title
            <input class="text_pole" id="bgpack_title" value="${escapeHtml(existing?.title ?? '')}" placeholder="Dormitorio">
          </label>
          <label style="margin-top:8px; display:block;">Pack keywords (comma-separated)
            <textarea class="text_pole" id="bgpack_keywords" rows="2" placeholder="ubicacion=DORMITORIO">${escapeHtml((existing?.keywords ?? []).join(', '))}</textarea>
          </label>

          <div class="sfxtrig-entry-grid" style="margin-top:10px;">
            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" id="bgpack_require_pipes" ${existing?.requirePipes ? 'checked' : ''}>
              <span>Pipes only</span>
            </label>

            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" id="bgpack_case" ${existing?.caseSensitive ? 'checked' : ''}>
              <span>Case sensitive</span>
            </label>

            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" id="bgpack_require_bgkey" ${(existing?.requireBgKey !== false) ? 'checked' : ''}>
              <span>Require BG-key</span>
            </label>
          </div>

          <div style="margin-top:8px;">
            <small>Cooldown ms</small>
            <div class="sfxtrig-range">
              <input id="bgpack_cooldown" type="range" min="0" max="5000" step="50" value="${Math.max(0, safeInt(existing?.cooldownMs, 1500))}">
              <span class="sfxtrig-range-val" id="bgpack_cooldown_val">${Math.max(0, safeInt(existing?.cooldownMs, 1500))}</span>
            </div>
          </div>

          <p class="sfxtrig-subnote" style="margin-top:8px;">
            BG-keys are set after creating the pack, inside the pack card list.
          </p>
        </div>

        <div>
          <div class="sfxtrig-bg-select-toolbar">
            <input class="text_pole flex1" id="bgpack_search" type="text" placeholder="Search backgrounds...">
            <button class="menu_button" type="button" id="bgpack_select_all">All</button>
            <button class="menu_button" type="button" id="bgpack_select_none">None</button>
          </div>
          <div class="sfxtrig-bg-select-grid" id="bgpack_grid"></div>
        </div>
      </div>
    </div>
    <div class="sfxtrig-modal-footer">
      <button class="menu_button" type="button" data-action="cancel">Cancel</button>
      <button class="menu_button" type="button" data-action="save">Save</button>
    </div>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const close = () => {
    try { overlay.remove(); } catch {}
  };

  const renderGrid = () => {
    const q = (modal.querySelector('#bgpack_search')?.value ?? '').toString().trim().toLowerCase();
    const grid = modal.querySelector('#bgpack_grid');
    if (!grid) return;
    grid.innerHTML = '';
    const items = !q ? bgList : bgList.filter(b => (b?.label ?? '').toString().toLowerCase().includes(q) || (b?.filename ?? '').toString().toLowerCase().includes(q));
    for (const b of items) {
      const label = (b?.label ?? '').toString().trim();
      if (!label) continue;
      const thumb = (b?.thumb ?? '').toString();
      const checked = initialSelected.has(label);
      const card = document.createElement('div');
      card.className = 'sfxtrig-bg-select-card';
      card.setAttribute('data-label', label);
      card.innerHTML = `
        <label class="checkbox_label" style="display:flex; gap:8px; align-items:center;">
          <input type="checkbox" class="bgpack_pick" ${checked ? 'checked' : ''}>
          <span class="sfxtrig-bg-select-label">${escapeHtml(label)}</span>
        </label>
        ${thumb ? `<img src="${escapeHtml(thumb)}" alt="${escapeHtml(label)}">` : ''}
      `;
      card.addEventListener('click', (ev) => {
        const cb = card.querySelector('input.bgpack_pick');
        if (!cb) return;
        if (ev.target?.tagName !== 'INPUT') cb.checked = !cb.checked;
        if (cb.checked) initialSelected.add(label); else initialSelected.delete(label);
      });
      grid.appendChild(card);
    }
  };

  renderGrid();

  // handlers
  modal.querySelector('#bgpack_search')?.addEventListener('input', renderGrid);
  modal.querySelector('#bgpack_select_all')?.addEventListener('click', () => {
    for (const b of bgList) {
      const label = (b?.label ?? '').toString().trim();
      if (label) initialSelected.add(label);
    }
    renderGrid();
  });
  modal.querySelector('#bgpack_select_none')?.addEventListener('click', () => {
    initialSelected.clear();
    renderGrid();
  });

  const cd = modal.querySelector('#bgpack_cooldown');
  const cdv = modal.querySelector('#bgpack_cooldown_val');
  cd?.addEventListener('input', () => { if (cdv) cdv.textContent = String(Math.max(0, safeInt(cd.value, 0))); });

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) close();
  });

  modal.querySelector('[data-action="close"]')?.addEventListener('click', close);
  modal.querySelector('[data-action="cancel"]')?.addEventListener('click', close);

  modal.querySelector('[data-action="save"]')?.addEventListener('click', () => {
    const title = (modal.querySelector('#bgpack_title')?.value ?? '').toString();
    const keywords = (modal.querySelector('#bgpack_keywords')?.value ?? '').toString().split(',').map(x => x.trim()).filter(Boolean);
    const requirePipes = !!modal.querySelector('#bgpack_require_pipes')?.checked;
    const caseSensitive = !!modal.querySelector('#bgpack_case')?.checked;
    const requireBgKey = !!modal.querySelector('#bgpack_require_bgkey')?.checked;
    const cooldownMs = Math.max(0, safeInt(modal.querySelector('#bgpack_cooldown')?.value, 1500));

    const selectedLabels = Array.from(initialSelected.values());
    const preserve = new Map();
    if (existing?.items) {
      for (const it of existing.items) {
        const lbl = (it?.backgroundLabel ?? '').toString();
        if (!lbl) continue;
        preserve.set(lbl, {
          key: (it?.key ?? '').toString(),
          overlayLabel: (it?.overlayLabel ?? '').toString(),
          overlayPlacement: (it?.overlayPlacement ?? 'none').toString(),
        });
      }
    }

    const byLabel = new Map();
    for (const b of bgList) {
      const l = (b?.label ?? '').toString();
      if (l) byLabel.set(l, b);
    }
    const items = selectedLabels.map(lbl => {
      const entry = byLabel.get(lbl);
      let backgroundUrl;
      try {
        if (entry?.filename) backgroundUrl = new URL(entry.filename, import.meta.url).href;
      } catch {}
      if (!backgroundUrl) backgroundUrl = getBgUrlByLabel(lbl) || undefined;
      const prev = preserve.get(lbl) || {};
      return {
        backgroundLabel: lbl,
        backgroundUrl,
        key: (prev.key ?? ''),
        overlayLabel: (prev.overlayLabel ?? ''),
        overlayPlacement: (prev.overlayPlacement ?? 'none'),
      };
    });

    if (existing) {
      existing.title = title;
      existing.keywords = keywords;
      existing.requirePipes = requirePipes;
      existing.caseSensitive = caseSensitive;
      existing.requireBgKey = requireBgKey;
      existing.cooldownMs = cooldownMs;
      existing.items = items;
    } else {
      const id = `bgpack_${uid()}`;
      packs.push({
        id,
        title,
        active: true,
        requirePipes,
        caseSensitive,
        requireBgKey,
        keywords,
        cooldownMs,
        items,
      });
      expandedBgIds.add(id);
    }

    saveSettings();
    close();
    renderUI(root);
  });
}

// Pick a single overlay image from the BG index
function openOverlayPickModal(root, currentLabel, onPick) {
  const s = getSettings();
  const bgList = (s.backgroundIndex?.backgrounds ?? []);
  if (!Array.isArray(bgList) || bgList.length === 0) {
    alert('No backgrounds indexed yet. Use "Scan BG folder (Picker)" first.');
    return;
  }

  let selected = (currentLabel ?? '').toString();

  const overlay = document.createElement('div');
  overlay.className = 'sfxtrig-modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'sfxtrig-modal';

  modal.innerHTML = `
    <div class="sfxtrig-modal-header">
      <div class="sfxtrig-modal-title">Pick Overlay</div>
      <button class="menu_button" type="button" data-action="close">Close</button>
    </div>
    <div class="sfxtrig-modal-body">
      <div class="sfxtrig-bg-select-toolbar">
        <input class="text_pole flex1" id="ovpick_search" type="text" placeholder="Search overlays...">
        <button class="menu_button" type="button" id="ovpick_none">None</button>
      </div>
      <div class="sfxtrig-bg-select-grid" id="ovpick_grid"></div>
      <p class="sfxtrig-subnote" style="margin-top:8px;">Tip: use PNG/WebP with alpha for best foreground objects.</p>
    </div>
    <div class="sfxtrig-modal-footer">
      <button class="menu_button" type="button" data-action="cancel">Cancel</button>
      <button class="menu_button" type="button" data-action="save">Use selected</button>
    </div>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const close = () => { try { overlay.remove(); } catch {} };

  const renderGrid = () => {
    const q = (modal.querySelector('#ovpick_search')?.value ?? '').toString().trim().toLowerCase();
    const grid = modal.querySelector('#ovpick_grid');
    if (!grid) return;
    grid.innerHTML = '';
    const items = !q ? bgList : bgList.filter(b => (b?.label ?? '').toString().toLowerCase().includes(q) || (b?.filename ?? '').toString().toLowerCase().includes(q));
    for (const b of items) {
      const label = (b?.label ?? '').toString().trim();
      if (!label) continue;
      const thumb = (b?.thumb ?? '').toString();
      const active = selected === label;
      const card = document.createElement('div');
      card.className = 'sfxtrig-bg-select-card';
      if (active) card.classList.add('active');
      card.setAttribute('data-label', label);
      card.innerHTML = `
        <div style="display:flex; gap:8px; align-items:center; justify-content:space-between;">
          <span class="sfxtrig-bg-select-label">${escapeHtml(label)}</span>
          <span style="opacity:0.7; font-size:0.85em;">${active ? 'Selected' : ''}</span>
        </div>
        ${thumb ? `<img src="${escapeHtml(thumb)}" alt="${escapeHtml(label)}">` : ''}
      `;
      card.addEventListener('click', () => {
        selected = label;
        renderGrid();
      });
      grid.appendChild(card);
    }
  };

  renderGrid();

  modal.querySelector('#ovpick_search')?.addEventListener('input', renderGrid);
  modal.querySelector('#ovpick_none')?.addEventListener('click', () => {
    selected = '';
    renderGrid();
  });

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) close();
  });
  modal.querySelector('[data-action="close"]')?.addEventListener('click', close);
  modal.querySelector('[data-action="cancel"]')?.addEventListener('click', close);
  modal.querySelector('[data-action="save"]')?.addEventListener('click', () => {
    try { onPick?.(selected); } catch (e) { console.warn(e); }
    close();
  });
}

function renderBackgroundCards(root) {
  const s = getSettings();
  const box = root.querySelector('#sfxtrig_bg_list');
  if (!box) return;

  const q = (bgSearchTerm ?? '').toString().trim().toLowerCase();
  const list = Array.isArray(s.backgroundPacks) ? s.backgroundPacks : [];
  const filtered = !q ? list : list.filter((p) => {
    const title = (p?.title ?? '').toString().toLowerCase();
    const id = (p?.id ?? '').toString().toLowerCase();
    const kws = (Array.isArray(p?.keywords) ? p.keywords.join(',') : '').toLowerCase();
    const items = (Array.isArray(p?.items) ? p.items : []);
    const itText = items.map(it => `${it?.backgroundLabel ?? ''}:${it?.key ?? ''}`).join(' ').toLowerCase();
    return title.includes(q) || id.includes(q) || kws.includes(q) || itText.includes(q);
  });

  box.innerHTML = '';
  for (const p of filtered) {
    const kw = (Array.isArray(p.keywords) ? p.keywords : []).join(', ');
    const isOpen = expandedBgIds.has(p.id);
    const toggleIcon = isOpen ? 'fa-circle-chevron-up up' : 'fa-circle-chevron-down down';
    const contentStyle = isOpen ? '' : 'display:none;';

    const isActive = (p.active !== false);
    const killIcon = isActive ? 'fa-toggle-on' : 'fa-toggle-off';
    const killDim = isActive ? '' : 'opacity50p';

    const cd = safeInt(p.cooldownMs, 1500);
    const items = Array.isArray(p.items) ? p.items : [];

    const itemsHtml = items.map((it) => {
      const label = (it?.backgroundLabel ?? '').toString().trim();
      if (!label) return '';
      const thumb = getBgThumb(label);
      const k = (it?.key ?? '').toString();
      const overlayLabel = (it?.overlayLabel ?? '').toString().trim();
      const overlayThumb = overlayLabel ? getBgThumb(overlayLabel) : '';
      const placement = (it?.overlayPlacement ?? 'none').toString();
      const hasSpriteLoc = !!it?.spriteLoc;
      return `
        <div class="sfxtrig-bg-item">
          <div class="sfxtrig-bg-thumbgroup">
            <div class="sfxtrig-bg-thumbwrap">${thumb ? `<img class="sfxtrig-bg-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(label)}">` : ''}</div>
            <div class="sfxtrig-bg-thumbwrap">${overlayThumb ? `<img class="sfxtrig-bg-thumb" src="${escapeHtml(overlayThumb)}" alt="${escapeHtml(overlayLabel)}">` : ''}</div>
          </div>

          <div class="sfxtrig-bg-body">
            <div class="sfxtrig-bg-toprow">
              <div class="sfxtrig-bg-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
              <div class="sfxtrig-bg-actions">
                <button class="menu_button" type="button" title="Pick overlay" data-action="pick_overlay" data-kind="background" data-id="${escapeHtml(p.id)}" data-bg-label="${escapeHtml(label)}"><i class="fa-solid fa-hand"></i></button>
                <button class="menu_button" type="button" title="Clear overlay" data-action="clear_overlay" data-kind="background" data-id="${escapeHtml(p.id)}" data-bg-label="${escapeHtml(label)}"><i class="fa-solid fa-square-minus"></i></button>
                <button class="menu_button" type="button" title="Test" data-action="test" data-kind="background" data-id="${escapeHtml(p.id)}" data-bg-label="${escapeHtml(label)}"><i class="fa-solid fa-eye"></i></button>
                <button class="menu_button" type="button" title="Set sprite location" data-action="save_sprite_loc" data-kind="background" data-id="${escapeHtml(p.id)}" data-bg-label="${escapeHtml(label)}"><i class="fa-solid fa-floppy-disk ${hasSpriteLoc ? 'opacity100p' : 'opacity50p'}"></i></button>
                <button class="menu_button" type="button" title="Apply saved location" data-action="apply_sprite_loc" data-kind="background" data-id="${escapeHtml(p.id)}" data-bg-label="${escapeHtml(label)}"><i class="fa-solid fa-crosshairs"></i></button>
                <button class="menu_button" type="button" title="Remove" style="color:#ff4d4d" data-action="remove_bg_item" data-kind="background" data-id="${escapeHtml(p.id)}" data-bg-label="${escapeHtml(label)}"><i class="fa-solid fa-trash-can"></i></button>
              </div>
            </div>

            <div class="sfxtrig-bg-row">
              <div class="sfxtrig-bg-field">
                <span class="sfxtrig-bg-field-label">Overlay</span>
                <select class="text_pole" data-field="overlayPlacement" data-bg-label="${escapeHtml(label)}">
                  <option value="none" ${placement === 'none' ? 'selected' : ''}>None</option>
                  <option value="back" ${placement === 'back' ? 'selected' : ''}>Behind sprite</option>
                  <option value="front" ${placement === 'front' ? 'selected' : ''}>In front of sprite</option>
                </select>
              </div>
            </div>

            <div class="sfxtrig-bg-row sfxtrig-bg-row-tight">
              <div class="sfxtrig-bg-field">
                <span class="sfxtrig-bg-field-label">Key BG</span>
                <input class="text_pole" data-field="bgKey" data-bg-label="${escapeHtml(label)}" value="${escapeHtml(k)}" placeholder="(optional)">
              </div>

              <input class="text_pole sfxtrig-bg-overlaylabel" data-field="overlayLabel" data-bg-label="${escapeHtml(label)}" value="${escapeHtml(overlayLabel)}" placeholder="overlay label (optional)">
            </div>
          </div>
        </div>
      `;
    }).join('');

    const form = document.createElement('form');
    form.className = 'world_entry_form wi-card-entry sfxtrig-entry';
    form.setAttribute('data-kind', 'background');
    form.setAttribute('data-id', p.id);

    form.innerHTML = `
      <div class="inline-drawer wide100p">
        <div class="inline-drawer-header gap5px padding0">
          <div class="gap5px world_entry_thin_controls wide100p alignitemscenter">
            <div class="inline-drawer-toggle fa-fw fa-solid inline-drawer-icon interactable ${toggleIcon}" tabindex="0" role="button"></div>
            <div class="fa-solid ${killIcon} killSwitch sfxtrig-killSwitch ${killDim}" title="Toggle entry's active state" tabindex="0" role="button"></div>
            <div class="flex-container alignitemscenter wide100p">
              <div class="WIEntryTitleAndStatus flex-container flex1 alignitemscenter">
                <div class="flex-container flex1">
                  <textarea class="text_pole" rows="1" data-field="title" placeholder="Pack title">${escapeHtml(p.title ?? '')}</textarea>
                </div>
                <span class="sfxtrig-entry-id" title="Items in pack"><code>${p.items?.length ?? 0} BG</code></span>
              </div>
              <div class="WIEnteryHeaderControls flex-container">
                <i class="menu_button duplicate_entry_button fa-solid fa-paste interactable" title="Duplicate pack" tabindex="0" role="button" data-action="duplicate" data-kind="background" data-id="${escapeHtml(p.id)}"></i>
                <i class="menu_button delete_entry_button fa-solid fa-trash-can interactable" title="Delete pack" tabindex="0" role="button" data-action="delete" data-kind="background" data-id="${escapeHtml(p.id)}"></i>
              </div>
            </div>
          </div>
        </div>

        <div class="inline-drawer-content paddingBottom5px" style="${contentStyle}">
          <div class="sfxtrig-entry-grid">
            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" class="sfxtrig-input" data-field="requirePipes" ${p.requirePipes ? 'checked' : ''}>
              <span>Pipes only</span>
            </label>

            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" class="sfxtrig-input" data-field="caseSensitive" ${p.caseSensitive ? 'checked' : ''}>
              <span>Case sensitive</span>
            </label>

            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" class="sfxtrig-input" data-field="requireBgKey" ${(p.requireBgKey !== false) ? 'checked' : ''}>
              <span>Require BG-key</span>
            </label>
          </div>

          <div class="sfxtrig-entry-grid">
            <label>
              Pack keywords (comma-separated)
              <textarea class="text_pole" rows="2" data-field="keywords" placeholder="ubicacion=DORMITORIO">${escapeHtml(kw)}</textarea>
            </label>

            <div>
              <small>Cooldown ms</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="5000" step="50" data-field="cooldownMs" value="${Math.max(0, cd)}">
                <span class="sfxtrig-range-val" data-out="cooldownMs">${Math.max(0, cd)}</span>
              </div>
              <div class="sfxtrig-bg-actions">
                <button class="menu_button" type="button" data-action="edit_pack" data-kind="background" data-id="${escapeHtml(p.id)}" title="Edit selection">
                  <i class="fa-solid fa-pencil"></i>
                </button>
              </div>
            </div>
          </div>

          <div class="sfxtrig-bg-items">
            ${itemsHtml || '<div class="sfxtrig-subnote">No backgrounds in this pack. Use Edit selection.</div>'}
          </div>
        </div>
      </div>
    `;

    box.appendChild(form);
  }

  updateBackgroundIndexStatus(root);
}

function openSpritePackModal(root, packId) {
  const s = getSettings();
  ensureSpritePackFlags(s);
  ensureSpriteIndex(s);
  ensureSpriteLibraries(s);

  const list = Array.isArray(s.spritePacks) ? s.spritePacks : (s.spritePacks = []);
  let pack = packId ? list.find(p => p.id === packId) : null;

  const isEdit = !!pack;
  if (!pack) {
    pack = {
      id: `spack_${uid()}`,
      title: '',
      active: true,
      requirePipes: true,
      caseSensitive: false,
      keywords: [],
      cooldownMs: 800,
      items: [],
    };
  }

  const overlay = document.createElement('div');
  overlay.className = 'sfxtrig-modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'sfxtrig-modal';

  const spriteList = (s.spriteIndex?.sprites ?? []);
  // Preserve existing keys/enabled states when editing
  const prev = new Map((pack.items ?? []).map(it => [it.spriteLabel, { keys: (it?.keys ?? ''), enabled: (it?.enabled !== false) }]));
  const selected = new Set((pack.items ?? []).map(it => (it?.spriteLabel ?? '').toString()).filter(Boolean));

  const headerTitle = isEdit ? 'Edit Sprite Pack' : 'Create Sprite Pack';
  modal.innerHTML = `
    <div class="sfxtrig-modal-header">
      <div class="sfxtrig-modal-title">${escapeHtml(headerTitle)}</div>
      <button class="menu_button" type="button" data-action="close">Close</button>
    </div>

    <div class="sfxtrig-modal-body">
      <div class="sfxtrig-grid">
        <label>
          Title
          <input class="text_pole" id="spack_title" value="${escapeHtml(pack.title ?? '')}">
        </label>

        <label>
          Pack keywords (comma separated)
          <input class="text_pole" id="spack_keywords" value="${escapeHtml((Array.isArray(pack.keywords) ? pack.keywords.join(', ') : ''))}" placeholder="ubicacion=DORMITORIO">
        </label>

        <label class="checkbox_label">
          <input type="checkbox" id="spack_require_pipes" ${pack.requirePipes ? 'checked' : ''}>
          <span>Require |pipe| tags</span>
        </label>

        <label class="checkbox_label">
          <input type="checkbox" id="spack_case_sensitive" ${pack.caseSensitive ? 'checked' : ''}>
          <span>Case-sensitive match</span>
        </label>

        <label>
          Cooldown (ms)
          <input class="text_pole" id="spack_cooldown" type="number" min="0" step="50" value="${escapeHtml(String(safeInt(pack.cooldownMs, 800)))}">
        </label>
      </div>

      <hr>
      <div style="display:flex; gap:8px; align-items:center;">
        <input class="text_pole flex1" id="spack_search" type="text" placeholder="Search sprites...">
        <button class="menu_button" type="button" id="spack_all">All</button>
        <button class="menu_button" type="button" id="spack_none">None</button>
      </div>
      <div class="sfxtrig-bg-select-grid" id="spack_grid" style="margin-top:8px;"></div>
    </div>

    <div class="sfxtrig-modal-footer">
      <button class="menu_button" type="button" data-action="cancel">Cancel</button>
      <button class="menu_button" type="button" data-action="save">Save</button>
    </div>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const close = () => overlay.remove();

  const renderGrid = () => {
    const q = (modal.querySelector('#spack_search')?.value ?? '').toString().trim().toLowerCase();
    const grid = modal.querySelector('#spack_grid');
    if (!grid) return;
    grid.innerHTML = '';
    for (const it of spriteList) {
      const label = (it?.label ?? '').toString();
      if (!label) continue;
      if (q && !label.toLowerCase().includes(q)) continue;
      const active = selected.has(label);
      const card = document.createElement('div');
      card.className = 'sfxtrig-bg-select-card';
      if (active) card.classList.add('active');
      card.setAttribute('data-label', label);
      const thumb = (it?.thumb ?? '').toString();
      card.innerHTML = `
        <div style="display:flex; gap:8px; align-items:center; justify-content:space-between;">
          <span class="sfxtrig-bg-select-label">${escapeHtml(label)}</span>
          <span style="opacity:0.7; font-size:0.85em;">${active ? 'Selected' : ''}</span>
        </div>
        ${thumb ? `<img src="${escapeHtml(thumb)}" alt="${escapeHtml(label)}">` : ''}
      `;
      card.addEventListener('click', () => {
        if (selected.has(label)) selected.delete(label);
        else selected.add(label);
        renderGrid();
      });
      grid.appendChild(card);
    }
  };

  renderGrid();
  modal.querySelector('#spack_search')?.addEventListener('input', renderGrid);
  modal.querySelector('#spack_all')?.addEventListener('click', () => {
    selected.clear();
    for (const it of spriteList) {
      const label = (it?.label ?? '').toString();
      if (label) selected.add(label);
    }
    renderGrid();
  });
  modal.querySelector('#spack_none')?.addEventListener('click', () => {
    selected.clear();
    renderGrid();
  });

  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) close();
  });
  modal.querySelector('[data-action="close"]')?.addEventListener('click', close);
  modal.querySelector('[data-action="cancel"]')?.addEventListener('click', close);
  modal.querySelector('[data-action="save"]')?.addEventListener('click', () => {
    const title = (modal.querySelector('#spack_title')?.value ?? '').toString();
    const keywords = (modal.querySelector('#spack_keywords')?.value ?? '').toString()
      .split(/,/g).map(x => x.trim()).filter(Boolean);
    const requirePipes = !!modal.querySelector('#spack_require_pipes')?.checked;
    const caseSensitive = !!modal.querySelector('#spack_case_sensitive')?.checked;
    const cooldownMs = safeInt(modal.querySelector('#spack_cooldown')?.value, 800);

    pack.title = title;
    pack.keywords = keywords;
    pack.requirePipes = requirePipes;
    pack.caseSensitive = caseSensitive;
    pack.cooldownMs = cooldownMs;

    const items = [];
    const labels = Array.from(selected.values()).sort((a, b) => a.localeCompare(b));
    for (const lbl of labels) {
      const keep = prev.get(lbl) || {};
      items.push({
        spriteLabel: lbl,
        keys: keep.keys ?? '',
        enabled: keep.enabled !== false,
      });
    }
    pack.items = items;

    if (!isEdit) list.push(pack);
    saveSettings();
    if (root) renderUI(root);
    close();
  });
}


function renderSpriteLibrariesUI(root) {
  const s = getSettings();
  const kinds = [
    { key: 'action', arr: 'actions', sel: '#sfxtrig_spack_lib_action' },
    { key: 'pose', arr: 'poses', sel: '#sfxtrig_spack_lib_pose' },
    { key: 'clothes', arr: 'clothes', sel: '#sfxtrig_spack_lib_clothes' },
  ];
  for (const k of kinds) {
    const el = root.querySelector(k.sel);
    if (!el) continue;
    const arr = (s.spriteLibraries && Array.isArray(s.spriteLibraries[k.arr])) ? s.spriteLibraries[k.arr] : [];
    const prev = (spriteLibUiSelection[k.key] ?? '').toString();
    let html = '<option value="">(select)</option>';
    for (const e of arr) {
      const id = (e?.id ?? '').toString();
      const name = (e?.name ?? '').toString();
      if (!id || !name) continue;
      const sel = (id === prev) ? ' selected' : '';
      html += '<option value="' + escapeHtml(id) + '"' + sel + '>' + escapeHtml(name) + '</option>';
    }
    el.innerHTML = html;
    // ensure ui selection remains valid
    const exists = arr.some(e => (e?.id ?? '').toString() === prev);
    if (!exists) {
      spriteLibUiSelection[k.key] = '';
      el.value = '';
    }
  }
}

function openSpriteLibEditorModal({ title, name = '', prefix = '' }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'sfxtrig-modal-overlay';
    overlay.innerHTML = `
      <div class="sfxtrig-modal" style="max-width:560px;">
        <div class="sfxtrig-modal-head">
          <div class="sfxtrig-modal-title">${escapeHtml(title)}</div>
          <button class="menu_button" type="button" data-action="close"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="sfxtrig-modal-body">
          <div class="sfxtrig-grid" style="grid-template-columns: 1fr; gap:12px;">
            <div class="sfxtrig-field">
              <label class="sfxtrig-label">Enter a name</label>
              <input id="lib_name" class="text_pole" value="${escapeHtml(name)}" placeholder="bostezar">
            </div>
            <div class="sfxtrig-field">
              <label class="sfxtrig-label">Enter prefix</label>
              <input id="lib_prefix" class="text_pole" value="${escapeHtml(prefix)}" placeholder="action=">
              <div class="sfxtrig-subnote" style="margin-top:6px; opacity:0.85;">Final trigger key will be <code>prefix + name</code></div>
            </div>
          </div>
        </div>
        <div class="sfxtrig-modal-foot">
          <button class="menu_button" type="button" data-action="cancel">Cancel</button>
          <button class="menu_button" type="button" data-action="save" style="background:#7b1f1f;">Save</button>
        </div>
      </div>
    `;
    const close = (val) => {
      try { overlay.remove(); } catch {}
      resolve(val);
    };
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) close(null);
    });
    overlay.querySelector('[data-action="close"]')?.addEventListener('click', () => close(null));
    overlay.querySelector('[data-action="cancel"]')?.addEventListener('click', () => close(null));
    overlay.querySelector('[data-action="save"]')?.addEventListener('click', () => {
      const n = (overlay.querySelector('#lib_name')?.value ?? '').toString().trim();
      const p = (overlay.querySelector('#lib_prefix')?.value ?? '').toString().trim();
      if (!n || !p) return;
      close({ name: n, prefix: p });
    });
    document.body.appendChild(overlay);
    // autofocus
    try { overlay.querySelector('#lib_name')?.focus(); } catch {}
  });
}

function deleteSpriteLibEntryAndClearUsages(settings, kindArr, entryId) {
  if (!settings || !settings.spriteLibraries) return;
  const arr = settings.spriteLibraries[kindArr];
  if (!Array.isArray(arr)) return;
  settings.spriteLibraries[kindArr] = arr.filter(e => (e?.id ?? '').toString() !== (entryId ?? '').toString());
  // clear usages across all sprite items
  const packs = Array.isArray(settings.spritePacks) ? settings.spritePacks : [];
  for (const p of packs) {
    const items = Array.isArray(p?.items) ? p.items : [];
    for (const it of items) {
      if (!it) continue;
      if (kindArr === 'actions' && it.actionId === entryId) it.actionId = '';
      if (kindArr === 'poses' && it.poseId === entryId) it.poseId = '';
      if (kindArr === 'clothes' && it.clothesId === entryId) it.clothesId = '';
      if (kindArr === 'poses' && it.idleId === entryId) it.idleId = '';
    }
  }
}


function renderSpritePackCards(root) {
  const s = getSettings();
  const box = root.querySelector('#sfxtrig_spack_list');
  if (!box) return;

  updateSpriteIndexStatus(root);
  const libOptions = (kind, selectedId) => {
    const arr = (s && s.spriteLibraries && s.spriteLibraries[kind]) ? s.spriteLibraries[kind] : [];
    let html = '<option value="">(none)</option>';
    for (const e of arr) {
      const id = (e && e.id ? e.id : '').toString();
      const name = (e && e.name ? e.name : '').toString();
      if (!id || !name) continue;
      const sel = (id === (selectedId ?? '').toString()) ? ' selected' : '';
      html += '<option value="' + escapeHtml(id) + '"' + sel + '>' + escapeHtml(name) + '</option>';
    }
    return html;
  };

  const packSpriteOptions = (pack, selectedLabel) => {
    const items = Array.isArray(pack?.items) ? pack.items : [];
    const selLabel = (selectedLabel ?? '').toString();
    let html = '<option value="">(none)</option>';
    for (const it of items) {
      const lbl = (it?.spriteLabel ?? '').toString().trim();
      if (!lbl) continue;
      const sel = (lbl === selLabel) ? ' selected' : '';
      html += '<option value="' + escapeHtml(lbl) + '"' + sel + '>' + escapeHtml(lbl) + '</option>';
    }
    return html;
  };


  const q = (spritePackSearchTerm ?? '').toString().trim().toLowerCase();
  const list = Array.isArray(s.spritePacks) ? s.spritePacks : [];
  const filtered = !q ? list : list.filter((p) => {
    const title = (p?.title ?? '').toString().toLowerCase();
    const id = (p?.id ?? '').toString().toLowerCase();
    const kws = (Array.isArray(p?.keywords) ? p.keywords.join(',') : '').toLowerCase();
    const items = (Array.isArray(p?.items) ? p.items : []);
    const itText = items.map(it => `${it?.spriteLabel ?? ''}:${it?.keys ?? ''}`).join(' ').toLowerCase();
    return title.includes(q) || id.includes(q) || kws.includes(q) || itText.includes(q);
  });

  box.innerHTML = '';
  for (const p of filtered) {
    const isOpen = expandedSpritePackIds.has(p.id);
    const toggleIcon = isOpen ? 'fa-circle-chevron-up up' : 'fa-circle-chevron-down down';
    const contentStyle = isOpen ? '' : 'display:none;';

    const isActive = (p.active !== false);
    const killIcon = isActive ? 'fa-toggle-on' : 'fa-toggle-off';
    const killDim = isActive ? '' : 'opacity50p';

    const cd = safeInt(p.cooldownMs, 800);
    const kw = (Array.isArray(p.keywords) ? p.keywords : []).join(', ');
    const items = Array.isArray(p.items) ? p.items : [];

    const itemsHtml = items.map((it) => {
      const label = (it?.spriteLabel ?? '').toString().trim();
      if (!label) return '';
      const thumb = getSpriteThumb(label);
      const keys = (it?.keys ?? '').toString();
      const enabled = (it?.enabled !== false);
      return `
        <div class="sfxtrig-bg-item sfxtrig-sp-item">
          <div class="sfxtrig-bg-thumbgroup">
            <div class="sfxtrig-bg-thumbwrap">${thumb ? `<img class="sfxtrig-bg-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(label)}">` : ''}</div>

            <div class="sfxtrig-sp-underthumb">
              <div class="sfxtrig-subnote" style="margin-top:8px; opacity:0.85;">Return to idle (ms)</div>
              <input class="text_pole sfxtrig-sp-return" data-field="spriteReturnIdleMs" data-sprite-label="${escapeHtml(label)}" type="number" min="0" step="100" value="${escapeHtml(String(safeInt(it.returnToIdleMs, 0)))}" placeholder="0">

              <div class="sfxtrig-subnote" style="margin-top:8px; opacity:0.85;">Required keys preview</div>
              <div class="sfxtrig-subnote" data-role="spriteKeysPreview" data-sprite-label="${escapeHtml(label)}" style="white-space:pre-wrap; word-break:break-word;">${escapeHtml(spriteItemRequiredPreview(s, it))}</div>
            </div>
          </div>

          <div class="sfxtrig-bg-body">
            <div class="sfxtrig-bg-toprow">
              <div class="sfxtrig-bg-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
              <div class="sfxtrig-bg-actions">
                <label class="checkbox_label" style="margin:0 8px 0 0;">
                  <input type="checkbox" data-field="itemEnabled" data-sprite-label="${escapeHtml(label)}" ${enabled ? 'checked' : ''}>
                  <span>On</span>
                </label>
                <button class="menu_button" type="button" data-action="test" data-kind="spritepack" data-id="${escapeHtml(p.id)}" data-sprite-label="${escapeHtml(label)}" title="Test">
                  <i class="fa-solid fa-eye"></i>
                </button>
                <button class="menu_button" type="button" data-action="remove_sprite_item" data-kind="spritepack" data-id="${escapeHtml(p.id)}" data-sprite-label="${escapeHtml(label)}" title="Remove" style="color:#ff4d4d;">
                  <i class="fa-solid fa-trash-can"></i>
                </button>
              </div>
            </div>

            <div class="sfxtrig-bg-row sfxtrig-bg-row-tight">
              <div class="sfxtrig-bg-field" style="flex:1;">
                <div style="display:flex; gap:12px; flex-wrap:wrap;">
                  <div style="min-width:160px; flex:1;">
                    <span class="sfxtrig-bg-field-label">Action</span>
                    <select class="text_pole" data-field="spriteAction" data-sprite-label="${escapeHtml(label)}">${libOptions('actions', it.actionId)}</select>
                  </div>
                  <div style="min-width:160px; flex:1;">
                    <span class="sfxtrig-bg-field-label">Pose</span>
                    <select class="text_pole" data-field="spritePose" data-sprite-label="${escapeHtml(label)}">${libOptions('poses', it.poseId)}</select>
                  </div>
                  <div style="min-width:160px; flex:1;">
                    <span class="sfxtrig-bg-field-label">Clothes</span>
                    <select class="text_pole" data-field="spriteClothes" data-sprite-label="${escapeHtml(label)}">${libOptions('clothes', it.clothesId)}</select>
                  </div>
                  <div style="min-width:160px; flex:1;">
                    <span class="sfxtrig-bg-field-label">Idle sprite</span>
                    <select class="text_pole" data-field="spriteIdle" data-sprite-label="${escapeHtml(label)}">${packSpriteOptions(p, it.idleSpriteLabel)}</select>
                  </div>
                </div>
              </div>
            </div>

            <div class="sfxtrig-bg-row sfxtrig-bg-row-tight">
              <div class="sfxtrig-bg-field" style="flex:1;">
                <span class="sfxtrig-bg-field-label">Keys Sprite (ALL required)</span>
                <textarea class="text_pole" data-field="spriteKeys" data-sprite-label="${escapeHtml(label)}" rows="2" placeholder="Optional">${escapeHtml(keys)}</textarea>
              </div>
            </div>
</div>
        </div>
      `;
    }).join('');

    const form = document.createElement('form');
    form.className = 'world_entry_form wi-card-entry sfxtrig-entry';
    form.setAttribute('data-kind', 'spritepack');
    form.setAttribute('data-id', p.id);

    form.innerHTML = `
      <div class="inline-drawer wide100p">
        <div class="inline-drawer-header gap5px padding0">
          <div class="gap5px world_entry_thin_controls wide100p alignitemscenter">
            <div class="inline-drawer-toggle fa-fw fa-solid inline-drawer-icon interactable ${toggleIcon}" tabindex="0" role="button"></div>
            <div class="fa-solid ${killIcon} killSwitch sfxtrig-killSwitch ${killDim}" title="Toggle entry's active state" tabindex="0" role="button"></div>
            <div class="flex-container alignitemscenter wide100p">
              <div class="WIEntryTitleAndStatus flex-container flex1 alignitemscenter">
                <div class="flex-container flex1">
                  <textarea class="text_pole" rows="1" data-field="title" placeholder="Pack title">${escapeHtml(p.title ?? '')}</textarea>
                </div>
                <span class="sfxtrig-entry-id" title="Items in pack"><code>${p.items?.length ?? 0} Sprites</code></span>
              </div>
              <div class="WIEnteryHeaderControls flex-container">
                <button class="menu_button" type="button" data-action="edit" data-kind="spritepack" data-id="${escapeHtml(p.id)}" title="Edit sprite selection">Select</button>
                <button class="menu_button" type="button" data-action="delete" data-kind="spritepack" data-id="${escapeHtml(p.id)}" title="Delete pack">Delete</button>
              </div>
            </div>
          </div>
        </div>

        <div class="inline-drawer-content" style="${contentStyle}">
          <div class="sfxtrig-grid">
            <label>
              Pack keywords
              <input class="text_pole" data-field="keywords" value="${escapeHtml(kw)}" placeholder="ubicacion=DORMITORIO">
            </label>

            <label>
              Cooldown (ms)
              <input class="text_pole" data-field="cooldownMs" type="number" min="0" step="50" value="${escapeHtml(String(cd))}">
            </label>

            <label class="checkbox_label">
              <input type="checkbox" data-field="requirePipes" ${p.requirePipes ? 'checked' : ''}>
              <span>Require |pipe| tags</span>
            </label>

            <label class="checkbox_label">
              <input type="checkbox" data-field="caseSensitive" ${p.caseSensitive ? 'checked' : ''}>
              <span>Case-sensitive match</span>
            </label>
          </div>

          <div style="margin-top:8px;">
            ${itemsHtml || `<div class="sfxtrig-subnote">No sprites selected. Click Select.</div>`}
          </div>
        </div>
      </div>
    `;

    box.appendChild(form);
  }
}

function renderSpriteCards(root) {
  const s = getSettings();
  const box = root.querySelector('#sfxtrig_sprite_list');
  if (!box) return;

  const q = (spriteSearchTerm ?? '').toString().trim().toLowerCase();
  const list = Array.isArray(s.spriteTriggers) ? s.spriteTriggers : [];
  const filtered = !q ? list : list.filter((t) => {
    const title = (t?.title ?? '').toString().toLowerCase();
    const id = (t?.id ?? '').toString().toLowerCase();
    const kws = (Array.isArray(t?.keywords) ? t.keywords.join(',') : '').toLowerCase();
    const ex = (t?.expressionName ?? '').toString().toLowerCase();
    return title.includes(q) || id.includes(q) || kws.includes(q) || ex.includes(q);
  });

  box.innerHTML = '';
  for (const t of filtered) {
    const kw = (Array.isArray(t.keywords) ? t.keywords : []).join(', ');
    const isOpen = expandedSpriteIds.has(t.id);
    const toggleIcon = isOpen ? 'fa-circle-chevron-up up' : 'fa-circle-chevron-down down';
    const contentStyle = isOpen ? '' : 'display:none;';

    const isActive = (t.active !== false);
    const killIcon = isActive ? 'fa-toggle-on' : 'fa-toggle-off';
    const killDim = isActive ? '' : 'opacity50p';

    const cd = safeInt(t.cooldownMs, 1200);

    const form = document.createElement('form');
    form.className = 'world_entry_form wi-card-entry sfxtrig-entry';
    form.setAttribute('data-kind', 'sprite');
    form.setAttribute('data-id', t.id);

    form.innerHTML = `
      <div class="inline-drawer wide100p">
        <div class="inline-drawer-header gap5px padding0">
          <div class="gap5px world_entry_thin_controls wide100p alignitemscenter">
            <div class="inline-drawer-toggle fa-fw fa-solid inline-drawer-icon interactable ${toggleIcon}" tabindex="0" role="button"></div>
            <div class="fa-solid ${killIcon} killSwitch sfxtrig-killSwitch ${killDim}" title="Toggle entry's active state" tabindex="0" role="button"></div>
            <div class="flex-container alignitemscenter wide100p">
              <div class="WIEntryTitleAndStatus flex-container flex1 alignitemscenter">
                <div class="flex-container flex1">
                  <textarea class="text_pole" rows="1" data-field="title" placeholder="Entry Title/Memo">${escapeHtml(t.title ?? '')}</textarea>
                </div>
                <span class="sfxtrig-entry-id"><code>${escapeHtml(t.id)}</code></span>
              </div>
              <div class="WIEnteryHeaderControls flex-container">
                <i class="menu_button duplicate_entry_button fa-solid fa-paste interactable" title="Duplicate entry" tabindex="0" role="button" data-action="duplicate" data-kind="sprite" data-id="${escapeHtml(t.id)}"></i>
                <i class="menu_button delete_entry_button fa-solid fa-trash-can interactable" title="Delete entry" tabindex="0" role="button" data-action="delete" data-kind="sprite" data-id="${escapeHtml(t.id)}"></i>
              </div>
            </div>
          </div>
        </div>

        <div class="inline-drawer-content paddingBottom5px" style="${contentStyle}">
          <div class="sfxtrig-entry-grid">
            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" class="sfxtrig-input" data-field="requirePipes" ${t.requirePipes ? 'checked' : ''}>
              <span>Pipes only</span>
            </label>

            <label>
              Start Pipe
              <input class="text_pole" data-field="tagStart" value="${escapeHtml(getSettings().tagDelimiters?.start ?? '|')}">
            </label>

            <label>
              End Pipe
              <input class="text_pole" data-field="tagEnd" value="${escapeHtml(getSettings().tagDelimiters?.end ?? '|')}">
            </label>

            <label>
              Expression label
              <input class="text_pole" data-field="expressionName" value="${escapeHtml(t.expressionName ?? '')}" placeholder="laugh">
            </label>
          </div>

          <div class="sfxtrig-entry-grid">
            <label>
              Keywords (comma-separated)
              <textarea class="text_pole" rows="2" data-field="keywords" placeholder="reir, carcajada">${escapeHtml(kw)}</textarea>
            </label>

            <div>
              <small>Cooldown ms</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="5000" step="50" data-field="cooldownMs" value="${Math.max(0, cd)}">
                <span class="sfxtrig-range-val" data-out="cooldownMs">${Math.max(0, cd)}</span>
              </div>
            </div>
          </div>

          <div class="flex-container justifySpaceBetween alignitemscenter">
            <button class="menu_button" type="button" data-action="test" data-kind="sprite" data-id="${escapeHtml(t.id)}">Test</button>
          </div>
        </div>
      </div>
    `;

    box.appendChild(form);
  }
}

function renderEmotionCards(root) {
  const s = getSettings();
  const box = root.querySelector('#sfxtrig_emotion_list');
  if (!box) return;

  const q = (emotionSearchTerm ?? '').toString().trim().toLowerCase();
  const list = Array.isArray(s.emotionTriggers) ? s.emotionTriggers : [];

  const filtered = !q ? list : list.filter((t) => {
    const title = (t?.title ?? '').toString().toLowerCase();
    const id = (t?.id ?? '').toString().toLowerCase();
    const kws = (Array.isArray(t?.keywords) ? t.keywords.join(',') : '').toLowerCase();
    const src = (t?.src ?? '').toString().toLowerCase();
    const pack = (t?.soundPack ?? '').toString().toLowerCase();
    return title.includes(q) || id.includes(q) || kws.includes(q) || src.includes(q) || pack.includes(q);
  });

  box.innerHTML = '';
  for (const t of filtered) {
    const kw = (Array.isArray(t.keywords) ? t.keywords : []).join(', ');

    const isOpen = expandedEmotionIds.has(t.id);
    const toggleIcon = isOpen ? 'fa-circle-chevron-up up' : 'fa-circle-chevron-down down';
    const contentStyle = isOpen ? '' : 'display:none;';

    const isActive = (t.active !== false);
    const killIcon = isActive ? 'fa-toggle-on' : 'fa-toggle-off';
    const killDim = isActive ? '' : 'opacity50p';

    const vol = Number(t.volume ?? 0.8);
    const rc = safeInt(t.repeatCount, 1);
    const cd = safeInt(t.cooldownMs, 1400);

    const selPack = (t.soundPack ?? SOUND_PACK_CUSTOM).toString();
    const filesCount = (selPack && selPack !== SOUND_PACK_CUSTOM) ? getSoundPackFiles(selPack).length : 0;
    const packLabel = (selPack === SOUND_PACK_ROOT) ? '(root) sounds/' : selPack;
    const inlineNote = t.audioDataUrl ? 'Inline audio is set and takes priority.' : '';
    const showCustom = (selPack === SOUND_PACK_CUSTOM || !selPack);

    const form = document.createElement('form');
    form.className = 'world_entry_form wi-card-entry sfxtrig-entry';
    form.setAttribute('data-kind', 'emotion');
    form.setAttribute('data-id', t.id);

    form.innerHTML = `
      <div class="inline-drawer wide100p">
        <div class="inline-drawer-header gap5px padding0">
          <div class="gap5px world_entry_thin_controls wide100p alignitemscenter">
            <div class="inline-drawer-toggle fa-fw fa-solid inline-drawer-icon interactable ${toggleIcon}" tabindex="0" role="button"></div>
            <div class="fa-solid ${killIcon} killSwitch sfxtrig-killSwitch ${killDim}" title="Toggle entry's active state" tabindex="0" role="button"></div>
            <div class="flex-container alignitemscenter wide100p">
              <div class="WIEntryTitleAndStatus flex-container flex1 alignitemscenter">
                <div class="flex-container flex1">
                  <textarea class="text_pole" rows="1" data-field="title" placeholder="Entry Title/Memo">${escapeHtml(t.title ?? '')}</textarea>
                </div>
                <span class="sfxtrig-entry-id"><code>${escapeHtml(t.id)}</code></span>
              </div>
              <div class="WIEnteryHeaderControls flex-container">
                <i class="menu_button duplicate_entry_button fa-solid fa-paste interactable" title="Duplicate entry" tabindex="0" role="button" data-action="duplicate" data-kind="emotion" data-id="${escapeHtml(t.id)}"></i>
                <i class="menu_button delete_entry_button fa-solid fa-trash-can interactable" title="Delete entry" tabindex="0" role="button" data-action="delete" data-kind="emotion" data-id="${escapeHtml(t.id)}"></i>
              </div>
            </div>
          </div>
        </div>

        <div class="inline-drawer-content paddingBottom5px" style="${contentStyle}">
          <div class="sfxtrig-entry-grid">
            <label class="checkbox flex-container alignitemscenter flexNoGap">
              <input type="checkbox" class="sfxtrig-input" data-field="requirePipes" ${t.requirePipes ? 'checked' : ''}>
              <span>Pipes only</span>
            </label>

            <label>
              Start Pipe
              <input class="text_pole" data-field="tagStart" value="${escapeHtml(getSettings().tagDelimiters?.start ?? '|')}">
            </label>

            <label>
              End Pipe
              <input class="text_pole" data-field="tagEnd" value="${escapeHtml(getSettings().tagDelimiters?.end ?? '|')}">
            </label>

            <label>
              Sound Collection
              <select class="text_pole" data-field="soundPack">
                ${renderSoundPackOptions(selPack)}
              </select>
              <div class="sfxtrig-pack-meta">
                <small>${inlineNote}</small>
                ${selPack && selPack !== SOUND_PACK_CUSTOM ? `<small>Pack: <code>${escapeHtml(packLabel)}</code> (${filesCount} files)</small>` : `<small>Custom list: comma-separated paths</small>`}
              </div>
            </label>
          </div>

          <div class="sfxtrig-entry-grid">
            <label>
              Emotions (comma-separated)
              <textarea class="text_pole" rows="2" data-field="keywords" placeholder="angry, sad">${escapeHtml(kw)}</textarea>
            </label>

            <label style="${showCustom ? '' : 'display:none;'}">
              Custom sources (comma-separated)
              <input class="text_pole" data-field="src" value="${escapeHtml(t.src ?? '')}" placeholder="sounds/emo_angry_1.wav, sounds/emo_angry_2.wav">
              <input class="sfxtrig-input-file" data-field="file" type="file" accept="audio/*" title="Import inline audio (base64)">
            </label>

            <div>
              <small>Volume</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="1" step="0.01" data-field="volume" value="${clamp01(vol)}">
                <span class="sfxtrig-range-val" data-out="volume">${clamp01(vol).toFixed(2)}</span>
              </div>

              <small>Repeats</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="10" step="1" data-field="repeatCount" value="${Math.max(0, rc)}">
                <span class="sfxtrig-range-val" data-out="repeatCount">${Math.max(0, rc)}</span>
              </div>

              <small>Cooldown ms</small>
              <div class="sfxtrig-range">
                <input type="range" min="0" max="5000" step="50" data-field="cooldownMs" value="${Math.max(0, cd)}">
                <span class="sfxtrig-range-val" data-out="cooldownMs">${Math.max(0, cd)}</span>
              </div>
            </div>
          </div>

          <div class="flex-container justifySpaceBetween alignitemscenter">
            <button class="menu_button" type="button" data-action="test" data-kind="emotion" data-id="${escapeHtml(t.id)}">Test</button>
          </div>
        </div>
      </div>
    `;

    box.appendChild(form);
  }
  dopEnsureDrawerIcons(root);
  // Drawer toggling is handled by delegated listener.

}

function escapeHtml(s) {
  return (s ?? '').toString()
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderUI(root) {
  const s = getSettings();

  const setVal = (sel, v) => {
    const el = root.querySelector(sel);
    if (!el) return;
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = v;
  };

  setVal('#sfxtrig_enabled', s.enabled);
  setVal('#sfxtrig_scan_mode', s.scanMode);
  setVal('#sfxtrig_tag_start', s.tagDelimiters?.start ?? '|');
  setVal('#sfxtrig_tag_end', s.tagDelimiters?.end ?? '|');
  setVal('#sfxtrig_realtime_enabled', s.realtimeEnabled);
  setVal('#sfxtrig_realtime_debounce', s.realtimeDebounceMs);

  const kwSearch = root.querySelector('#sfxtrig_keyword_search');
  if (kwSearch) kwSearch.value = keywordSearchTerm;

  const bgSearch = root.querySelector('#sfxtrig_bg_search');
  if (bgSearch) bgSearch.value = bgSearchTerm;
  const spriteSearch = root.querySelector('#sfxtrig_sprite_search');
  if (spriteSearch) spriteSearch.value = spriteSearchTerm;
  const emoSearch = root.querySelector('#sfxtrig_emotion_search');
  if (emoSearch) emoSearch.value = emotionSearchTerm;

  setVal('#sfxtrig_fuzzy_enabled', s.fuzzyEnabled);
  setVal('#sfxtrig_fuzzy_threshold', s.fuzzyThreshold);
  setVal('#sfxtrig_fuzzy_threshold_counter', s.fuzzyThreshold);
  root.querySelector('#sfxtrig_fuzzy_threshold_val').textContent = String(s.fuzzyThreshold);

  setVal('#sfxtrig_global_volume', s.globalVolume);
  setVal('#sfxtrig_global_volume_counter', s.globalVolume);
  root.querySelector('#sfxtrig_global_volume_val').textContent = String(s.globalVolume);

  setVal('#sfxtrig_multi_sound_mode', s.multiSoundMode);

  setVal('#sfxtrig_max_sounds', s.maxSoundsPerMessage);
  setVal('#sfxtrig_global_cooldown', s.globalCooldownMs);

  // Background triggers
  setVal('#sfxtrig_bg_enabled', s.playBackgroundTriggers);
  setVal('#sfxtrig_bg_global_cooldown', s.backgroundGlobalCooldownMs);
  setVal('#sfxtrig_bg_multi_mode', s.backgroundMultiMode);

  // Custom Sprite Packs
  setVal('#sfxtrig_spack_enabled', s.playSpritePackTriggers);
  setVal('#sfxtrig_spack_global_cooldown', s.spritePackGlobalCooldownMs);

  // Sprite triggers
  setVal('#sfxtrig_sprite_enabled', s.playSpriteTriggers);
  setVal('#sfxtrig_sprite_global_cooldown', s.spriteGlobalCooldownMs);
  setVal('#sfxtrig_sprite_apply_delay', s.spriteApplyDelayMs);
  setVal('#sfxtrig_sprite_multi_mode', s.spriteMultiMode);

  setVal('#sfxtrig_sprite_lock_enabled', s.spriteLockEnabled);
  setVal('#sfxtrig_sprite_lock_duration', s.spriteLockDurationMs);
  setVal('#sfxtrig_sprite_lock_interval', s.spriteLockReapplyIntervalMs);

  setVal('#sfxtrig_emotion_enabled', s.playEmotionSounds);
  setVal('#sfxtrig_emotion_change_only', s.playEmotionOnChangeOnly);
  setVal('#sfxtrig_emotion_source', s.emotionSource);

  renderKeywordCards(root);
  renderBackgroundCards(root);
  renderSpriteLibrariesUI(root);
  renderSpritePackCards(root);
  renderEmotionCards(root);

  updateSoundPacksStatus(root);
}

/** -------------------------
 *  Boot
 *  ------------------------- */

(function init() {
  const { eventSource, event_types } = SillyTavern.getContext();

  // When app is ready, mount UI + bind events.
  eventSource.on(event_types.APP_READY, async () => {
    try {
      dopBindInlineDrawerDelegation();
      await mountSettingsUI();
      dopBindInlineDrawerDelegation();
      // Start realtime streaming observer (best-effort)
      startStreamingObserver();
      startExpressionObserver();
    } catch (err) {
      console.error('[SFX Triggers] Failed to mount settings UI', err);
    }
  });

  // Play sounds when the AI character message is fully rendered
  eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => {
    try { handleCharacterMessageRendered(); } catch (err) { console.error('[SFX Triggers] handler error', err); }
  });

  // Run unified audio timeline once when generation ends (realtime mode).
  // This avoids multiple unified enqueues during incremental streaming renders.
  if (event_types?.GENERATION_ENDED) {
    eventSource.on(event_types.GENERATION_ENDED, () => {
      try { handleCharacterMessageRendered({ final: true }); } catch (err) { console.error('[SFX Triggers] generation-ended handler error', err); }
    });
  }

})();
