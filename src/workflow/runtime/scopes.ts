import { AsyncLocalStorage } from 'node:async_hooks';

/** Ownership of effects launched by a mapper, including its nested scopes. @internal */
export interface MapperScope {
  readonly settled: boolean;
  /** The ID prefix of the map item that this scope runs, such as `review/a/`; null for any other. */
  readonly item: string | null;
  readonly signal: AbortSignal;
  readonly parents: readonly MapperScope[];
  readonly steps: Set<string>;
  readonly maps: Set<string>;
  readonly children: Set<string>;
}

/** Capture cancellation and mapper ownership at operation launch. @internal */
export class ExecutionScopes {
  private readonly storage = new AsyncLocalStorage<MapperScope>();
  public constructor(private readonly rootSignal: AbortSignal) {}
  public get signal(): AbortSignal {
    return this.storage.getStore()?.signal ?? this.rootSignal;
  }
  public get owners(): readonly MapperScope[] {
    const current = this.storage.getStore();
    return current === undefined ? [] : [...current.parents, current];
  }
  /**
   * The ID prefixes of the map items that the current call runs in, outermost first. The names of a
   * bound view come from where it was made; this comes from where it is called.
   */
  public get items(): string[] {
    return this.owners.flatMap(({ item }) => (item === null ? [] : [item]));
  }
  public create(
    signal: AbortSignal,
    {
      settled = false,
      item = null,
    }: { readonly settled?: boolean; readonly item?: string | null } = {},
  ): MapperScope {
    return {
      signal,
      settled,
      item,
      parents: this.owners,
      steps: new Set(),
      maps: new Set(),
      children: new Set(),
    };
  }
  public get requiresDeclaredChildren(): boolean {
    return this.owners.some((owner) => owner.settled);
  }
  public run<T>(scope: MapperScope, action: () => T): T {
    return this.storage.run(scope, action);
  }
  public step(id: string): void {
    for (const owner of this.owners) owner.steps.add(id);
  }
  public map(id: string): void {
    for (const owner of this.owners) owner.maps.add(id);
  }
  public child(id: string): void {
    for (const owner of this.owners) owner.children.add(id);
  }
}
