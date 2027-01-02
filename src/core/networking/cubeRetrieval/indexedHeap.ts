/** A min-heap with logarithmic removal by object identity. */
export class IndexedHeap<T> {
  /** Heap-ordered entries. */
  private readonly items: T[] = [];
  /** Current array position of each entry. */
  private readonly positions: Map<T, number> = new Map();

  /** Compare entries by ascending priority. */
  constructor(private readonly compare: (a: T, b: T) => number) {}

  /** Number of entries in the heap. */
  get size(): number { return this.items.length; }

  /** Return the smallest entry, if present. */
  peek(): T | undefined { return this.items[0]; }

  /** Restore heap order after an external comparison setting changes. */
  rebuild(): void {
    for (let index: number = Math.floor(this.items.length / 2) - 1; index >= 0; index--) this.down(index);
  }

  /** Insert a new entry. */
  add(item: T): void {
    if (this.positions.has(item)) return;
    const index: number = this.items.length;
    this.items.push(item);
    this.positions.set(item, index);
    this.up(index);
  }

  /** Remove and return the smallest entry. */
  pop(): T | undefined {
    const item: T | undefined = this.peek();
    if (item !== undefined) this.delete(item);
    return item;
  }

  /** Remove an entry without scanning the heap. */
  delete(item: T): void {
    const index: number | undefined = this.positions.get(item);
    if (index === undefined) return;
    const last: T = this.items.pop();
    this.positions.delete(item);
    if (index === this.items.length) return;
    this.items[index] = last;
    this.positions.set(last, index);
    const parent: number = Math.floor((index - 1) / 2);
    if (index > 0 && this.compare(last, this.items[parent]) < 0) this.up(index);
    else this.down(index);
  }

  /** Exchange entries while keeping the position index current. */
  private swap(a: number, b: number): void {
    const tmp: T = this.items[a];
    this.items[a] = this.items[b];
    this.items[b] = tmp;
    this.positions.set(this.items[a], a);
    this.positions.set(this.items[b], b);
  }

  /** Restore order towards the root. */
  private up(index: number): void {
    while (index > 0) {
      const parent: number = Math.floor((index - 1) / 2);
      if (this.compare(this.items[index], this.items[parent]) >= 0) break;
      this.swap(index, parent);
      index = parent;
    }
  }

  /** Restore order towards the leaves. */
  private down(index: number): void {
    while (true) {
      const left: number = index * 2 + 1;
      const right: number = left + 1;
      let smallest: number = index;
      if (left < this.size && this.compare(this.items[left], this.items[smallest]) < 0) smallest = left;
      if (right < this.size && this.compare(this.items[right], this.items[smallest]) < 0) smallest = right;
      if (smallest === index) break;
      this.swap(index, smallest);
      index = smallest;
    }
  }
}
