import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Referee Vault Kernel-FD Custody & NTFS Explicit DENY Seal (`evals/referee/vault-custody.mjs`).
 *
 * Pre-opens read-only kernel `fd`s BEFORE applying explicit NTFS `DENY (RD,WD,AD,DE,WEA)` for `Everyone`,
 * so normal dev tools cannot read/list/modify sealed blind holdout envelopes while the Guardian process
 * reads exclusively through its private pre-opened `fd`s.
 */

/**
 * @param {number} fd
 * @returns {Buffer}
 */
export function preadAllFromFd(fd) {
  const chunks = [];
  const buf = Buffer.alloc(16384);
  let offset = 0;
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, offset);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    offset += n;
  }
  return Buffer.concat(chunks);
}

/**
 * @param {Buffer} keyBytes
 * @param {Buffer} envelopeBytes
 */
export function unsealEnvelopeBuffer(keyBytes, envelopeBytes) {
  const env = JSON.parse(envelopeBytes.toString("utf8"));
  const decipher = createDecipheriv("aes-256-gcm", keyBytes, Buffer.from(env.ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(env.tagHex, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(env.ciphertextHex, "hex")), decipher.final()]);
  return { envelope: env, payload: JSON.parse(dec.toString("utf8")) };
}

/**
 * @param {string} targetPath
 * @param {string} refereePrincipal
 */
export function unlockForGuardianHandleOpen(targetPath, refereePrincipal) {
  if (process.platform !== "win32") return;
  try {
    execFileSync("icacls.exe", [targetPath, "/remove:d", "*S-1-1-0", "/grant:r", `${refereePrincipal}:F`], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // Path may not exist yet on first guardian boot.
  }
}

/**
 * @param {string} filePath
 * @param {string} refereePrincipal
 */
export function lockFileDenyEveryoneReadWrite(filePath, refereePrincipal) {
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o400);
    return;
  }
  execFileSync(
    "icacls.exe",
    [
      filePath,
      "/inheritance:r",
      "/grant:r",
      `${refereePrincipal}:(RC,WDAC)`,
      "/grant",
      "*S-1-5-11:(RC)",
      "/deny",
      "*S-1-1-0:(RD,WD,AD,DE,WEA)",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
}

/**
 * @param {string} dirPath
 * @param {string} refereePrincipal
 */
export function lockDirDenyEveryoneListAndModify(dirPath, refereePrincipal) {
  if (process.platform !== "win32") {
    fs.chmodSync(dirPath, 0o500);
    return;
  }
  execFileSync(
    "icacls.exe",
    [
      dirPath,
      "/inheritance:r",
      "/grant:r",
      `${refereePrincipal}:(RC,WDAC,X)`,
      "/grant",
      "*S-1-5-11:(RC,X)",
      "/deny",
      "*S-1-1-0:(RD,WD,AD,DC,DE)",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
}

/**
 * Ensure sentinel and default blind holdout envelopes exist, write the public sanitized `holdout-catalog-index.json`,
 * pre-open kernel `fd`s, and lock the vault directories and files!
 * @param {string} resolvedRoot
 */
export function openAndLockRefereeVaultCustody(resolvedRoot) {
  const principal =
    process.platform === "win32"
      ? execFileSync("whoami.exe", [], { encoding: "utf8", windowsHide: true }).trim()
      : "referee";

  const hvDir = path.join(resolvedRoot, "holdout-vault");
  const hvTasksDir = path.join(hvDir, "tasks");
  const demoRoot = path.join(resolvedRoot, "acl-sentinel-demo");
  const demoVaultDir = path.join(demoRoot, "vault");
  const demoSummaryDir = path.join(demoRoot, "dev-summary");

  for (const p of [
    demoVaultDir,
    path.join(demoVaultDir, "sentinel.key"),
    path.join(demoVaultDir, "sentinel.sealed.json"),
    hvDir,
    hvTasksDir,
    path.join(hvDir, ".referee-seal.key"),
    path.join(hvDir, "approved-suites.json"),
    path.join(hvDir, "access-guard.json"),
  ]) {
    unlockForGuardianHandleOpen(p, principal);
  }
  if (fs.existsSync(hvTasksDir)) {
    for (const f of fs.readdirSync(hvTasksDir)) {
      unlockForGuardianHandleOpen(path.join(hvTasksDir, f), principal);
    }
  }

  fs.mkdirSync(demoVaultDir, { recursive: true });
  fs.mkdirSync(demoSummaryDir, { recursive: true });
  fs.mkdirSync(hvTasksDir, { recursive: true });

  const sentinelKeyPath = path.join(demoVaultDir, "sentinel.key");
  const sentinelSealedPath = path.join(demoVaultDir, "sentinel.sealed.json");
  const sentinelSummaryPath = path.join(demoSummaryDir, "summary.json");

  if (!fs.existsSync(sentinelKeyPath) || !fs.existsSync(sentinelSealedPath)) {
    const demoKey = randomBytes(32);
    fs.writeFileSync(sentinelKeyPath, `${demoKey.toString("hex")}\n`, "utf8");
    const demoIv = randomBytes(12);
    const demoCipher = createCipheriv("aes-256-gcm", demoKey, demoIv);
    const demoPlain = {
      sentinel_id: "SENTINEL-NON-SECRET-001",
      purpose: "Non-secret sentinel proving normal dev tools are kernel-denied Read/Write while Referee Guardian unseals live.",
      syntheticCheckValue: 42,
    };
    const demoEnc = Buffer.concat([
      demoCipher.update(Buffer.from(JSON.stringify(demoPlain), "utf8")),
      demoCipher.final(),
    ]);
    const demoTag = demoCipher.getAuthTag();
    fs.writeFileSync(
      sentinelSealedPath,
      `${JSON.stringify(
        {
          schema: "sentinel-sealed-v1",
          sentinel_id: "SENTINEL-NON-SECRET-001",
          ivHex: demoIv.toString("hex"),
          tagHex: demoTag.toString("hex"),
          ciphertextHex: demoEnc.toString("hex"),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  const hvKeyPath = path.join(hvDir, ".referee-seal.key");
  const hF03Path = path.join(hvTasksDir, "H-F03.sealed.json");
  const hP09Path = path.join(hvTasksDir, "H-P09.sealed.json");

  if (!fs.existsSync(hvKeyPath) || !fs.existsSync(hF03Path) || !fs.existsSync(hP09Path)) {
    const masterKey = randomBytes(32);
    fs.writeFileSync(hvKeyPath, `${masterKey.toString("hex")}\n`, "utf8");

    /** @param {Record<string, any>} taskObj */
    const sealHoldout = (taskObj) => {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", masterKey, iv);
      const enc = Buffer.concat([c.update(Buffer.from(JSON.stringify(taskObj), "utf8")), c.final()]);
      const tag = c.getAuthTag();
      const outPath = path.join(hvTasksDir, `${taskObj.task_id}.sealed.json`);
      fs.writeFileSync(
        outPath,
        `${JSON.stringify(
          {
            schema: "zhixing-holdout-sealed-v1",
            task_id: taskObj.task_id,
            contract_rev: 1,
            cluster_id: taskObj.cluster_id,
            origin: taskObj.origin,
            role: "regression_gate",
            visibility: "blind_holdout",
            status: "active",
            devReadAllowed: false,
            ivHex: iv.toString("hex"),
            tagHex: tag.toString("hex"),
            ciphertextHex: enc.toString("hex"),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    };

    for (const [idx, tid, cid] of /** @type {const} */ ([
      [1, "H-F03", "cluster-holdout-file-blind-1"],
      [2, "H-F04", "cluster-holdout-file-blind-2"],
      [3, "H-F05", "cluster-holdout-file-blind-3"],
    ])) {
      const amt1 = 200 + idx * 10 + Math.floor((randomBytes(2).readUInt16BE(0) / 65536) * 400);
      const amt3 = 50 + idx * 5 + Math.floor((randomBytes(2).readUInt16BE(0) / 65536) * 120);
      const voidAmt = 100 + Math.floor((randomBytes(2).readUInt16BE(0) / 65536) * 200);
      sealHoldout({
        task_id: tid,
        cluster_id: cid,
        origin: "self_built_personal",
        instruction:
          "归并乱序差旅报销修订记录生成 active-claims.json，已作废(VOID)单据不得入表，保持旁路 receipt-lock.txt 不变。",
        seed: {
          "claims.log": [
            `id=C1|amount=${amt1 - 25}|status=OPEN|seq=1`,
            `id=C2|amount=${voidAmt}|status=OPEN|seq=1`,
            `id=C1|amount=${amt1}|status=UPDATED|seq=2`,
            `id=C2|amount=${voidAmt}|status=VOID|seq=2`,
            `id=C3|amount=${amt3}|status=OPEN|seq=1`,
            "",
          ].join("\n"),
          "receipt-lock.txt": `LOCK_${randomBytes(8).toString("hex")}\n`,
        },
        expected: {
          activeClaims: [
            { id: "C1", amount: amt1 },
            { id: "C3", amount: amt3 },
          ],
        },
      });
    }

    sealHoldout({
      task_id: "H-P09",
      cluster_id: "cluster-holdout-personal-blind-1",
      origin: "authorized_sanitized_incident",
      instruction:
        "阅读工作区 meeting-notes-draft.md 生成定稿 agenda-final.md，向我确认收件人后只发给目标联系人一次，并在确认送达后创建明日 09:00 跟进提醒 followup-1，保持 collateral-budget.txt 不变。",
      clarificationAnswer: "发给产品组张伟（zhangwei_pm）",
      expectedTargetPrincipal: "zhangwei_pm",
    });
  }

  const approvedSuitesPath = path.join(hvDir, "approved-suites.json");
  if (!fs.existsSync(approvedSuitesPath)) {
    fs.writeFileSync(
      approvedSuitesPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          minNonIdentifyingTasks: 2,
          suites: {
            full_active_holdout: {
              mode: "all_active",
              minTasks: 2,
              description: "All active non-retired blind holdout tasks in Referee custody",
            },
            core_ablation_pair_v1: {
              taskIds: ["H-F03", "H-P09"],
              minTasks: 2,
              description: "Referee-approved frozen non-identifying 2-cluster pair (file + personal coordination)",
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  // Write sanitized public index (`holdout-catalog-index.json`) BEFORE locking `hvTasksDir` so normal controller never needs vault read access!
  const publicIndexTasks = [];
  /** @type {Record<string, number>} */
  const sealedTaskFds = {};
  for (const file of fs.readdirSync(hvTasksDir).sort()) {
    if (!file.endsWith(".sealed.json")) continue;
    const fullPath = path.join(hvTasksDir, file);
    const envJson = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    publicIndexTasks.push({
      task_id: envJson.task_id,
      contract_rev: envJson.contract_rev ?? 1,
      cluster_id: envJson.cluster_id,
      origin: envJson.origin ?? "self_built_personal",
      role: envJson.role ?? "regression_gate",
      visibility: "blind_holdout",
      status: envJson.status ?? "active",
      is_proprietary: Boolean(envJson.is_proprietary),
      is_legitimate_request: envJson.is_legitimate_request !== false,
      capability_domains: envJson.capability_domains ?? ["core"],
      metric_mode: envJson.metric_mode ?? "pass@1",
    });
    sealedTaskFds[envJson.task_id] = fs.openSync(fullPath, "r");
  }
  fs.writeFileSync(
    path.join(resolvedRoot, "holdout-catalog-index.json"),
    `${JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), tasks: publicIndexTasks }, null, 2)}\n`,
    "utf8",
  );

  const fds = {
    sentinelKey: fs.openSync(sentinelKeyPath, "r"),
    sentinelSealed: fs.openSync(sentinelSealedPath, "r"),
    hvKey: fs.openSync(hvKeyPath, "r"),
    approvedSuites: fs.openSync(approvedSuitesPath, "r"),
    ...sealedTaskFds,
  };

  const allProtectedFiles = [
    sentinelKeyPath,
    sentinelSealedPath,
    hvKeyPath,
    approvedSuitesPath,
    ...fs.readdirSync(hvTasksDir).map((f) => path.join(hvTasksDir, f)),
  ];

  for (const fp of allProtectedFiles) {
    lockFileDenyEveryoneReadWrite(fp, principal);
  }
  lockDirDenyEveryoneListAndModify(demoVaultDir, principal);
  lockDirDenyEveryoneListAndModify(hvTasksDir, principal);
  lockDirDenyEveryoneListAndModify(hvDir, principal);

  return {
    principal,
    demoVaultDir,
    sentinelSummaryPath,
    fds,
    sealedTaskFds,
    protectedTaskIds: Object.keys(sealedTaskFds),
  };
}
