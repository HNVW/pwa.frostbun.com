# Project rules

## No native browser dialogs

`alert`, `confirm`, `prompt`, and any other browser-rendered chrome (window popups, `window.open` for messages)
are banned in this app. They are unstyled, ignore the colour scheme, and are never translated.

| Need | Use |
| --- | --- |
| Tell the person something, or report a failure | `toast(text)` from `public/ui.js` |
| Ask before a destructive or irreversible action | `await confirmAction({ message, okLabel, cancelLabel, danger })` from `public/ui.js` |
| Anything richer | a `<dialog>` in `public/index.html`, styled by `public/app.css` |

`public/ui.js` is the one implementation: import it (`import { toast, confirmAction } from "/ui.js";`),
never re-implement it and never call the native dialogs. `test/ui.test.ts` fails the build on a native call.

Notification permission prompts (`Notification.requestPermission`) are the browser's own UI and are the
only popup this app cannot draw itself; everything else goes through `public/ui.js`.
