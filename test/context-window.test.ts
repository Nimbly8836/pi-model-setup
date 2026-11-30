import assert from "node:assert/strict";
import test from "node:test";
import { contextWindowSteps } from "../src/context-window.ts";

test("manual context arrows choose adjacent sizes without wrapping or rounding custom values", () => {
  assert.deepEqual(contextWindowSteps(), { left: 1_000_000, right: 32_768 });
  assert.deepEqual(contextWindowSteps(32_768), { left: undefined, right: 65_536 });
  assert.deepEqual(contextWindowSteps(150_000), { left: 128_000, right: 200_000 });
  assert.deepEqual(contextWindowSteps(1_000_000), { left: 262_144, right: undefined });
});

test("context shortcuts do not choose a window smaller than the output limit", () => {
  assert.deepEqual(contextWindowSteps(undefined, 100_000), { left: 1_000_000, right: 128_000 });
  assert.deepEqual(contextWindowSteps(128_000, 100_000), { left: undefined, right: 200_000 });
  assert.deepEqual(contextWindowSteps(undefined, 1_000_001), { left: undefined, right: undefined });
});
