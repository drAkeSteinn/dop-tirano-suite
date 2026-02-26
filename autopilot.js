import { waitForAudioQueueIdle } from './audio_bus.js';

/*
  Auto Pilot module for dop-tirano-suite
  - Adds a robot button near the Send button.
  - Generates a user message using SillyTavern's generateRaw() with a custom prompt (Main Prompt + last X messages).
  - Supports Auto mode: after each assistant message finishes, waits cooldown, then generates+auto-sends.
  - Stores Main Prompt, context size, trigger mode, and cooldown in extensionSettings.

  Notes:
  - This module intentionally avoids deep core imports to keep compatibility.
  - Persona is applied by temporarily overriding power_user.persona_description if available.
*/

const MODULE_NAME = 'dop_autopilot';

const DEFAULT_SETTINGS = {
  enabled: true,
  mainPrompt: '',
  cooldownSeconds: 2.0,
  historyCount: 10,
  triggerMode: 'cooldown', // 'cooldown' | 'audio_end'
  autoEnabled: false,
};

function getSettings() {
  const ctx = SillyTavern.getContext();
  const { extensionSettings, saveSettingsDebounced } = ctx;

  if (!extensionSettings[MODULE_NAME]) {
    extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    saveSettingsDebounced();
  }

  const s = extensionSettings[MODULE_NAME];
  
  // Migration: persona -> mainPrompt
  if (Object.hasOwn(s, 'persona') && !Object.hasOwn(s, 'mainPrompt')) {
    s.mainPrompt = s.mainPrompt;
  }
for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(s, k)) s[k] = structuredClone(DEFAULT_SETTINGS[k]);
  }
  return s;
}

function saveSettings() {
  const { saveSettingsDebounced } = SillyTavern.getContext();
  saveSettingsDebounced();
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function clampInt(n, min, max) {
  const x = Number.parseInt(n, 10);
  if (!Number.isFinite(x)) return min;
  return Math.min(max, Math.max(min, x));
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

function buildRawPromptMessages(mainPrompt, recentMessages) {
  const mp = (mainPrompt || '').trim();

  const system = (mp ? mp + "\n\n" : "") +
`TASK
Write the next USER message in this chat.

RULES
- Output ONLY the user's message content.
- No role labels, no quotes, no narration, no markdown fences.
- Keep it coherent with the conversation and follow the Main Prompt strictly.`;

  const out = [{ role: 'system', content: system }];

  for (const m of recentMessages) {
    const role = isUserMessage(m) ? 'user' : 'assistant';
    const text = getMessageText(m).trim();
    if (text) out.push({ role, content: text });
  }

  out.push({ role: 'user', content: 'Write the next message now.' });
  return out;
}

function isStopVisible() {
  const stop = document.getElementById('mes_stop');
  if (!stop) return false;
  const style = window.getComputedStyle(stop);
  return style && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
}

function getTextarea() {
  return document.getElementById('send_textarea');
}

function getImpersonateButton() {
  return document.getElementById('mes_impersonate');
}

function getSendButton() {
  return document.getElementById('send_but');
}

function updateButtonState() {
  const s = getSettings();
  const btn = document.getElementById('dop_autopilot_btn');
  if (!btn) return;
  btn.classList.toggle('dop-autopilot-active', !!s.autoEnabled);
  btn.classList.toggle('fa-robot', !s.autoEnabled);
  btn.classList.toggle('fa-stop-circle', !!s.autoEnabled);
  btn.title = s.autoEnabled
    ? 'Auto Pilot ON (click to stop)'
    : 'Auto Pilot (click to generate+send, and enable auto)';
}

function injectButton() {
  const right = document.getElementById('rightSendForm');
  if (!right) return;

  if (document.getElementById('dop_autopilot_btn')) return;

  const btn = document.createElement('div');
  btn.id = 'dop_autopilot_btn';
  btn.className = 'fa-solid fa-robot interactable';
  btn.tabIndex = 0;
  btn.title = 'Auto Pilot';

  // Insert before send button if possible
  const send = getSendButton();
  if (send && send.parentElement === right) {
    right.insertBefore(btn, send);
  } else {
    right.appendChild(btn);
  }

  btn.addEventListener('click', async () => {
    const s = getSettings();
    if (!s.enabled) return;

    // Toggle auto: OFF -> ON (also send once), ON -> OFF
    s.autoEnabled = !s.autoEnabled;
    saveSettings();
    updateButtonState();

    if (s.autoEnabled) {
      // Send immediately (manual kick)
      try { await generateAndSendOnce({ reason: 'manual-toggle' }); } catch (e) { console.error('[AutoPilot] manual send failed', e); }
    }
  });

  updateButtonState();
}

/**
 * Temporarily applies persona for generation by overriding power_user.persona_description if present.
 */
function withTempPersona(personaText, fn) {
  const ctx = SillyTavern.getContext();
  const pu = ctx.power_user ?? window.power_user ?? null;
  if (!pu || typeof pu !== 'object') return fn();

  const key = 'persona_description';
  const had = Object.hasOwn(pu, key);
  const prev = pu[key];

  try {
    const p = (personaText || '').trim();
    if (p) {
      // Prepend to existing persona if any.
      pu[key] = prev ? `${p}\n\n${prev}` : p;
    }
    return fn();
  } finally {
    if (had) pu[key] = prev;
    else {
      try { delete pu[key]; } catch {}
    }
  }
}

let generationLock = false;

async function waitForImpersonateOutput(prevVal, timeoutMs = 60000) {
  const ta = getTextarea();
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const now = (ta?.value ?? '').trim();

    // Heuristic: textarea changed and generation is not active
    if (now && now !== prevVal && !isStopVisible()) return now;

    await sleep(200);
  }
  throw new Error('Timed out waiting for impersonate output');
}

/**
 * Generates user message using ST's impersonate and immediately sends it.
 * NOTE: We rely on ST's internal context + model settings; persona is applied via temp override.
 */

async function generateAndSendOnce({ reason = 'auto' } = {}) {
  const s = getSettings();
  if (!s.enabled) return;
  if (generationLock) return;

  const ta = getTextarea();
  if (!ta) return;

  // Don't stomp user typing.
  if ((ta.value || '').trim().length > 0 && reason !== 'manual-toggle') {
    return;
  }

  const send = getSendButton();
  if (!send) {
    console.warn('[AutoPilot] Missing #send_but; cannot run.');
    return;
  }

  const ctx = SillyTavern.getContext();
  const { generateRaw } = ctx;

  if (typeof generateRaw !== 'function') {
    console.warn('[AutoPilot] generateRaw() not available on context; cannot run.');
    return;
  }

  generationLock = true;

  try {
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const n = clampInt(s.historyCount, 2, 50);

    const recent = chat
      .filter(m => !isSystemMessage(m))
      .slice(-n);

    const prompt = buildRawPromptMessages(s.mainPrompt ?? s.mainPrompt ?? '', recent);

    const result = await generateRaw({ prompt });
    const out = (typeof result === 'string'
      ? result
      : (result?.text ?? result?.content ?? result?.message ?? '')).toString().trim();

    if (!out) return;

    // If user typed in the meantime, skip sending
    if ((ta.value || '').trim().length > 0 && reason !== 'manual-toggle') return;

    ta.value = out;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));

    send.click();
  } catch (e) {
    console.error('[AutoPilot] generateAndSendOnce failed', e);
  } finally {
    generationLock = false;
  }
}


let autoTimer = null;


function scheduleAuto() {
  const s = getSettings();
  if (!s.enabled || !s.autoEnabled) return;

  // Don't run while generation is active
  if (isStopVisible()) return;

  if (autoTimer) {
    clearTimeout(autoTimer);
    autoTimer = null;
  }

  const mode = (s.triggerMode || 'cooldown');

  const ms = mode === 'cooldown'
    ? Math.max(0, Number(s.cooldownSeconds) || 0) * 1000
    : 50; // small debounce; we will wait on audio queue inside

  autoTimer = setTimeout(async () => {
    autoTimer = null;

    const s2 = getSettings();
    if (!s2.autoEnabled || !s2.enabled) return;
    if (isStopVisible()) return;

    try {
      if ((s2.triggerMode || 'cooldown') === 'audio_end') {
        // Wait for unified TTS+SFX queue to finish
        await waitForAudioQueueIdle();
      }
      await generateAndSendOnce({ reason: 'auto' });
    } catch (e) {
      console.error('[AutoPilot] auto run failed', e);
    }
  }, ms);
}


function bindSettingsUI() {
  const mainPrompt = document.getElementById('dop_autopilot_persona'); // keep id for compatibility
  const historyCount = document.getElementById('dop_autopilot_history_count');
  const triggerMode = document.getElementById('dop_autopilot_trigger_mode');
  const cooldown = document.getElementById('dop_autopilot_cooldown');
  const cooldownVal = document.getElementById('dop_autopilot_cooldown_value');
  const enabled = document.getElementById('dop_autopilot_enabled');
  const autoToggle = document.getElementById('dop_autopilot_auto_toggle');
  const genOnce = document.getElementById('dop_autopilot_generate_once');
  const status = document.getElementById('dop_autopilot_status');

  if (!mainPrompt || !cooldown || !cooldownVal || !enabled || !autoToggle || !genOnce || !status) return false;

  const s = getSettings();
  enabled.checked = !!s.enabled;
  mainPrompt.value = (s.mainPrompt ?? s.persona ?? '') || '';
  cooldown.value = String(s.cooldownSeconds ?? 2.0);
  cooldownVal.textContent = `${Number(cooldown.value).toFixed(1)}s`;
  autoToggle.checked = !!s.autoEnabled;
  status.textContent = s.autoEnabled ? 'ON' : 'OFF';

  enabled.addEventListener('change', () => {
    const st = getSettings();
    st.enabled = !!enabled.checked;
    saveSettings();
  });

  mainPrompt.addEventListener('input', () => {
    const st = getSettings();
    st.mainPrompt = mainPrompt.value ?? '';
    saveSettings();
  });

  cooldown.addEventListener('input', () => {
    cooldownVal.textContent = `${Number(cooldown.value).toFixed(1)}s`;
  });

  if (historyCount) {
    historyCount.value = String(Number(s.historyCount ?? 10) || 10);
    historyCount.addEventListener('change', () => {
      const s2 = getSettings();
      s2.historyCount = clampInt(historyCount.value, 2, 50);
      ctx.saveSettingsDebounced();
    });
  }

  if (triggerMode) {
    triggerMode.value = (s.triggerMode || 'cooldown');
    triggerMode.addEventListener('change', () => {
      const s2 = getSettings();
      s2.triggerMode = triggerMode.value === 'audio_end' ? 'audio_end' : 'cooldown';
      ctx.saveSettingsDebounced();
    });
  }

  cooldown.addEventListener('change', () => {
    const st = getSettings();
    st.cooldownSeconds = Number(cooldown.value);
    saveSettings();
  });

  autoToggle.addEventListener('change', async () => {
    const st = getSettings();
    st.autoEnabled = !!autoToggle.checked;
    saveSettings();

    status.textContent = st.autoEnabled ? 'ON' : 'OFF';
    updateButtonState();

    // If enabling, kick once immediately.
    if (st.autoEnabled) {
      try { await generateAndSendOnce({ reason: 'manual-toggle' }); } catch {}
    } else {
      clearTimeout(autoTimer);
    }
  });

  genOnce.addEventListener('click', async () => {
    try { await generateAndSendOnce({ reason: 'manual' }); } catch (e) { console.error(e); }
  });

  return true;
}

(function init() {
  const { eventSource, event_types } = SillyTavern.getContext();

  eventSource.on(event_types.APP_READY, async () => {
    // Inject button near send
    injectButton();

    // Bind UI once settings DOM exists (mounted by sfx.js)
    for (let i = 0; i < 50; i++) {
      if (bindSettingsUI()) break;
      await sleep(100);
    }
  });

  // After each assistant message rendered, schedule auto.
  eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => {
    try { scheduleAuto(); } catch (e) { console.error('[AutoPilot] schedule error', e); }
  });
})();
