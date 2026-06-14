## What & why

What this changes, and the problem it solves. Link any issue.

## Checklist

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the why behind each.

- [ ] Schemas changed? Versioned, additive, with a changelog line.
- [ ] New behavior is covered by a test (property / golden-frame / replay fixture).
- [ ] If it touches the agent's context assembly, the frozen prefix stays byte-identical.
- [ ] If it touches trust/taint, an honesty note is present and the provenance test passes.
- [ ] Any clock/randomness reads go through dispatch context, not ambient.
- [ ] For anything user-facing: ran a real `tuitor` session and it works.
- [ ] `bun test`, `bun run typecheck`, and `bun run lint` are green.

## Notes

Anything a reviewer should know — invariants bent (and why), follow-ups deferred,
screenshots of a changed screen.
