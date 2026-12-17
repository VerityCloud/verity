import type { CubeKey } from "../../core/cube/coreCube.definitions";
import { logger } from "../../core/logger";
import type { Identity } from "./identity";

export type PostHandler = (key: CubeKey, generation: number) => Promise<void> | void;

/**
 * Serialize post notifications from any number of Identities. The observer owns
 * only the event handlers. It never closes the Identities or retrieves posts.
 */
export class PostListener {
  private generation: number = 0;
  private readonly detach: Array<() => void> = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly pending: Set<Promise<void>> = new Set();

  constructor(private readonly track?: (operation: Promise<void>) => void) {}

  /** Start a new independent queue and invalidate the preceding observation. */
  begin(): number {
    this.stop();
    return this.generation;
  }

  /** Guard side effects after awaits, including work begun before observe(). */
  isCurrent(generation: number): boolean { return generation === this.generation; }

  /** Add a source to the current queue. Call begin before replacing the sources. */
  observe(identity: Identity, handle: PostHandler): void {
    const generation: number = this.generation;
    const added: (key: CubeKey) => void = (key: CubeKey): void => {
      if (!this.isCurrent(generation)) return;
      const done: Promise<void> = this.queue.then(async (): Promise<void> => {
        if (this.isCurrent(generation)) await handle(key, generation);
      }).catch((error: unknown): void => {
        logger.warn(`PostListener: Could not process post: ${error}`);
      });
      this.queue = done;
      this.pending.add(done);
      void done.then((): void => { this.pending.delete(done); });
      this.track?.(done);
    };
    identity.on("postKeyAdded", added);
    this.detach.push((): void => { identity.removeListener("postKeyAdded", added); });
  }

  /** Queued handlers are skipped. In-flight handlers must check isCurrent after awaits. */
  stop(): void {
    this.generation++;
    for (const remove of this.detach.splice(0)) remove();
    this.queue = Promise.resolve();
  }

  /** Call after stop to wait for outstanding work across all generations. */
  async drain(): Promise<void> { await Promise.all(this.pending); }
}
