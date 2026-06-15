# Writing a TUItor extension

An **extension** is a bundle of capability contributions you ship and a human
deliberately installs. Installing one is a trust act — running `tuitor install
<dir>` is you vouching for that code, exactly like `npm i` (see
[`SECURITY.md`](../SECURITY.md) for the trust model). The loader places an
extension's capabilities at the **installed** rung; nothing on disk is ever
auto-trusted.

This guide covers the two capabilities that are live as of v1.0: a **Grader**
(grade an attempt your own way) and a **scene node** (draw a visual the built-in
catalog doesn't have). The contribution surface is frozen under the
[stability policy](STABILITY.md): new contribution kinds and fields are appended,
never repurposed.

## The shape of an extension

An extension is a directory with a `tuitor.extension.json` manifest and the
modules it points at:

```
my-extension/
  tuitor.extension.json
  grader.js
  venn.js
```

The manifest is plain data — TUItor reads it, scans the modules, and shows you
*before* any code runs. It is validated against
[`ExtensionManifest`](../packages/schemas/src/extension.ts):

```json
{
  "manifestVersion": 1,
  "name": "my-extension",
  "version": "1.0.0",
  "description": "a regex cloze grader and a Venn-diagram scene node",
  "api": { "min": 1, "max": 1 },
  "contributes": {
    "graders": [
      {
        "graderType": "regex",
        "bodyFormats": ["cloze"],
        "module": "grader.js",
        "export": "regexGrader"
      }
    ],
    "sceneNodes": [
      {
        "type": "venn",
        "module": "venn.js",
        "rendererExport": "render",
        "outlineExport": "outline"
      }
    ]
  }
}
```

- `api.{min,max}` is the **API version handshake**. The loader refuses — loudly,
  never silently — an extension whose range does not cover the host's
  `EXTENSION_API_VERSION` (currently `1`). Bump this when you adopt a newer API.
- `contributes` is the capability set. Every field is optional; you contribute
  any subset. The capabilities your extension holds are *derived* from which
  fields are present, so the manifest cannot lie about what it touches.
- Every `module` is a path **relative to the extension dir**. A path that escapes
  the dir (`../`, an absolute path) is refused — an extension may only reference
  modules it ships.

## Contributing a Grader

A Grader turns a learner's answer into a `GradeReport`. Built-in TUItor has three
strategies (deterministic, self-asserted, judged); your extension adds a new
**graderType** the daemon routes to when an attempt names it. Your grader is a
**pure** function — no clock, no I/O, no DB — exactly the contract the built-ins
honour. It is validated at install and called for every matching attempt.

```js
// grader.js — graderType "regex", admits the "cloze" body format.
// Input:  { response: string, body: unknown }   (body is the Item's body)
// Output: a GradeOutcome — { graded: true, report: { fsrsGrade } }
//         fsrsGrade ∈ "again" | "hard" | "good" | "easy"
export const regexGrader = ({ response, body }) => {
  const pattern = body.blanks?.[0] ?? "";
  const ok = new RegExp(`^${pattern}$`).test(response);
  return { graded: true, report: { fsrsGrade: ok ? "good" : "again" } };
};
```

> Note: a `cloze` Item's `blanks` are the literal correct **answers**, not regex
> patterns — this example deliberately *reinterprets* `blanks[0]` as a pattern to
> show a custom grader. If you instead want a plain literal match (the schema's
> meaning), escape the answer before building the `RegExp`. `body` is handed to
> your grader opaquely, so either reading is yours to make — just know which one
> you chose.

Rules:

- **Be pure and deterministic.** The same input must always grade the same way.
  TUItor records the grade against months of spaced-repetition scheduling; a
  flaky grader corrupts it.
- **Never assign `easy` automatically.** `easy` is reserved for the learner's
  explicit "too easy" self-assertion. Grade `good` for a clean pass, `hard` for a
  shaky one, `again` for a miss.
- **`bodyFormats`** declares which Item body formats your grader admits (the
  frozen set is in [`BodyFormat`](../packages/schemas/src/item.ts)). An attempt
  on a format you didn't declare is refused at the seam.
- A `graderType` that collides with a built-in (`deterministic`,
  `self_asserted`, `judged`) is refused. Pick a distinct name.

An attempt graded by your extension rides the exact same path as a built-in
grade — it records and wakes the tutor identically. Downstream, nothing knows or
cares that the grade came from an extension.

## Contributing a scene node

A scene node draws one visual in the lesson canvas. Your node adds a new `type`
the renderer consults when it walks the scene tree. You ship **two** functions:
a `render` (the visual) and an `outline` (the text fallback). Both are required —
TUItor's degradation ladder *always lands somewhere useful*, so a node with no
outline is rejected.

```js
// venn.js — scene node type "venn".
// render(node): an array of styled runs. A run is { text, role? } where `role`
//   names a theme colour (never a raw colour — the host maps it to the active
//   theme). Roles: text | muted | accent | correct | wrong | border | title.
//   Keep it deterministic: no async, no geometry, just text the host lays out.
export const render = (node) => [
  { text: `( ${node.left} `, role: "accent" },
  { text: "∩ ", role: "muted" },
  { text: `${node.right} )`, role: "accent" },
];

// outline(node): the mechanical text fallback. Returned when the visual can't
// render (a degraded session), and when render() yields nothing — so the learner
// never sees a blank.
export const outline = (node) => `venn: ${node.left} ∩ ${node.right}`;
```

Rules:

- **Determinism.** A frame must be a function of the node data alone — no async
  highlight pass, no layout that can flap. (This is why the built-in nodes render
  hand-aligned plain text rather than relying on async syntax highlighting.)
- **Colours are roles, never raw values.** Return a `role`; the host picks the
  colour from the active theme so your node respects light/dark and stays
  legible.
- **The `outline` is load-bearing.** If your render throws or returns nothing,
  TUItor falls back to the outline. If your extension is disabled or missing, an
  unknown node type degrades to the schema's plain-text floor — never a crash.

## Installing and trying it

```
tuitor install ./my-extension     # shows the manifest + an import scan, asks y/N
tuitor extensions --list          # the install ledger (your prior trust acts)
```

The `y` is the trust act. The import scan you're shown is **hygiene, not
security** — it catches the common honest mistake (a contribution reaching for
`node:fs`) but is trivially evaded, so it is never the boundary. The boundary is
your deliberate install. See [`SECURITY.md`](../SECURITY.md).

A reference extension built outside the package workspace, against the published
API — the literal v1.0 exit test — lives in
[`examples/external-extension/`](../examples/external-extension/). It contributes
a regex grader and a Venn scene node against this exact API and installs into a
throwaway data dir, so you can read a complete working example.
