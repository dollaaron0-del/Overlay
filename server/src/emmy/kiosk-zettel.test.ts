import { test } from "node:test";
import assert from "node:assert/strict";
import {
  publishKioskZettelSplit,
  getCurrentKioskZettelSplit,
  subscribeToKioskZettelSplit,
} from "./kiosk-zettel.js";

test("getCurrentKioskZettelSplit starts null", () => {
  // Other tests in this file publish state — reset first so test order
  // doesn't leak between them.
  publishKioskZettelSplit(null);
  assert.equal(getCurrentKioskZettelSplit(), null);
});

test("publishKioskZettelSplit updates the current path and notifies subscribers", () => {
  const seen: (string | null)[] = [];
  const unsub = subscribeToKioskZettelSplit((path) => seen.push(path));
  try {
    publishKioskZettelSplit("/x/ki-nachhilfe/spickzettel-anzeige.html");
    assert.equal(getCurrentKioskZettelSplit(), "/x/ki-nachhilfe/spickzettel-anzeige.html");
    assert.deepEqual(seen, ["/x/ki-nachhilfe/spickzettel-anzeige.html"]);

    publishKioskZettelSplit(null);
    assert.equal(getCurrentKioskZettelSplit(), null);
    assert.deepEqual(seen, ["/x/ki-nachhilfe/spickzettel-anzeige.html", null]);
  } finally {
    unsub();
  }
});

test("an unsubscribed listener stops receiving updates", () => {
  const seen: (string | null)[] = [];
  const unsub = subscribeToKioskZettelSplit((path) => seen.push(path));
  unsub();
  publishKioskZettelSplit("/x/ki-nachhilfe/spickzettel-anzeige.html");
  publishKioskZettelSplit(null);
  assert.deepEqual(seen, []);
});
