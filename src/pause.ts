/** What a resumed run picks up: the variables as they are now, since they may have been edited while it was paused. */
export interface ResumeOptions {
  vars?: Record<string, string>;
}

/**
 * Lets a caller (the web UI) pause a run and resume it later. The run only pauses between model turns,
 * so an action is never cut off halfway, and the browser stays open while it is paused.
 */
export class PauseControl {
  private wanted = false;
  private release?: (options: ResumeOptions) => void;

  /** A pause was asked for and the run has not reached it yet. */
  get requested(): boolean {
    return this.wanted;
  }

  get paused(): boolean {
    return this.release !== undefined;
  }

  request(): void {
    this.wanted = true;
  }

  /** Resumes a paused run, or cancels a pause it has not reached yet. */
  resume(options: ResumeOptions = {}): void {
    this.wanted = false;
    this.release?.(options);
  }

  /** Called by the run when it reaches the pause. Waits until resumed; rejects when the run is stopped or stays paused too long. */
  wait(signal: AbortSignal, limitMs: number): Promise<ResumeOptions> {
    this.wanted = false;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.release = undefined;
      };
      const onAbort = () => {
        done();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`The run stayed paused for ${Math.round(limitMs / 60_000)} minutes without being resumed, so it was stopped`));
      }, limitMs);
      this.release = (options) => {
        done();
        resolve(options);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

/** The run's time limit, which does not count time spent paused. Aborts its signal with a TimeoutError. */
export class RunTimeout {
  private readonly controller = new AbortController();
  private remaining: number;
  private deadline = 0;
  private timer?: NodeJS.Timeout;

  constructor(ms: number) {
    this.remaining = ms;
    this.start();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  start(): void {
    clearTimeout(this.timer);
    this.deadline = Date.now() + this.remaining;
    this.timer = setTimeout(() => this.controller.abort(new DOMException('The run timed out', 'TimeoutError')), this.remaining);
    this.timer.unref(); // a finished CLI run must not wait for it
  }

  hold(): void {
    clearTimeout(this.timer);
    this.remaining = Math.max(0, this.deadline - Date.now());
  }

  clear(): void {
    clearTimeout(this.timer);
  }
}
