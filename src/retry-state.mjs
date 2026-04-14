// Pure: per-session critic retry counter with give-up cap.
//
// Lives in the plugin instance memory (one Map per loaded plugin). On
// process restart, all counters reset. That is intentional — counters are
// in-flight state, not persistent state.
//
// Lifecycle:
//   - on FAIL verdict from critic → bump counter, schedule re-task
//   - on PASS / SKIP verdict     → delete counter (resolved)
//   - on counter >= MAX           → return "give-up"; user sees the
//                                    original reply, no further re-tasks

export const DEFAULT_MAX_REJECTS = 3;

export class RetryState {
  constructor({ maxRejects = DEFAULT_MAX_REJECTS } = {}) {
    this.maxRejects = maxRejects;
    /** @type {Map<string, number>} */
    this.counters = new Map();
  }

  /** Returns the current count BEFORE bumping. */
  get(sessionKey) {
    return this.counters.get(sessionKey) ?? 0;
  }

  /** Bumps the count and returns the new value. */
  bump(sessionKey) {
    const n = (this.counters.get(sessionKey) ?? 0) + 1;
    this.counters.set(sessionKey, n);
    return n;
  }

  clear(sessionKey) {
    this.counters.delete(sessionKey);
  }

  size() {
    return this.counters.size;
  }

  /**
   * Decide what to do based on the count:
   *   "retry"   — under the cap, plugin should re-task
   *   "give-up" — at or above cap, plugin should let the original reply through
   */
  decide(sessionKey) {
    const n = this.counters.get(sessionKey) ?? 0;
    return n >= this.maxRejects ? "give-up" : "retry";
  }
}
