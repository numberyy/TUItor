# external-extension

A reference TUItor extension, built outside the package workspace, that registers
a working **Grader** and a working **scene node** through the published API. This
is the v1.0 exit-criterion example (roadmap 06, exit #1): an extension written
outside the repo that contributes both capabilities.

It contributes:

- a **regex cloze Grader** (`graderType: "regex"`, `grader.js`) — grades a cloze
  attempt by matching the response against a pattern;
- a **Venn scene node** (`type: "venn"`, `venn.js`) — draws two overlapping sets
  as deterministic styled text, with a text outline as its degradation floor.

See [`docs/extensions.md`](../../docs/extensions.md) for the authoring guide and
[`SECURITY.md`](../../SECURITY.md) for the trust model. Both contributions are
plain ES modules with no dependency on TUItor's internals — they code only
against the documented input/output shapes.

## Install it

```
tuitor install ./examples/external-extension
tuitor extensions --list
```

`tuitor install` shows you the manifest and an import scan and asks `y/N`. The
`y` is the trust act that places these capabilities at the **installed** rung.
