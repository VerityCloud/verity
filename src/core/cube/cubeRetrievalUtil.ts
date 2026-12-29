import type { CubeRetrievalOptions, CubeRetrievalInterface } from "./cubeRetrieval.definitions";
import type { CubeKey } from "./coreCube.definitions";
import type { CubeInfo } from "./cubeInfo";
import type { RetrievalLifetime } from "./retrievalLifetime";

import { retrySignal } from "./retrievalLifetime";

/** Use the same ordinary request options for the first read and persistent retry. */
export type RetryingCubeInfoRetrievalOptions<OptionsType extends CubeRetrievalOptions> =
  Omit<OptionsType, "retryUntil"> & { retryUntil?: RetrievalLifetime };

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
      ? AbortSignal.any([this.retryController.signal, ownerSignal])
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
