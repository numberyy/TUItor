// A supervised-child fixture that TRAPS SIGTERM and refuses to die, so the supervisor's stop()
// must escalate to SIGKILL. It installs a no-op SIGTERM handler (the trap), then parks on an
// interval that never resolves. SIGKILL is uncatchable, so the escalation always wins — that is
// exactly what the SIGKILL-escalation test asserts. It prints a ready marker to stderr (inherited
// by the parent) only as a human breadcrumb; the test gates on proc.exited, not on the marker.
process.on("SIGTERM", () => {
  // Swallow SIGTERM: this is the wedged-child the supervisor must SIGKILL.
});
process.stderr.write("trap-sigterm: ignoring SIGTERM\n");
setInterval(() => {}, 1_000_000);
