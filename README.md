# Lit Scoped Elements – VS Code extension

VS Code support for [Open WC scoped elements](https://open-wc.org/docs/development/scoped-elements/) in Lit
components. The VS Code version of the WebStorm plugin in `../jetbrains-lit-scoped-elements`, with the same analysis.

```js
class MyCard extends ScopedElementsMixin(LitElement) {
  static scopedElements = { 'my-button': MyButton };   // F12 / Shift+F12 / F2 on the key

  render() {
    return html`
      <my-button @pressed=${this.onPress}>OK</my-button>   <!-- F12: tag -> MyButton, @pressed -> dispatch -->
      <my-icon></my-icon>                                  <!-- warning: not declared in MyCard.scopedElements -->
    `;
  }
}
```

## Features

### Navigation (Go to Definition: F12 / Cmd+Click)
- **Tag → class**: on `<my-button>` or `</my-button>` in an `` html`...` `` template, opens the class registered in
  `scopedElements`. When no scoped registry has the tag, the class registered globally with
  `customElements.define('my-button', …)` or `@customElement('my-button')`.
- **Key → templates**: on a `scopedElements` key (`'my-button'`), lists the tags using it in the templates that entry
  applies to.
- **Events**:
  - `@my-event` in a template → where it is fired. When the tag's class is known, its own dispatches (and its super
    classes') come first; otherwise every dispatch is listed, since events bubble.
  - the name in a dispatch → who listens (`@my-event` bindings and `addEventListener('my-event')`).
  - the name in `addEventListener('my-event')` → where it is fired.
- **Code lenses** for the same links (the gutter icons of the WebStorm plugin): *Used in 3 templates* on
  `scopedElements` keys, *Listened to in 2 places* on dispatches, *Fired in 1 place* on `addEventListener` names and
  `@event` bindings. Turn them off with `litScopedElements.codeLens.enabled`.
- **Properties**: F12 on `.prop`, `attribute` or `?attribute` of an element opens the property's declaration in
  the element's class (or the super class declaring it).
- **Hover** on a tag shows the class it resolves to, its file, and where it is registered. On a property binding: its
  type, attribute, default value, JSDoc description and class. On `@my-event`: the classes firing it, the event type
  (`CustomEvent<{ id: number }>` or an `Event` subclass), the type of its `detail`, and whether it bubbles.
- **Lit Components view** (Explorer): every class with `scopedElements`, the elements it registers (a registered
  component shows its own elements in turn), the events it fires and those it listens to. Click to open.

### Refactoring
- **Find All References** (Shift+F12) on a `scopedElements` key lists the tags using it; on a tag, the keys registering
  it and all their tags; on an event name, its dispatches and listeners.
- **Rename** (F2) a key, or a tag registered by one, renames the key and the matching opening and closing tags in every
  template it applies to. A template rendered by several classes, such as a base class whose subclasses register the
  tag again, keeps working: the entries of all those classes are renamed together.
- **Find All References** on a reactive property (its `static properties` entry, its `@property()` field, a field of the
  same name, or a binding) also lists its bindings in templates; **Rename** (F2) updates them along with TypeScript's
  rename of the declaration: `.userName` becomes `.fullName`, and the default attribute `username` becomes `fullname`.
  An attribute set with `attribute: '…'` keeps its name.

### Completion
- `<` in a template suggests the tags available in `scopedElements` (inherited and spread entries included).
- `@` on an element suggests the events its class fires.
- Attribute names on an element suggest its class's reactive properties (`static properties`, the
  `static get properties()` getter, or `@property()`, inherited ones included; `state` properties are left out):
  `.prop=${…}` bindings, `attribute=""` (the lowercased name or the `attribute` option), and `?attribute=${…}` for
  `Boolean` properties. Properties already bound on the element are not suggested again.
- `slot="…"` on a child of a custom element suggests the slots of its class: `<slot name="…">` in its templates (and
  its super classes') and JSDoc `@slot` tags.
- `::part(…)` in a `` css`...` `` template, after a tag (`ui-button::part(…)`), suggests the parts of the class
  registered for that tag: `part="…"` and `exportparts="…"` in its templates, and JSDoc `@csspart` tags.
- `event.detail.` in an event handler suggests the keys of the detail objects the event is fired with: in
  `@my-event=${(e) => e.detail.…}` and in a method bound as `@my-event=${this.onSelect}`.

### Diagnostics and quick fixes
| Diagnostic | Default | Setting |
|---|---|---|
| **Custom element is not declared in scopedElements**. The quick fix adds the entry with the real class (one registered elsewhere for that tag, a global definition, or a class named after the tag) and imports it. Globally defined elements are skipped unless you turn that option off; tag names can be ignored by regex. | warning | `litScopedElements.diagnostics.missingScopedElement.*` |
| **Unused scopedElements entry**: faded out, with a quick fix to remove it. | hint | `…unusedScopedElement.severity` |
| **Event listened to but never fired**: an `@my-event` binding that nothing in the project fires, often a typo. DOM events (`click`, `input`, …) are never reported. | information | `…unknownEvent.*` |
| **Event fired but never listened to** | off | `…unheardEvent.severity` |
| **Binding that doesn't set the Lit property**: `?size=${…}` on a property whose type isn't boolean, an attribute for a property declared with `attribute: false`, or an attribute named after a property whose attribute has another name (`maxcount` for `attribute: 'max-count'`). Quick fixes switch to the binding that works. | warning | `…propertyBinding.severity` |
| **scopedElements declaration that has no effect**: not `static`, on a class without `ScopedElementsMixin` (when its whole hierarchy is known), a tag registered twice in the same object (quick fix: remove it), or a value that isn't a custom element class. | warning | `…scopedElementsDeclaration.severity` |
| **Event listened to where it can't arrive**: `@my-event` on an element that doesn't fire it, when every visible dispatch is created without `bubbles: true`. The quick fix adds `bubbles: true` when the event is fired in one place. | information | `…nonBubblingEvent.severity` |
| **Unknown slot name**: `slot="…"` naming no slot of the parent element's class. | information | `…unknownSlot.severity` |

Each severity can be `off`, `hint`, `information`, `warning` or `error`.

### What the extension understands
- `static scopedElements = {...}` and `static get scopedElements() { return {...}; }`, including getters with
  several `return` branches (each branch is a possible registry).
- Spreads: `...super.scopedElements`, `...OtherElement.scopedElements`, `...sharedConstObject`.
- Inheritance, including through mixins (`class A extends SomeMixin(Base)`), also when the mixin is applied in a
  variable (`const Mixed = SomeMixin(Base); class A extends Mixed {}`, imported or chained). A template in
  `Base.render()` also belongs to subclasses that don't redefine `render()` or call `super.render()`, with *their*
  `scopedElements`.
- **Sub render functions**: a template in a function or variable outside the class
  (`function renderRow() { return html`...` }`) belongs to every class calling it, directly or through other
  functions, in any file. A function no class calls is not checked.
- Ways to fire an event: `new CustomEvent('x')` / `new Event('x')`, helper calls such as `this.fire('x')`, and
  `Event` subclasses passing the name to `super('x')` (fired where they are instantiated).
- Event names: strings, `` `template` `` literals, and constants: variables, static fields, object properties
  (`Events.CHANGE`, also nested and `as const`), and enum members.
- Declared events, used when no dispatch is visible (for example in a library): JSDoc `@fires my-event` or
  `@event my-event` on the element class (the custom elements manifest convention), and entries of a TypeScript
  event map (`interface HTMLElementEventMap { 'my-event': CustomEvent }`).
- JavaScript and TypeScript. Interpolations (`${...}`) and HTML comments in templates are ignored.

### Settings
- `litScopedElements.eventHelpers`: functions whose first argument is a fired event's name (default `fire`, `emit`).
- `litScopedElements.eventSources`: files and folders also searched for the code firing events, for example one
  package of `node_modules`, or a folder outside the workspace such as a sibling package of a monorepo. Relative to the
  first workspace folder, or absolute. Network paths are never read; in an untrusted workspace (Restricted Mode), only
  paths inside the workspace folder are.
- `litScopedElements.searchLibraries`: also search the `node_modules` files the project imports for dispatches and
  global element definitions.

Command: **Lit Scoped Elements: Reload Project** re-reads the settings and the workspace files.

### How it works
The extension analyzes the workspace with its own copy of the TypeScript 6 compiler API (the last JavaScript version
of TypeScript; TypeScript 7 drops the plugin API), independently of VS Code's TypeScript service: every JS/TS file of
the workspace folders outside `node_modules` and `files.exclude`, the files they import, and the event sources. Module
resolution and path aliases come from the `tsconfig.json` or `jsconfig.json` of the first workspace folder. Network paths
(`\\server\share`, `//server/share`) named by an import, a path alias or a tsconfig `extends` are never read.

### Limits
- Tags built at runtime (`unsafeStatic`) aren't seen.
- Diagnostics are computed for open files.
- Slots and parts are read from the templates written in the element class and its super classes: those rendered by
  functions outside the class aren't seen (and *Unknown slot name* then stays silent).
- `detail` keys come from object literals passed as `detail`; a type written as a TypeScript type argument is shown on
  hover but its keys aren't completed.

## Build

```bash
npm install
npm test             # type-checks, then runs the analysis tests (node:test) on in-memory projects and ../sample-project
npm run build        # bundles the extension into dist/extension.js
npm run package      # typecheck + tests + production bundle + lit-scoped-elements-<version>.vsix
npm run test:vscode  # API smoke tests inside a real VS Code
npm run test:ui      # UI tests (vscode-extension-tester): keyboard and mouse in a real VS Code window
```

`npm run test:ui` (`test-ui/`) opens a temporary copy of `../sample-project` and checks navigation, hovers, completion,
quick fix, rename, the Problems view and the *Lit Components* view. VS Code and ChromeDriver are downloaded on the first
run into `<system temp dir>/lit-extest` (or `$TEST_RESOURCES`). The window is hidden; `LIT_UI_VISIBLE=1` shows it.
Screenshots of failures are saved under `lit-extest/screenshots`.

To try it: open this folder in VS Code and press F5 (*Run Extension*): a new window opens on `../sample-project`, the sample
project shared with the JetBrains plugin, whose README lists what to look for. The tests on it are skipped when
the folder is missing.

## Install

*Extensions view → ⋯ → Install from VSIX…* and select the `.vsix`, or `code --install-extension lit-scoped-elements-1.2.0.vsix`.

## License and privacy

[MIT](LICENSE). The extension collects no data and makes no network requests: see the [privacy policy](PRIVACY.md).
