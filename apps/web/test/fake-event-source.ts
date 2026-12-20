import type { EventSourceLike } from '@cloudforge/api-client';

/** A stand-in for the browser's EventSource: tests open, fail and feed it by hand. */
export class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  static get open() {
    return FakeEventSource.instances.filter((i) => !i.closed).length;
  }
  static reset() {
    FakeEventSource.instances = [];
  }
  static get last(): FakeEventSource {
    const found = FakeEventSource.instances[FakeEventSource.instances.length - 1];
    if (!found) throw new Error('no EventSource was created');
    return found;
  }
  readyState = 0;
  closed = false;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, ((event: MessageEvent<string>) => void)[]>();
  constructor(
    readonly url: string,
    readonly init?: { withCredentials?: boolean },
  ) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  error(closedForGood = false) {
    this.readyState = closedForGood ? 2 : 0;
    this.onerror?.(new Event('error'));
  }
  emit(type: string, data: unknown) {
    for (const l of this.listeners.get(type) ?? []) l({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
}
