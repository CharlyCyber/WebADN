import { computeExtractionCompletenessScore } from "../src/modules/extractionCompletenessScore.js";
import assert from "node:assert/strict";
import { test } from "node:test";

test("extraction completeness is a coverage estimate, not a reference/build comparison", () => {
  const score = computeExtractionCompletenessScore({ inspection: null });
  assert.equal(score.overall, 0);
  assert.equal(score.label, "No data");
  assert.deepEqual(score.missingEvidence, ["all modules"]);
  assert.equal("dimensions" in score, false);
});
