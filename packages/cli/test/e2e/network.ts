// Loaded first into every process of the program under test (BUN_OPTIONS --preload): the CLI, tuitord
// and tuitor-agent. Every request goes to the test's own server, with the real host as the first part
// of the path, so no test can reach the internet.
const server = process.env.TUITOR_E2E_NETWORK;
const realFetch = globalThis.fetch;

globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const { host, pathname, search } = new URL(input instanceof Request ? input.url : input);
  if (!server) throw new Error(`a test process asked for ${host}`);
  return realFetch(`${server}/${host}${pathname}${search}`, init);
}) as typeof fetch;

globalThis.WebSocket = class {
  constructor() {
    throw new Error("no WebSocket in a test");
  }
} as unknown as typeof WebSocket;

// A command that the learner runs some days later. The CLI sends its time with each call, so only its
// own clock moves.
const daysLater = Number(process.env.TUITOR_E2E_DAYS_LATER ?? 0);
if (daysLater > 0 && process.argv[1]?.endsWith("cli/src/index.ts")) {
  const now = Date.now;
  Date.now = () => now() + daysLater * 24 * 3600_000;
}
