// A Venn-diagram scene node (type "venn"), contributed by an extension built outside the TUItor repo.
// It draws two overlapping sets as plain styled text — deterministic (no async, no geometry), so the
// frame is a function of the node data alone, exactly the discipline the built-in scene nodes follow.
//
// render(node): an array of styled runs { text, role? }. `role` names a THEME colour (never a raw
// colour — the host maps it to the active theme): text | muted | accent | correct | wrong | border |
// title. The host lays the runs out into the canvas.
export const render = (node) => [
  { text: `( ${node.left} `, role: "accent" },
  { text: "∩ ", role: "muted" },
  { text: `${node.right} )`, role: "accent" },
];

// outline(node): the mechanical text fallback. Returned when the visual cannot render (a degraded
// session) and when render() yields nothing — so the learner never sees a blank. This is the
// degradation floor for this node type; it is required (a node with no outline is rejected at install).
export const outline = (node) => `venn: ${node.left} ∩ ${node.right}`;
