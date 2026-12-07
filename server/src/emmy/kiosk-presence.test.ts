import { test } from "node:test";
import assert from "node:assert/strict";
import { registerKioskConnection, unregisterKioskConnection, isKioskConnected } from "./kiosk-presence.js";

test("no kiosk connected by default", () => {
  assert.equal(isKioskConnected(), false);
});

test("connected while at least one kiosk connection is registered", () => {
  registerKioskConnection();
  assert.equal(isKioskConnected(), true);
  registerKioskConnection();
  assert.equal(isKioskConnected(), true);
  unregisterKioskConnection();
  assert.equal(isKioskConnected(), true);
  unregisterKioskConnection();
  assert.equal(isKioskConnected(), false);
});

test("unregistering past zero does not go negative (stays disconnected)", () => {
  unregisterKioskConnection();
  unregisterKioskConnection();
  assert.equal(isKioskConnected(), false);
  registerKioskConnection();
  assert.equal(isKioskConnected(), true);
  unregisterKioskConnection();
  assert.equal(isKioskConnected(), false);
});
