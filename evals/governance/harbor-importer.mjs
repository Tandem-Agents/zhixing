/**
 * External Public Benchmark (`Harbor` `BaseInstalledAgent`) Native-Score Importer (`3.2` Row 7 & `§6.1`).
 * Preserves original benchmark scorer semantics, original 4 denominators, and `linux-x64 (oci-container)` tag,
 * strictly refusing to mix cross-OS container product scores into same-host harness comparisons.
 *
 * @param {Record<string, any>} harborRawReport
 */
export function importHarborBenchmarkSummary(harborRawReport) {
  const total = Number(harborRawReport.total_trials ?? 0);
  const pass = Number(harborRawReport.resolved_trials ?? 0);
  const fail = Number(harborRawReport.unresolved_task_trials ?? 0);
  const unresolved = Number(harborRawReport.harness_error_trials ?? 0);
  if (total !== pass + fail + unresolved) {
    throw new Error(`Harbor 4-denominator mismatch: ${total} !== ${pass}+${fail}+${unresolved}`);
  }
  return {
    origin: "public_benchmark",
    framework: "harbor-base-installed-agent",
    benchmarkName: harborRawReport.benchmark_name,
    benchmarkVersion: harborRawReport.benchmark_version,
    officialScorerSha256: harborRawReport.official_scorer_sha256,
    platformTag: harborRawReport.platform_tag ?? "linux-x64 (oci-container)",
    comparisonScopeRestriction: "product_combination_reference_only_do_not_mix_cross_os_harness_diff",
    denominators: { attempted: total, verified_pass: pass, verified_fail: fail, unresolved },
    passRate: total > 0 ? pass / total : 0,
  };
}
