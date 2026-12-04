// Guard: the app never opens a native browser dialog (README, "In-app feedback").
// A plain file scan, not a render test: any `alert(`/`confirm(`/`prompt(` in shipped client code fails.
import { test, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "public");
// A native call: bare, or qualified as `window.confirm(`. `confirmAction(` and prose in comments pass.
const BANNED = /(?<![\w$])(?:window\s*\.\s*)?(?:alert|confirm|prompt)\s*\(/;

// A comment naming a call is not a call. Two regexes, joined: a line comment runs to the end.
const CODE_STRIP = /\/\*.*?\*\/|<!--.*?-->|\/\/.*$/g;

function clientFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "fonts" || e.name === "icons" ? [] : clientFiles(path);
    return /\.(?:js|html|css)$/.test(e.name) ? [path] : [];
  });
}

test("the detector names native calls and nothing else", () => {
  for (const code of ['alert("x")', 'if (!confirm(m)) return;', 'prompt("q")', "window.confirm(x)", "window . alert(y)"]) {
    expect(BANNED.test(code)).toBe(true);
  }
  for (const code of ["confirmAction({})", "const x = 1", "window.alert", "notify("]) {
    expect(BANNED.test(code)).toBe(false);
  }
  // A comment naming a call is not a call: the scan strips comments first.
  for (const line of ['// alert(x)', '/* confirm(y) */ return toast(z);', '<!-- prompt(q) -->']) {
    expect(BANNED.test(line.replace(CODE_STRIP, ""))).toBe(false);
  }
});

test("no native browser dialogs in public/", () => {
  const hits: string[] = [];
  for (const file of clientFiles(ROOT)) {
    const rel = file.slice(ROOT.length + 1);
    // ui.js names the banned calls in its comments; it implements the replacements.
    if (rel === "ui.js") continue;
    for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
      if (BANNED.test(line.replace(CODE_STRIP, ""))) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
    }
  }
  expect(hits).toEqual([]);
});

test("ui.js exports the one toast and one confirm", () => {
  const src = readFileSync(join(ROOT, "ui.js"), "utf8");
  expect(src).toMatch(/export function toast\(/);
  expect(src).toMatch(/export function confirmAction\(/);
});
