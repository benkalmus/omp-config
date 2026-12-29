/** Test-side fixture: skipped test for skip detection. */
import { test } from "node:test";

test.skip("skipped case for the conformance corpus", () => {
  throw new Error("must not run");
});

test.only("only case for the conformance corpus", () => {
  expect(1).toBe(1);
});

test.todo("todo case for the conformance corpus", () => {
  // Intentional analyzer fixture.
});
