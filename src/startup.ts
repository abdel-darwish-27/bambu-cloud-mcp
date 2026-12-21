/** A wait that only applies while startup connections are pending and no printer is connected yet. */
export function awaitStartup(fleetSize: () => number, pending: () => Promise<void> | null, ms = 60000) {
  return async () => {
    const p = pending();
    if (!p || fleetSize() > 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  };
}

/** Make every tool registered on `server` from now on run `ready()` before its handler. */
export function waitForStartupBeforeTools(server: object, ready: () => Promise<void>): void {
  for (const method of ["tool", "registerTool"]) {
    const s = server as Record<string, any>;
    const original = s[method].bind(server);
    s[method] = (...args: any[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === "function") args[args.length - 1] = async (...a: any[]) => { await ready(); return cb(...a); };
      return original(...args);
    };
  }
}
