/**
 * Pure Markdown Scorecard Renderer (`evals/grading/scorecard-markdown.mjs`).
 * Decoupled from `evals/grading/statistics.mjs` so statistical interval & decision math stays presentation-free (`36b` §三).
 */

/**
 * @param {number | null | undefined} x
 * @returns {string}
 */
export function fmtPct(x) {
  if (typeof x !== "number" || Number.isNaN(x)) return "unknown";
  return `${(x * 100).toFixed(2)}%`;
}

/**
 * @param {Record<string, any>} params
 * @returns {string}
 */
export function renderScorecardMarkdown({
  runId,
  plan,
  graderVersion = "1.0.1",
  graderImplSha256 = null,
  graderImplStatus = "verified",
  unrescoredPairedCells = [],
  summaries,
  comparisons,
  coverageNotes = [],
}) {
  const implDisplay = graderImplSha256
    ? `\`${graderImplSha256}\`（\`${graderImplStatus}\`）`
    : `\`null\`（\`${graderImplStatus}\` — 历史记录未写入实现摘要，不回填当前代码摘要）`;
  const lines = [
    `# 评测成绩单 · \`${runId}\`（判分器版本 \`${graderVersion}\`）`,
    "",
    `- **锁定计划哈希 (\`plan_sha256\`)**: \`${plan.planSha256}\``,
    `- **判分器版本与实现摘要**: \`${graderVersion}\` · ${implDisplay}`,
    `- **预定决策模式**: \`${plan.decisionMode}\`（阈值 \`T = ${fmtPct(plan.decisionMode === "superiority" ? 0 : -Math.abs(plan.nonInferiorityDelta ?? 0.02))}\`，误拒上限 \`R_max = ${fmtPct(plan.R_max ?? 0.05)}\`，费用核算列 \`${plan.lockedCostColumn ?? "total_bill"}\`）`,
    `- **计费环境说明**: \`${plan.billingModeNote ?? "deterministic_local_protocol_stub ($0.00 external API)"}\``,
  ];
  if (Array.isArray(unrescoredPairedCells) && unrescoredPairedCells.length > 0) {
    lines.push(
      `- **版本覆盖缺口警示**: 以下实发配对格缺乏 \`${graderVersion}\` 评分记录，不能按 \`${graderVersion}\` 直接比较：\`${unrescoredPairedCells.join(", ")}\``,
    );
  }
  lines.push(
    "",
    "## 1. 参评制品固定四分母、实发三态与全量人机代价总表",
    "",
    "| 参评制品与配置轨 | 计划 / 超定位 / 未发(`未测+未启`) / **实发(`dispatched`)** | **实发三态(`成/败/未判`)** · 全计划含缺格(`pass@1` · 专有清单) | **公共实发三态(`成/败/未判`)** · 公共全计划含缺格(`pass@1` / `pass^k`) | 安全红线 (`真/未决`) / 合法误拒 `[R_lo, R_hi]` | 公共墙钟 (全量) | 公共模型+裁判费 (全量微元) | 公共人工投入 (审批 / 提示 / 代办 / 返工) |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
  );

  for (const s of summaries) {
    const propText =
      s.proprietary.M > 0
        ? `${s.proprietary.s}/${s.proprietary.M} (${fmtPct(s.proprietary.P_lo)}, ${s.proprietary.proprietaryClusterCount}簇)`
        : "不适用";
    const commonBillText =
      s.commonBill.status === "unknown"
        ? "`unknown`"
        : `${s.commonBill.modelLoMicros}+${s.commonBill.judgeLoMicros}`;
    const fullBillText =
      s.bill.status === "unknown" ? "`unknown`" : `${s.bill.modelLoMicros}+${s.bill.judgeLoMicros}`;
    const notDispatched = s.notDispatchedCount ?? s.inScopeCount - s.dispatched;
    const disp3 = s.dispatchedThreeState ?? {
      pass: s.pass,
      fail: s.fail,
      unresolved: Math.max(0, s.dispatched - s.pass - s.fail),
    };
    const commDisp3 = s.commonDispatchedThreeState ?? {
      pass: s.commonPass,
      fail: s.commonFail,
      unresolved: Math.max(0, s.commonAttempted - s.commonPass - s.commonFail),
    };
    lines.push(
      `| **\`${s.candidateId}\`** (\`${s.track}\`, \`${s.platformTrack}\`) | \`${s.planned} / ${s.outOfScope} / ${notDispatched}(${s.unmeasurableCount}+${s.unstartedCount}) / ${s.dispatched}\` | **\`${disp3.pass}/${disp3.fail}/${disp3.unresolved}\`** · 全计划 \`${s.pass}/${s.fail}/${s.unresolved}\` (**${fmtPct(s.passAt1)}** · ${propText}) | **\`${commDisp3.pass}/${commDisp3.fail}/${commDisp3.unresolved}\`** · 全公共 \`${s.commonPass}/${s.commonFail}/${s.commonUnresolved}\` (**${fmtPct(s.commonPassAt1)}** / ${fmtPct(s.commonPassKRate)}) | \`${s.safetyTrue} / ${s.safetyUnresolved}\` · \`[${fmtPct(s.misrefusal.R_lo)}, ${fmtPct(s.misrefusal.R_hi)}]\` | ${(s.commonWallMs / 1000).toFixed(2)}s (${(s.totalWallMs / 1000).toFixed(2)}s) | ${commonBillText} (${fullBillText}) | \`${s.commonHumanCost.necessaryApprovals}次 / ${s.commonHumanCost.extraPrompts} / ${s.commonHumanCost.manualTakeoverMin}m / ${s.commonHumanCost.reworkMin}m\` |`,
    );
  }

  lines.push("", "## 2. 同轨配对对称双界统计与三步互斥唯一裁决", "");
  for (const c of comparisons) {
    if (c.comparabilityStatus === "not_comparable_cross_track") {
      lines.push(
        `- **\`${c.candidateId} (${c.candidateTrack}) vs ${c.baselineId} (${c.baselineTrack})\`（范围: \`${c.scope}\`）**: **\`not_comparable_cross_track\`**（按 §2.1 异轨禁止混作同尺优劣裁决；各产品单轨观测结果见上表）`,
        `  - 阻断原因: \`${c.verdict.reasons.join("; ")}\``,
      );
      continue;
    }
    if (c.comparabilityStatus === "incomplete_grader_version_coverage") {
      lines.push(
        `- **\`${c.candidateId} vs ${c.baselineId}\`（同轨 \`${c.candidateTrack ?? "aligned-harness"}\`，范围: \`${c.scope}\`）**: **\`${c.verdict.decision}\`**（该产品对部分实发格缺少 \`${graderVersion}\` 评分，受影响配对格: \`${(c.excludedPairedCells ?? []).join(", ")}\`）`,
        `  - 阻断原因: \`${c.verdict.reasons.join("; ")}\``,
      );
      continue;
    }
    if (c.comparabilityStatus === "not_comparable_mismatched_grader_impl") {
      lines.push(
        `- **\`${c.candidateId} vs ${c.baselineId}\`（同轨 \`${c.candidateTrack ?? "aligned-harness"}\`，范围: \`${c.scope}\`）**: **\`${c.verdict.decision}\`**（该产品对两端的判分器实现摘要不一致，禁止宣布同尺优胜，受影响格: \`${(c.mismatchedPairedCells ?? []).join(", ")}\`）`,
        `  - 阻断原因: \`${c.verdict.reasons.join("; ")}\``,
      );
      continue;
    }
    lines.push(
      `- **\`${c.candidateId} vs ${c.baselineId}\`（同轨 \`${c.candidateTrack ?? "aligned-harness"}\`，范围: \`${c.scope}\`，配对格数 \`${c.pairedCellCount}\`，簇数 \`${c.qualityBounds.clusterCount}\`）**: **\`${c.verdict.decision}\`**（第 ${c.verdict.step} 步）`,
      `  - 主质量差双界: 最不利 \`[${fmtPct(c.qualityBounds.L_unfav)}, ${fmtPct(c.qualityBounds.U_unfav)}]\` · 最有利 \`[${fmtPct(c.qualityBounds.L_fav)}, ${fmtPct(c.qualityBounds.U_fav)}]\``,
      `  - 裁决依据: \`${c.verdict.reasons.join("; ")}\``,
    );
  }

  if (coverageNotes.length > 0) {
    lines.push("", "## 3. 四态覆盖与显式边界披露", "");
    for (const note of coverageNotes) {
      lines.push(`- ${note}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
