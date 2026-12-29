/** Loaded with `--import` before the real program, which knows nothing about it. */

const shift = Number(process.env["TEST_CLOCK_SHIFT_MS"] ?? 0);
if (shift !== 0) {
  // A clock that shows another moment and goes on: whether it is peak depends on the time.
  const RealDate = Date;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args: unknown[]) =>
      args.length === 0 ? new RealDate(RealDate.now() + shift) : (Reflect.construct(target, args) as Date),
    get: (target, key) => (key === "now" ? () => RealDate.now() + shift : (Reflect.get(target, key) as unknown)),
  });
}

if (process.channel) {
  // Windows cannot send SIGINT to one process: `kill()` ends it at once. So the event itself is raised here, as Node does for Ctrl+C.
  process.on("message", () => process.emit("SIGINT"));
  process.channel.unref();
}
