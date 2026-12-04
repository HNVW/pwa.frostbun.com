// The test push is the only message the Worker composes itself, so its copy is what the app's language
// setting must reach. A regression here is exactly the bug this file pins.
import { test, expect } from "bun:test";
import { testPushCopy } from "../src/index.ts";

test("test push copy follows the app language", () => {
  expect(testPushCopy("vi-vn")).toEqual({ title: "Mẫu PWA", body: "Thông báo đang hoạt động." });
  expect(testPushCopy("en-us")).toEqual({ title: "PWA template", body: "Notifications are working." });
});

test("an unknown or missing language falls back to English", () => {
  for (const lang of [undefined, null, "", "fr-fr", 42]) expect(testPushCopy(lang)).toEqual(testPushCopy("en-us"));
});
