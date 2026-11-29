// A fenced view of a context object (review of 0.51.0, issue #12). The watchdog moves the serial queue on, and the
// observer starts a new tick, without cancelling the abandoned run: its pending await may still resolve later. Every
// call it makes through the fenced view checks `stale()` before the call and again when an async call settles, so a
// late continuation throws instead of acting on facts (or another operation's state) that are no longer its own.
// `stale` reads the caller's async scope (AsyncLocalStorage); outside a run it is false and nothing changes.
//
// One level deep: each property of `target` that is an object has its methods fenced (ctx.docker.ping,
// ctx.repo.updateInstance, service.recordDockerObservation). Properties read live, so fields set after construction
// (daemon.ts wires ctx.service, ctx.devices later) are seen. Names in `skip` pass through untouched.
export function fenced<T extends object>(target: T, stale: () => boolean, onStale: () => Error, skip: ReadonlySet<string> = new Set()): T {
  const check = (): void => {
    if (stale()) throw onStale();
  };
  const wrapFn = (fn: (...a: unknown[]) => unknown, self: object) =>
    function (this: unknown, ...args: unknown[]): unknown {
      check();
      const r = Reflect.apply(fn, self, args);
      if (r instanceof Promise) {
        return r.then((v: unknown) => {
          check();
          return v;
        });
      }
      return r;
    };
  const memberCache = new WeakMap<object, object>();
  const fenceMembers = (obj: object): object => {
    const hit = memberCache.get(obj);
    if (hit) return hit;
    const fns = new Map<PropertyKey, unknown>();
    const proxy = new Proxy(obj, {
      get(t, prop, receiver) {
        const v: unknown = Reflect.get(t, prop, receiver);
        if (typeof v !== 'function') return v;
        const cached = fns.get(prop);
        if (cached && (cached as { __fn?: unknown }).__fn === v) return cached;
        const w = Object.assign(wrapFn(v as (...a: unknown[]) => unknown, t), { __fn: v });
        fns.set(prop, w);
        return w;
      },
    });
    memberCache.set(obj, proxy);
    return proxy;
  };
  return new Proxy(target, {
    get(t, prop, receiver) {
      const v: unknown = Reflect.get(t, prop, receiver);
      if (typeof prop !== 'string' || skip.has(prop)) return v;
      if (typeof v === 'function') return wrapFn(v as (...a: unknown[]) => unknown, t);
      return v !== null && typeof v === 'object' ? fenceMembers(v) : v;
    },
  });
}
