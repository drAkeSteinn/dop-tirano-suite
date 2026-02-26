/* 
  Unified Audio Bus for SFX + TTS Suite
  - Ensures strict sequential playback across SFX and TTS
  - Supports cancellation (clears pending items by bumping a token)
*/

// Make the bus a true singleton even if modules are imported via different URLs.
// (SillyTavern can mount extensions under varying base paths.)
const GLOBAL_KEY = '__DOP_TIRANO_AUDIO_BUS__';

function createBus() {
  let chain = Promise.resolve();
  let token = 0;

  /**
   * Cancel all pending tasks (best effort).
   * Already-playing audio must be stopped by the caller (e.g. pausing Audio element).
   */
  function cancelAllAudioTasks() {
    token++;
    // Reset chain so new tasks don't wait on old ones (old tasks will self-skip by token)
    chain = Promise.resolve();
  }

  /**
   * Enqueue an async task to run strictly after previous tasks.
   * @param {() => Promise<void>} task
   * @param {string} [label]
   */
  function enqueueAudioTask(task, label = '') {
    const myToken = token;
    chain = chain.then(async () => {
      if (myToken !== token) return;
      try {
        await task();
      } catch (err) {
        console.warn('[SFX+TTS] Audio task error', label, err);
      }
    });
    return chain;
  }

  /**
   * Utility: small delay that respects cancellation token.
   */
  async function delayMs(ms) {
    const myToken = token;
    if (!ms || ms <= 0) return;
    await new Promise(r => setTimeout(r, ms));
    if (myToken !== token) throw new Error('Cancelled');
  }

  /**
   * Read current token for local cancellation checks.
   */
  function getAudioBusToken() {
    return token;
  }


  /**
   * Promise that resolves when the current queue becomes idle.
   * Useful for synchronizing non-audio actions (e.g., Auto Pilot) after TTS+SFX playback.
   */
  function whenIdle() {
    return chain;
  }

  return { cancelAllAudioTasks, enqueueAudioTask, delayMs, getAudioBusToken, whenIdle };
}

// Attach or reuse the singleton.
const _global = (typeof window !== 'undefined' ? window : globalThis);
const bus = _global[GLOBAL_KEY] || (_global[GLOBAL_KEY] = createBus());

/**
 * Cancel all pending tasks (best effort).
 * Already-playing audio must be stopped by the caller (e.g. pausing Audio element).
 */
export const cancelAllAudioTasks = bus.cancelAllAudioTasks;

/**
 * Enqueue an async task to run strictly after previous tasks.
 * @param {() => Promise<void>} task
 * @param {string} [label]
 */
export const enqueueAudioTask = bus.enqueueAudioTask;

/**
 * Utility: small delay that respects cancellation token.
 */
export const delayMs = bus.delayMs;

/**
 * Read current token for local cancellation checks.
 */
export const getAudioBusToken = bus.getAudioBusToken;


/**
 * Promise that resolves when all enqueued audio tasks have finished.
 */
export const waitForAudioQueueIdle = () => bus.whenIdle();
