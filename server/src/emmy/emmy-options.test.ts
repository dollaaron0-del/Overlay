import { test } from "node:test";
import assert from "node:assert/strict";
import { splitOptionMarkers } from "./emmy-options.js";

test("no marker -> text unchanged, no options", () => {
  const result = splitOptionMarkers("Klingt gut, mach ich so.");
  assert.equal(result.text, "Klingt gut, mach ich so.");
  assert.deepEqual(result.options, []);
});

test("splits a single OPTIONS line into trimmed choices and strips the marker", () => {
  const result = splitOptionMarkers("Womit soll ich weitermachen?\n\nOPTIONS: Punkt A | Punkt B | Punkt C");
  assert.equal(result.text, "Womit soll ich weitermachen?");
  assert.deepEqual(result.options, ["Punkt A", "Punkt B", "Punkt C"]);
});

test("either/or is just the two-option case of the same marker", () => {
  const result = splitOptionMarkers("Soll ich A oder B machen?\n\nOPTIONS: A | B");
  assert.deepEqual(result.options, ["A", "B"]);
});

test("drops empty segments from stray pipes", () => {
  const result = splitOptionMarkers("OPTIONS: A || B |  ");
  assert.deepEqual(result.options, ["A", "B"]);
});

test("caps at 6 options rather than rendering a wall of chips", () => {
  const seven = Array.from({ length: 7 }, (_, i) => `Punkt ${i + 1}`).join(" | ");
  const result = splitOptionMarkers(`OPTIONS: ${seven}`);
  assert.equal(result.options.length, 6);
  assert.deepEqual(result.options, ["Punkt 1", "Punkt 2", "Punkt 3", "Punkt 4", "Punkt 5", "Punkt 6"]);
});

test("drops an option that reads more like a paragraph than a tappable choice", () => {
  const tooLong = "x".repeat(81);
  const result = splitOptionMarkers(`OPTIONS: Kurz | ${tooLong}`);
  assert.deepEqual(result.options, ["Kurz"]);
});

test("only the last OPTIONS line counts when more than one appears", () => {
  const result = splitOptionMarkers("OPTIONS: Draft A | Draft B\n\nNochmal überlegt:\n\nOPTIONS: Final A | Final B");
  assert.deepEqual(result.options, ["Final A", "Final B"]);
});

test("collapses the blank lines a stripped marker leaves behind", () => {
  const result = splitOptionMarkers("Erster Absatz.\n\nOPTIONS: A | B\n\nZweiter Absatz.");
  assert.equal(result.text, "Erster Absatz.\n\nZweiter Absatz.");
});
