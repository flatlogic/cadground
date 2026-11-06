# CADground interface styles

## Files

- `_tokens.scss` defines CSS custom properties for colors, typography, spacing,
  radii, control heights, motion, and shadows.
- `_primitives.scss` supplies SCSS mixins for controls, primary actions, fields,
  focus, and panels. Mixins style the existing elements without changing their
  event handlers or semantics.
- `foundation.scss` loads the local Inter variable font and the shared document
  defaults, including reduced motion and the native `hidden` attribute.
- `_documentation.scss` styles contextual help links. Keep the
  icon, accessible label, keyboard focus, and 44 px touch target together.
- `assets/` contains the approved SVG mark, Inter font, and its license.

The editor imports the foundation once. Component styles consume the CSS
properties directly; they must not redefine a local palette on a page wrapper.

```scss
@use '../design-system/primitives' as ui;

.project-action {
  @include ui.control;
  @include ui.primary;
}

.project-description {
  color: var(--cg-muted);
  margin-top: var(--cg-space-3);
}
```

## Visual rules

Use white panels on the neutral canvas. Blue identifies actions, selection, and
focus. Success, warning, and error colors always accompany text. Decorative
dividers use `--cg-line`; editable fields use `--cg-control-line` so their boundary
remains visible. Use the stronger overlay shadow for menus and dialogs, and the
small shadow for controls floating over the viewport.

Page headings use 32px/550, section headings 20px/550, body text 14px, controls
13px, and metadata 12px. Write headings and labels in sentence case. Keep units
beside measurements and use tabular numbers. Geometry, point-cloud colors, and
fit data retain their domain-specific meaning; they are not recolored as UI
decoration.

Editor controls are 32px high. Touch controls grow
to at least 44px where applicable. Editor panels use container queries to adapt
to their actual available width. Narrow viewport toolbars scroll horizontally;
keyboard focus brings their controls into view.

Preserve visible keyboard focus, disabled/loading feedback, readable error text,
and form labels. Keep `hidden` authoritative when composing control styles.
Dialogs, confirmation steps, permissions, and agent requests retain their
existing behavior.

Help links open the relevant documentation page or section in a new tab with
`noopener noreferrer`. Cloud uses `DocumentationLink` with local `/docs/` URLs;
the editor uses `documentationLink` with absolute `https://cadground.ai/docs/`
URLs because editor runtimes do not serve the documentation. Use visible link
labels for capture and file preparation; use icon links beside other controls
and section headings. Check every target and fragment against the static docs.

The main stylesheet is `src/styles.scss`. Component styles live in `src/ui/`. The viewport uses the same color variables as the surrounding interface.
