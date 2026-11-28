# Changelog

## 1.2.0

The features of the WebStorm plugin 1.2.0:

- Go to Definition (F12) on a property binding (`.prop`, `attribute`, `?attribute`) opens the property's declaration;
  hover shows its type, attribute, default value and description.
- Find All References and Rename of a reactive property include its bindings in templates.
- Hover on `@my-event` shows the classes firing it, its type, its `detail` type and whether it bubbles; `event.detail.`
  completes the detail keys in event handlers.
- Completion of `slot="…"` and of `::part(…)` names; diagnostic for unknown slot names.
- New diagnostics: bindings that don't set the property, `scopedElements` declarations that have no effect, and events
  listened to where they can't arrive because they don't bubble.
- The *Lit Components* view in the Explorer lists the components, the elements they register and their events.

## 1.1.1

- Rename of a tag used in a template shared by several classes (a base class and subclasses registering the tag again)
  renames the entries of all of them, instead of leaving the template's tags unregistered in some.
- Rename to an invalid name shows why and changes nothing (TypeScript's rename no longer renames the key alone).
- Files created while VS Code is open respect `files.exclude`, as the initial listing does.
- Network paths named by an import, a path alias or a tsconfig `extends` are never read.
- Two reloads close together no longer race: the older listing of the workspace files is dropped.

## 1.1.0

First VS Code version, with the features of the WebStorm plugin 1.1.0:

- Navigation from template tags to the `scopedElements` classes (or global definitions), from `scopedElements` keys to
  the templates using them, and between events, their listeners and dispatches. Code lenses for the same links.
- Find All References and Rename of `scopedElements` keys, updating the tags in templates.
- Completion of scoped tag names, of the events an element fires, and of its reactive properties.
- Hover on a tag: the class it resolves to and where it is registered.
- Diagnostics: elements missing from `scopedElements` (the quick fix adds the entry and the import), unused entries,
  events never fired, and events never listened to.
