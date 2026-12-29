import type { CubeRetrievalOptions, CubeRetrievalInterface } from "./cubeRetrieval.definitions";
import type { CubeKey } from "./coreCube.definitions";
import type { CubeInfo } from "./cubeInfo";


/** Use the same ordinary request options for the first read and persistent retry. */
export type RetryingCubeInfoRetrievalOptions<OptionsType extends CubeRetrievalOptions> =
  Omit<OptionsType, "retryUntil"> & { retryUntil?: RetrievalLifetime };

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

/**
 * One finite CubeInfo read with an optional persistent follow-up.
 *
 * The first attempt always uses the retriever's ordinary timeout. If it misses,
 * call untilAvailable() to wait across future request timeouts. cancel() ends
 * only the persistent follow-up; it does not interrupt the finite first read.
 */
export class RetryingCubeInfoRetrieval<OptionsType extends CubeRetrievalOptions = CubeRetrievalOptions> {
  /** The result of the ordinary, finite first read. */
  readonly initial: Promise<CubeInfo>;

  /** A shared cancellation signal for this read's persistent follow-up. */
  private readonly retryController: AbortController = new AbortController();
  private readonly retrySignal: AbortSignal;
  private readonly requestOptions: Omit<OptionsType, "retryUntil">;
  private untilAvailablePromise?: Promise<CubeInfo>;

  constructor(
      private readonly retriever: Pick<CubeRetrievalInterface<OptionsType>, "getCubeInfo">,
      private readonly keyInput: CubeKey | string,
      options: RetryingCubeInfoRetrievalOptions<OptionsType> = {} as RetryingCubeInfoRetrievalOptions<OptionsType>,
  ) {
    // Let either the owner lifetime or this handle's cancel() stop the retry.
    const ownerSignal: AbortSignal = retrySignal(options.retryUntil);
    this.retrySignal = ownerSignal
      ? combineAbortSignals([this.retryController.signal, ownerSignal])
      : this.retryController.signal;

    // Start one normal lookup immediately; this keeps the initial phase bounded.
    const { retryUntil: _retryUntil, ...requestOptions } = options;
    this.requestOptions = requestOptions as Omit<OptionsType, "retryUntil">;
    this.initial = retriever.getCubeInfo(keyInput, requestOptions as OptionsType);
  }

  /**
   * Return the initial Cube if it arrived; otherwise start one persistent retry.
   * Repeated calls share the same promise and never create duplicate waiters.
   */
  untilAvailable(): Promise<CubeInfo> {
    if (!this.untilAvailablePromise) {
      this.untilAvailablePromise = this.initial.then((info: CubeInfo) => {
        if (info) return info;
        return this.retriever.getCubeInfo(this.keyInput, {
          ...this.requestOptions,
          retryUntil: this.retrySignal,
        } as OptionsType);
      });
    }
    return this.untilAvailablePromise;
  }

  /** Stop the persistent follow-up without affecting other callers for this key. */
  cancel(): void {
    this.retryController.abort();
  }
}


/** A single shutdown hook can govern many independent retrievals. */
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
