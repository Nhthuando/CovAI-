const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(`AuditLog assertion failed: ${message}`);
  }
}

export async function assertAuditLogRecorded(
  db,
  {
    actorId,
    action,
    targetModel,
    targetId,
    expectedUserAgent,
    verifyDiffKeys,
    minCreatedAt,
  },
) {
  const where = {
    ...(actorId !== undefined ? { actorId } : {}),
    ...(action !== undefined ? { action } : {}),
    ...(targetId !== undefined ? { targetId } : {}),
    ...(minCreatedAt ? { createdAt: { gte: minCreatedAt } } : {}),
  };

  const rows = await db.adminAuditLog.findMany({
    where,
    orderBy: { createdAt: "desc" },
  });

  assertCondition(
    rows.length >= 1,
    `Expected at least 1 AdminAuditLog row matching ${JSON.stringify(where)}, found 0.`,
  );

  const row = rows[0];
  assertCondition(
    typeof row.id === "string" && UUID_REGEX.test(row.id),
    `Expected UUID id, got ${JSON.stringify(row.id)}.`,
  );

  if (actorId !== undefined) {
    assertCondition(
      row.actorId === actorId,
      `Expected actorId=${actorId}, got ${row.actorId}.`,
    );
  }

  if (action !== undefined) {
    assertCondition(
      row.action === action,
      `Expected action=${action}, got ${row.action}.`,
    );
  }

  assertCondition(
    typeof row.targetModel === "string" && row.targetModel.trim().length > 0,
    `Expected non-empty targetModel, got ${JSON.stringify(row.targetModel)}.`,
  );

  if (targetModel !== undefined) {
    assertCondition(
      row.targetModel === targetModel,
      `Expected targetModel=${targetModel}, got ${row.targetModel}.`,
    );
  }

  if (targetId !== undefined) {
    assertCondition(
      row.targetId === targetId,
      `Expected targetId=${targetId}, got ${row.targetId}.`,
    );
  }

  assertCondition(
    row.beforeSnapshot !== null && typeof row.beforeSnapshot === "object",
    `Expected non-null object beforeSnapshot, got ${JSON.stringify(row.beforeSnapshot)}.`,
  );
  assertCondition(
    row.afterSnapshot !== null && typeof row.afterSnapshot === "object",
    `Expected non-null object afterSnapshot, got ${JSON.stringify(row.afterSnapshot)}.`,
  );
  assertCondition(
    row.diff !== null && typeof row.diff === "object",
    `Expected non-null object diff, got ${JSON.stringify(row.diff)}.`,
  );

  if (Array.isArray(verifyDiffKeys)) {
    for (const key of verifyDiffKeys) {
      assertCondition(
        Object.prototype.hasOwnProperty.call(row.diff, key),
        `Expected diff to contain key "${key}", got keys ${JSON.stringify(Object.keys(row.diff))}.`,
      );
    }
  }

  assertCondition(
    typeof row.ipAddress === "string" && row.ipAddress.trim().length > 0,
    `Expected non-empty ipAddress, got ${JSON.stringify(row.ipAddress)}.`,
  );

  if (expectedUserAgent !== undefined) {
    assertCondition(
      row.userAgent === expectedUserAgent,
      `Expected userAgent="${expectedUserAgent}", got ${JSON.stringify(row.userAgent)}.`,
    );
  }

  return row;
}

export async function countAuditLogsForTarget(db, { actorId, targetId, action }) {
  return db.adminAuditLog.count({
    where: {
      ...(actorId !== undefined ? { actorId } : {}),
      ...(targetId !== undefined ? { targetId } : {}),
      ...(action !== undefined ? { action } : {}),
    },
  });
}
