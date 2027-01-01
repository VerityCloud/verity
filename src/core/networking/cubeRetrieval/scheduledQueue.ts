import { IndexedHeap } from './indexedHeap';
import { ScheduledCubeRequest } from './pendingRequest';
import type { NetworkPeerIf } from '../networkPeerIf';

/** A peer's ready requests and its entry in the global ready index. */
class ReadyBucket {
  /** Requests destined for this peer, or for any peer when undefined. */
  readonly requests: IndexedHeap<ScheduledCubeRequest>;
  constructor(readonly peer: NetworkPeerIf | undefined, compare: (a: ScheduledCubeRequest, b: ScheduledCubeRequest) => number) {
    this.requests = new IndexedHeap(compare);
  }
}

/** Indexes waiting requests by deadline and eligible requests by priority. */
export class ScheduledQueue {
  /** Requests awaiting their eligibility deadline. */
  private readonly delayed: IndexedHeap<ScheduledCubeRequest> = new IndexedHeap((a, b) => a.eligibleAt - b.eligibleAt);
  /** Per-peer ready requests, including the general bucket at undefined. */
  private readonly buckets: Map<NetworkPeerIf | undefined, ReadyBucket> = new Map();
  /** Online buckets ordered by their best ready request. */
  private readonly ready: IndexedHeap<ReadyBucket>;
  /** The current state of each queued request supports cancellation. */
  private readonly locations: Map<ScheduledCubeRequest, 'delayed' | ReadyBucket> = new Map();
  /** Compare ready requests using the scheduler's retry penalty. */
  private readonly compare: (a: ScheduledCubeRequest, b: ScheduledCubeRequest) => number;

  /** Last penalty used to order the heaps. */
  private currentPenalty: number;
  constructor(private readonly penalty: () => number) {
    this.currentPenalty = penalty();
    this.compare = (a, b) => (a.lastAttemptAt + a.attempts * penalty()) - (b.lastAttemptAt + b.attempts * penalty());
    this.ready = new IndexedHeap((a, b) => this.compare(a.requests.peek(), b.requests.peek()));
  }

  /** Number of requests waiting for a wire attempt. */
  get size(): number { return this.locations.size; }
  /** Earliest deadline among delayed requests. */
  get nextDeadline(): number { return this.delayed.peek()?.eligibleAt ?? Infinity; }
  /** Whether at least one request can be sent to an online destination. */
  get hasReady(): boolean { return this.ready.size > 0; }

  /** Insert a request after its scheduling fields have been updated. */
  add(req: ScheduledCubeRequest, now: number): void {
    this.refreshPenalty();
    this.delete(req);
    if (req.eligibleAt > now) {
      this.delayed.add(req);
      this.locations.set(req, 'delayed');
    } else this.addReady(req);
  }

  /** Remove a request on cancellation, completion, or sending. */
  delete(req: ScheduledCubeRequest): void {
    this.refreshPenalty();
    const location: 'delayed' | ReadyBucket | undefined = this.locations.get(req);
    if (!location) return;
    this.locations.delete(req);
    if (location === 'delayed') this.delayed.delete(req);
    else {
      this.ready.delete(location);
      location.requests.delete(req);
      this.indexBucket(location);
    }
  }

  /** Move all expired deadlines into the ready index. */
  promote(now: number): void {
    while (this.delayed.peek() && this.delayed.peek().eligibleAt <= now) {
      const req: ScheduledCubeRequest = this.delayed.pop();
      this.addReady(req);
    }
  }

  /** Take the best ready request for an online destination. */
  pop(): ScheduledCubeRequest | undefined {
    this.refreshPenalty();
    const bucket: ReadyBucket | undefined = this.ready.pop();
    if (!bucket) return undefined;
    const req: ScheduledCubeRequest = bucket.requests.pop();
    this.locations.delete(req);
    this.indexBucket(bucket);
    return req;
  }

  /** Update the global index after a peer changes availability. */
  peerChanged(peer: NetworkPeerIf): void {
    this.refreshPenalty();
    const bucket: ReadyBucket | undefined = this.buckets.get(peer);
    if (!bucket) return;
    this.ready.delete(bucket);
    this.indexBucket(bucket);
  }

  /** Reorder all ready entries if the public scheduler option was changed. */
  private refreshPenalty(): void {
    const penalty: number = this.penalty();
    if (penalty === this.currentPenalty) return;
    this.currentPenalty = penalty;
    for (const bucket of this.buckets.values()) bucket.requests.rebuild();
    this.ready.rebuild();
  }

  /** Place an eligible request in its destination bucket. */
  private addReady(req: ScheduledCubeRequest): void {
    let bucket: ReadyBucket | undefined = this.buckets.get(req.requestFrom);
    if (!bucket) {
      bucket = new ReadyBucket(req.requestFrom, this.compare);
      this.buckets.set(req.requestFrom, bucket);
    }
    this.ready.delete(bucket);
    bucket.requests.add(req);
    this.locations.set(req, bucket);
    this.indexBucket(bucket);
  }

  /** Keep only nonempty online buckets in the global priority heap. */
  private indexBucket(bucket: ReadyBucket): void {
    if (!bucket.requests.size) {
      this.buckets.delete(bucket.peer);
    } else if (!bucket.peer || bucket.peer.online) {
      this.ready.add(bucket);
    }
  }
}
