import type { CubeInfo } from "./cubeInfo";


/** Combine cancellation signals without relying on AbortSignal.any in the DOM typings. */
export function combineAbortSignals(signals: readonly AbortSignal[]): AbortSignal {
  const controller: AbortController = new AbortController();
  const activeSignals: AbortSignal[] = [...new Set(signals)];

  // An already-ended lifetime must abort the combined signal immediately.
  const alreadyAborted: AbortSignal = activeSignals.find(signal => signal.aborted);
  if (alreadyAborted) {
    controller.abort(alreadyAborted.reason);
    return controller.signal;
  }

  // Once any lifetime ends, remove the other listeners so completed work does
  // not keep unrelated owners or request handles reachable.
  const cleanUp = (): void => {
    for (const signal of activeSignals) signal.removeEventListener("abort", abort);
  };
  const abort = (event: Event): void => {
    cleanUp();
    controller.abort((event.target as AbortSignal).reason);
  };
  for (const signal of activeSignals) signal.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

/** An abort signal or promise whose settlement ends a retrieval caller's wait. */
export type RetrievalLifetime = AbortSignal | Promise<unknown>;

/** Attach only one reaction to a long-lived shutdown promise, even after many successes. */
const shutdownSignals: WeakMap<Promise<unknown>, AbortSignal> = new WeakMap();

/** Convert both forms of shutdown to a detachable cancellation listener. */
export function retrySignal(until?: RetrievalLifetime): AbortSignal | undefined {
  if (!until || 'aborted' in until) return until as AbortSignal | undefined;

  // Reuse a single abort signal for each shutdown promise. Modules can pass
  // the same promise to many retrievals without adding duplicate handlers.
  let signal: AbortSignal = shutdownSignals.get(until);
  if (!signal) {
    const controller: AbortController = new AbortController();
    const stop = (): void => controller.abort();
    until.then(stop, stop);
    signal = controller.signal;
    shutdownSignals.set(until, signal);
  }
  return signal;
}

/** One signal per owner. The registry must never hold a strong reference to the owner. */
const ownerSignals: WeakMap<object, AbortSignal> = new WeakMap();
const collected: FinalizationRegistry<AbortController> =
  new FinalizationRegistry((controller: AbortController): void => controller.abort());

/**
 * Best-effort lifetime for callers without a shutdown hook. Keep the owner
 * out of pending callbacks or it cannot be collected. Prefer explicit shutdown.
 */
export function untilCollected(owner: object): AbortSignal {

  // The weak map lets an owner reuse its signal without keeping that owner
  // alive; the finalizer holds only the controller needed to cancel the work.
  let signal: AbortSignal = ownerSignals.get(owner);
  if (!signal) {
    const controller: AbortController = new AbortController();
    collected.register(owner, controller);
    signal = controller.signal;
    ownerSignals.set(owner, signal);
  }
  return signal;
}

/** Independent callers waiting for the same Cube, locally or over the network. */
export class CubeWaiters {
  /** Remove individual listeners on cancellation even if another caller waits forever. */
  private readonly listeners: Set<(info?: CubeInfo) => void> = new Set();

  /** Release the underlying request as soon as the last caller leaves. */
  constructor(private readonly onEmpty: () => void) {}

  /** Wait for delivery until the caller's signal aborts or finite timeout expires. */
  wait(signal?: AbortSignal, timeout?: number): Promise<CubeInfo> {
    return new Promise<CubeInfo>((resolve): void => {
      let timer: ReturnType<typeof setTimeout>;

      // Each caller can leave on its own. When the last caller leaves, release
      // the shared local or network request as well.
      const cancel = (): void => finish();
      const finish = (info?: CubeInfo): void => {
        if (!this.listeners.delete(finish)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (!this.listeners.size) this.onEmpty();
        resolve(info);
      };
      this.listeners.add(finish);

      // A persistent lifetime replaces the ordinary timeout; a pre-aborted
      // lifetime settles immediately without scheduling any work.
      if (signal?.aborted) cancel();
      else if (signal) signal.addEventListener('abort', cancel);
      else if (timeout > 0) timer = setTimeout(cancel, timeout);
    });
  }

  /** Complete every remaining caller on receipt or shutdown. */
  finish(info?: CubeInfo): void {
    for (const listener of this.listeners) listener(info);
  }
}
