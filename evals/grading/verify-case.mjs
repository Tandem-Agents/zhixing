import { CALIBRATION_CASES } from "./calibration-cases.mjs";
import { GRADER_VERSION } from "./grader.mjs";

/**
 * Mandatory `$0` prior calibration suite runner (`verify-case`, `3.2 §1.1, §3.2 & §7 Scenarios 2 & 7`).
 */
export async function runVerifyCaseSuite() {
  const results = [];
  for (const item of CALIBRATION_CASES) {
    const actual = await item.evaluate();
    const ok = Boolean(item.verify(actual));
    results.push({
      caseId: item.caseId,
      ok,
      summary: item.summary,
      actual,
    });
  }
  const failed = results.filter((r) => !r.ok);
  return {
    graderVersion: GRADER_VERSION,
    totalCases: results.length,
    passedCases: results.length - failed.length,
    failedCases: failed.length,
    ok: failed.length === 0,
    results,
  };
}
