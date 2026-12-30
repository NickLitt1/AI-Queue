// Starting a workflow run when GitHub has a bad moment (HTTP 5xx, no connection).

/** Waits before the second and third try. */
export const RETRY_WAITS_MS = [5_000, 20_000];

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** GitHub's trouble, not a refusal: a 4xx fails the same way every time. */
const transient = (message) => /\bHTTP 5\d\d\b|error connecting|timeout|connection (reset|refused)|\bEOF\b/i.test(message);

/**
 * Runs `start`, and again when it fails for a reason that passes. An error can come back for a run that
 * did start, so it looks for that run first; when it can't look, it doesn't try again.
 * @param start throws when the start failed
 * @param exists (since: ms) => whether a run started since then is there
 */
export function dispatchRetrying({ start, exists, waits = RETRY_WAITS_MS, log = console.log }) {
  const since = Date.now();
  for (let i = 0; ; i++) {
    try {
      return void start();
    } catch (e) {
      if (!transient(e.message)) throw e;
      // Also after the last try. The wait gives a run that did start time to show up.
      sleep(waits[Math.min(i, waits.length - 1)] ?? 0);
      let there;
      try {
        there = exists(since);
      } catch (e2) {
        throw new Error(`${e.message} (and can't tell whether it started: ${e2.message})`);
      }
      if (there) return void log("watch-prs: GitHub reported an error, but the run did start");
      if (i >= waits.length) throw e;
      log(`watch-prs: starting the run failed, trying again: ${e.message.replace(/\s+/g, " ")}`);
    }
  }
}
