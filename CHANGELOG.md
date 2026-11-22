# Changelog

## 1.1.0

First VS Code version, with the features of the WebStorm plugin 1.1.0:

- Navigation from template tags to the `scopedElements` classes (or global definitions), from `scopedElements` keys to
  the templates using them, and between events, their listeners and dispatches. Code lenses for the same links.
- Find All References and Rename of `scopedElements` keys, updating the tags in templates.
- Completion of scoped tag names, of the events an element fires, and of its reactive properties.
- Hover on a tag: the class it resolves to and where it is registered.
- Diagnostics: elements missing from `scopedElements` (the quick fix adds the entry and the import), unused entries,
  events never fired, and events never listened to.
