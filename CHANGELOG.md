# Changelog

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
