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

/** A shutdown signal, promise, or owner whose collection ends retrieval. */
export type RetrievalLifetime = AbortSignal | Promise<unknown> | object;

/** Owns cached signals shared by the retrieval services using a CubeStore. */
export class RetrievalLifetimeRegistry {
  /** Reuse one cancellation signal for each long-lived shutdown promise. */
  private readonly shutdownSignals: WeakMap<Promise<unknown>, AbortSignal> = new WeakMap();

  /** Reuse one best-effort signal per owner without retaining the owner. */
  private readonly ownerSignals: WeakMap<object, AbortSignal> = new WeakMap();

  /** Keep finalization callbacks alive for as long as this registry is used. */
  private readonly collected: FinalizationRegistry<AbortController> =
    new FinalizationRegistry((controller: AbortController): void => controller.abort());

  /** Convert the supplied lifetime into a reusable cancellation signal. */
  signalFor(until?: RetrievalLifetime): AbortSignal | undefined {
    // Signals and thenable shutdown hooks take precedence over ordinary owners.
    if (!until) return undefined;
    if ('aborted' in until && 'addEventListener' in until && typeof until.addEventListener === 'function') return until as AbortSignal;
    if (!('then' in until) || typeof until.then !== 'function') return this.untilCollected(until);
    const promise: Promise<unknown> = until as Promise<unknown>;

    // Modules can pass one shutdown promise to many retrievals without adding
    // another permanent reaction for every completed request.
    let signal: AbortSignal = this.shutdownSignals.get(promise);
    if (!signal) {
      const controller: AbortController = new AbortController();
      const stop = (): void => controller.abort();
      promise.then(stop, stop);
      signal = controller.signal;
      this.shutdownSignals.set(promise, signal);
    }
    return signal;
  }

  /**
   * Best-effort lifetime for a caller without an explicit shutdown hook.
   * The registry must outlive the owner so its finalization callback remains active.
   */
  untilCollected(owner: object): AbortSignal {
    let signal: AbortSignal = this.ownerSignals.get(owner);
    if (!signal) {
      const controller: AbortController = new AbortController();
      this.collected.register(owner, controller);
      signal = controller.signal;
      this.ownerSignals.set(owner, signal);
    }
    return signal;
  }
}

/** Independent callers waiting for the same Cube, locally or over the network. */
export class CubeWaiters {
  /** Remove individual listeners on cancellation even if another caller waits forever. */
  private readonly listeners: Set<(info?: CubeInfo) => void> = new Set();

  /** Release the underlying request as soon as the last caller leaves. */
  constructor(private readonly onEmpty: () => void) {}

  /** An explicit lifetime replaces the caller's ordinary overall deadline. */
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
