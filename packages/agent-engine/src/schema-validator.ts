import {
  UnsupportedSchemaKeywordError,
  type JsonSchemaObject,
  type JsonSchemaProperty,
} from "./contracts.js";

const ANNOTATION_KEYWORDS = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "default",
  "examples",
  "$defs",
  "definitions",
]);

const SUPPORTED_CONSTRAINT_KEYWORDS = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "items",
  "prefixItems",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);

const ALLOWED_KEYWORDS = new Set([...ANNOTATION_KEYWORDS, ...SUPPORTED_CONSTRAINT_KEYWORDS]);

const VALID_JSON_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "null",
  "array",
  "object",
]);

export interface ParsedToolArgsResult {
  readonly ok: boolean;
  readonly value?: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

/**
 * Validates that a JSON Schema uses ONLY supported constraints,
 * rejecting unknown/unimplemented keywords, broken local `$ref`, invalid `pattern`,
 * or non-positive `multipleOf` at registration/normalization time so model-facing
 * declarations and runtime validation are strictly equivalent.
 */
export function assertSupportedToolSchema(schema: JsonSchemaProperty): void {
  if (!isPlainObject(schema)) {
    throw new UnsupportedSchemaKeywordError("<root>", "$", "Tool schema must be a JSON object.");
  }
  const defs = collectLocalDefs(schema);
  for (const [refKey, defSchema] of defs) {
    validateSchemaStructure(defSchema, refKey, schema, new Set([refKey]), 0);
  }
  validateSchemaStructure(schema, "$", schema, new Set(), 0);
}

function validateSchemaStructure(
  node: JsonSchemaProperty,
  schemaPath: string,
  root: JsonSchemaProperty,
  visitingRefs: Set<string>,
  depth: number,
): void {
  if (depth > 32) {
    throw new UnsupportedSchemaKeywordError("depth", schemaPath, `Schema nesting exceeds limit at ${schemaPath}.`);
  }
  if (!isPlainObject(node)) {
    throw new UnsupportedSchemaKeywordError("<node>", schemaPath, `Expected schema object at ${schemaPath}.`);
  }

  for (const key of Object.keys(node)) {
    if (!ALLOWED_KEYWORDS.has(key)) {
      throw new UnsupportedSchemaKeywordError(key, `${schemaPath}.${key}`);
    }
  }

  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string" || !node.$ref.startsWith("#/")) {
      throw new UnsupportedSchemaKeywordError(
        "$ref",
        `${schemaPath}.$ref`,
        `Only local JSON Pointer "#/" $ref is supported at ${schemaPath}.$ref.`,
      );
    }
    const target = resolveLocalRef(node.$ref, root);
    if (!target) {
      throw new UnsupportedSchemaKeywordError(
        "$ref",
        `${schemaPath}.$ref`,
        `Unresolvable local $ref "${node.$ref}" at ${schemaPath}.$ref.`,
      );
    }
    if (!visitingRefs.has(node.$ref)) {
      const nextVisiting = new Set(visitingRefs);
      nextVisiting.add(node.$ref);
      validateSchemaStructure(target, node.$ref, root, nextVisiting, depth + 1);
    }
  }

  if (node.type !== undefined) {
    const list = Array.isArray(node.type) ? node.type : [node.type];
    if (list.length === 0 || list.some((t) => typeof t !== "string" || !VALID_JSON_TYPES.has(t))) {
      throw new UnsupportedSchemaKeywordError("type", `${schemaPath}.type`, `Invalid JSON Schema type at ${schemaPath}.type.`);
    }
  }

  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string") {
      throw new UnsupportedSchemaKeywordError("pattern", `${schemaPath}.pattern`, `pattern must be a string at ${schemaPath}.pattern.`);
    }
    try {
      // Validate ECMA-262 regular expression syntax eagerly at registration time.
      new RegExp(node.pattern, "u");
    } catch {
      try {
        new RegExp(node.pattern);
      } catch (err) {
        throw new UnsupportedSchemaKeywordError(
          "pattern",
          `${schemaPath}.pattern`,
          `Invalid regex pattern "${node.pattern}" at ${schemaPath}.pattern: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  if (node.multipleOf !== undefined) {
    if (typeof node.multipleOf !== "number" || !Number.isFinite(node.multipleOf) || node.multipleOf <= 0) {
      throw new UnsupportedSchemaKeywordError(
        "multipleOf",
        `${schemaPath}.multipleOf`,
        `multipleOf must be a finite positive number at ${schemaPath}.multipleOf.`,
      );
    }
  }

  if (node.items !== undefined) {
    if (!isPlainObject(node.items)) {
      throw new UnsupportedSchemaKeywordError(
        "items",
        `${schemaPath}.items`,
        `items must be a schema object at ${schemaPath}.items (use prefixItems for tuple schemas).`,
      );
    }
    validateSchemaStructure(node.items, `${schemaPath}.items`, root, visitingRefs, depth + 1);
  }

  if (node.prefixItems !== undefined) {
    if (!Array.isArray(node.prefixItems)) {
      throw new UnsupportedSchemaKeywordError("prefixItems", `${schemaPath}.prefixItems`);
    }
    for (let i = 0; i < node.prefixItems.length; i++) {
      validateSchemaStructure(
        node.prefixItems[i]!,
        `${schemaPath}.prefixItems[${i}]`,
        root,
        visitingRefs,
        depth + 1,
      );
    }
  }

  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) {
      throw new UnsupportedSchemaKeywordError("properties", `${schemaPath}.properties`);
    }
    for (const [k, v] of Object.entries(node.properties)) {
      validateSchemaStructure(v, `${schemaPath}.properties.${k}`, root, visitingRefs, depth + 1);
    }
  }

  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
    validateSchemaStructure(
      node.additionalProperties,
      `${schemaPath}.additionalProperties`,
      root,
      visitingRefs,
      depth + 1,
    );
  }

  if (node.propertyNames !== undefined) {
    validateSchemaStructure(
      node.propertyNames,
      `${schemaPath}.propertyNames`,
      root,
      visitingRefs,
      depth + 1,
    );
  }

  if (node.not !== undefined) {
    validateSchemaStructure(node.not, `${schemaPath}.not`, root, visitingRefs, depth + 1);
  }

  for (const comb of ["allOf", "anyOf", "oneOf"] as const) {
    if (node[comb] !== undefined) {
      const branches = node[comb];
      if (!Array.isArray(branches) || branches.length === 0) {
        throw new UnsupportedSchemaKeywordError(comb, `${schemaPath}.${comb}`);
      }
      for (let i = 0; i < branches.length; i++) {
        validateSchemaStructure(branches[i]!, `${schemaPath}.${comb}[${i}]`, root, visitingRefs, depth + 1);
      }
    }
  }
}

/**
 * Strict pre-dispatch JSON parse + JSON Schema validation (§4.2 3.1).
 * Never falls back to `{}` on empty, truncated, or malformed JSON.
 */
export function parseAndValidateToolArgs(
  rawJson: string,
  schema: JsonSchemaObject,
): ParsedToolArgsResult {
  const parsed = decodeToolArgs(rawJson);
  return parsed.ok ? validateToolArgsObject(parsed.value, schema) : parsed;
}

export function decodeToolArgs(rawJson: string): ParsedToolArgsResult {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    return {
      ok: false,
      error: "Tool arguments JSON is empty or truncated; refusing default {} fallback.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Malformed tool arguments JSON: ${detail}` };
  }
  return isPlainObject(parsed)
    ? { ok: true, value: parsed }
    : { ok: false, error: "Tool arguments must be a JSON object." };
}

export function validateToolArgsObject(
  value: unknown,
  schema: JsonSchemaObject,
): ParsedToolArgsResult {
  assertSupportedToolSchema(schema);
  if (!isPlainObject(value)) {
    return { ok: false, error: "Tool arguments must be a JSON object." };
  }
  const issues: string[] = [];
  validateAgainstSchema(value, schema, "$", schema, issues, 0);
  if (issues.length > 0) {
    return { ok: false, error: `Schema validation failed: ${issues.join("; ")}` };
  }
  return { ok: true, value };
}

/**
 * Deterministic semantics-preserving JSON Schema normalizer (§4.2 2.3):
 * - Rejects unsupported keywords eagerly via `assertSupportedToolSchema`;
 * - Recursively canonicalizes key order so serialized tool schemas are byte-identical across steps;
 * - Inlines acyclic local `#/$defs/...` / `#/definitions/...` with strict intersection semantics
 *   (NEVER overwrites stricter referenced bounds with looser sibling bounds!);
 * - Preserves all explicit numeric bounds (including safe-integer boundaries) verbatim;
 * - Strictly preserves equivalence between pre-normalized and post-normalized schemas.
 */
export function normalizeJsonSchemaDeterministically<T extends JsonSchemaProperty>(
  schema: T,
): T {
  assertSupportedToolSchema(schema);
  const definitionsByRef = collectLocalDefs(schema);
  // Inlining may move constraints into allOf. Keep the document's
  // original structure whenever a pointer depends on a nested location.
  const defs = containsRef(schema, ref => !definitionsByRef.has(ref))
    ? new Map<string, JsonSchemaProperty>() : definitionsByRef;
  const { $defs, definitions, ...constraints } = schema;
  const normalized = normalizeNode(constraints as JsonSchemaProperty, defs, new Set<string>());
  if (containsRef(normalized)) {
    for (const [key, table] of Object.entries({ $defs, definitions })) {
      if (!isPlainObject(table)) continue;
      const retained: Record<string, JsonSchemaProperty> = {};
      for (const [name, entry] of Object.entries(table)) {
        if (!isPlainObject(entry)) continue;
        const ref = `#/${key}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`;
        defineOwnDataProperty(retained, name, normalizeNode(entry, defs, new Set([ref])));
      }
      defineOwnDataProperty(normalized, key, retained);
    }
  }
  return canonicalizeKeys(normalized) as T;
}

/** Deterministic canonical JSON stringification for digests and prefix comparison. */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeKeys(value, true));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveLocalRef(
  ref: string,
  root: JsonSchemaProperty,
): JsonSchemaProperty | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
  let cursor: unknown = root;
  for (const seg of segments) {
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(seg) || !Object.hasOwn(cursor, seg)) return undefined;
      cursor = cursor[Number(seg)];
    } else {
      if (!isPlainObject(cursor) || !Object.hasOwn(cursor, seg)) return undefined;
      cursor = cursor[seg];
    }
  }
  return isPlainObject(cursor) ? (cursor as JsonSchemaProperty) : undefined;
}

function compileSchemaPattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "u");
  } catch {
    return new RegExp(pattern);
  }
}

function validateAgainstSchema(
  value: unknown,
  rawSchema: JsonSchemaProperty,
  path: string,
  root: JsonSchemaProperty,
  issues: string[],
  depth: number,
): void {
  if (depth > 32) {
    issues.push(`${path}: max schema nesting depth exceeded`);
    return;
  }

  // Draft 2020-12: `$ref` and sibling keywords BOTH apply (strict intersection).
  if (typeof rawSchema.$ref === "string") {
    const resolved = resolveLocalRef(rawSchema.$ref, root);
    if (!resolved) {
      issues.push(`${path}: unresolvable $ref "${rawSchema.$ref}"`);
      return;
    }
    validateAgainstSchema(value, resolved, path, root, issues, depth + 1);
  }

  const schema = rawSchema;

  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    issues.push(`${path}: expected constant value ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => deepEqual(value, item))) {
    issues.push(`${path}: value not in allowed enum`);
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateAgainstSchema(value, sub, path, root, issues, depth + 1);
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((sub) => {
      const subIssues: string[] = [];
      validateAgainstSchema(value, sub, path, root, subIssues, depth + 1);
      return subIssues.length === 0;
    });
    if (!matched) {
      issues.push(`${path}: did not match anyOf branch`);
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      const subIssues: string[] = [];
      validateAgainstSchema(value, sub, path, root, subIssues, depth + 1);
      if (subIssues.length === 0) matches += 1;
    }
    if (matches !== 1) {
      issues.push(`${path}: expected exactly one oneOf match, got ${matches}`);
    }
  }
  if (schema.not !== undefined) {
    const notIssues: string[] = [];
    validateAgainstSchema(value, schema.not, path, root, notIssues, depth + 1);
    if (notIssues.length === 0) {
      issues.push(`${path}: matched forbidden "not" schema`);
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = allowedTypes.some((t) => matchesJsonType(value, t));
    if (!typeOk) {
      issues.push(`${path}: expected type ${allowedTypes.join("|")}`);
      return;
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      issues.push(`${path}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) {
      issues.push(`${path}: ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
    if (schema.multipleOf !== undefined) {
      if (!isExactDecimalMultiple(value, schema.multipleOf)) {
        issues.push(`${path}: ${value} is not a multiple of ${schema.multipleOf}`);
      }
    }
  } else if (typeof value === "string") {
    const cpLen = [...value].length;
    if (schema.minLength !== undefined && cpLen < schema.minLength) {
      issues.push(`${path}: length ${cpLen} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && cpLen > schema.maxLength) {
      issues.push(`${path}: length ${cpLen} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined) {
      const re = compileSchemaPattern(schema.pattern);
      if (!re.test(value)) {
        issues.push(`${path}: string does not match pattern /${schema.pattern}/`);
      }
    }
  } else if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push(`${path}: items ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push(`${path}: items ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            issues.push(`${path}: duplicate items at indices ${i} and ${j}`);
            break;
          }
        }
      }
    }
    const prefixCount = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0;
    if (Array.isArray(schema.prefixItems)) {
      for (let i = 0; i < Math.min(value.length, prefixCount); i++) {
        validateAgainstSchema(value[i], schema.prefixItems[i]!, `${path}[${i}]`, root, issues, depth + 1);
      }
    }
    if (schema.items) {
      for (let i = prefixCount; i < value.length; i++) {
        validateAgainstSchema(value[i], schema.items, `${path}[${i}]`, root, issues, depth + 1);
      }
    }
  } else if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (schema.minProperties !== undefined && entries.length < schema.minProperties) {
      issues.push(`${path}: property count ${entries.length} < minProperties ${schema.minProperties}`);
    }
    if (schema.maxProperties !== undefined && entries.length > schema.maxProperties) {
      issues.push(`${path}: property count ${entries.length} > maxProperties ${schema.maxProperties}`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
          issues.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    if (schema.propertyNames) {
      for (const key of Object.keys(value)) {
        validateAgainstSchema(key, schema.propertyNames, `${path}.<key:${key}>`, root, issues, depth + 1);
      }
    }
    const props = schema.properties ?? {};
    for (const [key, propVal] of entries) {
      const propSchema = Object.prototype.hasOwnProperty.call(props, key) ? props[key] : undefined;
      if (propSchema) {
        validateAgainstSchema(propVal, propSchema, `${path}.${key}`, root, issues, depth + 1);
      } else if (schema.additionalProperties === false) {
        issues.push(`${path}.${key}: additional property not allowed`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        validateAgainstSchema(
          propVal,
          schema.additionalProperties,
          `${path}.${key}`,
          root,
          issues,
          depth + 1,
        );
      }
    }
  }
}

function parseDecimalToBigIntParts(num: number): { readonly mantissa: bigint; readonly scale: number } {
  const s = num.toString(10).toLowerCase();
  const [coeffStr, expPart] = s.split("e");
  const exp = expPart ? Number.parseInt(expPart, 10) : 0;
  const [intPart, fracPart = ""] = coeffStr!.split(".");
  const digits = `${intPart}${fracPart}`;
  const scale = Math.max(0, fracPart.length - exp);
  const shift = exp - fracPart.length;
  const mantissa = shift > 0 ? BigInt(digits) * 10n ** BigInt(shift) : BigInt(digits);
  return { mantissa, scale };
}

function isExactDecimalMultiple(value: number, step: number): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) return false;
  if (value === 0) return true;
  const v = parseDecimalToBigIntParts(value);
  const s = parseDecimalToBigIntParts(step);
  const commonScale = Math.max(v.scale, s.scale);
  if (commonScale > 400) {
    return value % step === 0;
  }
  const scaledV = v.mantissa * 10n ** BigInt(commonScale - v.scale);
  const scaledS = s.mantissa * 10n ** BigInt(commonScale - s.scale);
  return scaledS !== 0n && scaledV % scaledS === 0n;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]),
    );
  }
  return false;
}

function collectLocalDefs(root: JsonSchemaProperty): Map<string, JsonSchemaProperty> {
  const map = new Map<string, JsonSchemaProperty>();
  for (const bucket of ["$defs", "definitions"] as const) {
    const table = root[bucket];
    if (isPlainObject(table)) {
      for (const [name, def] of Object.entries(table)) {
        if (isPlainObject(def)) {
          const pointer = name.replaceAll("~", "~0").replaceAll("/", "~1");
          map.set(`#/${bucket}/${pointer}`, def as JsonSchemaProperty);
        }
      }
    }
  }
  return map;
}

function hasLexicalScopeCoupling(a: JsonSchemaProperty, b: JsonSchemaProperty): boolean {
  // Object scope coupling: `additionalProperties` only sees `properties` in the SAME schema object!
  if (a.additionalProperties !== undefined || b.additionalProperties !== undefined) {
    const keysA = a.properties ? Object.keys(a.properties).sort() : [];
    const keysB = b.properties ? Object.keys(b.properties).sort() : [];
    if (keysA.length > 0 || keysB.length > 0) {
      if (keysA.length !== keysB.length || keysA.some((k, idx) => k !== keysB[idx])) {
        return true;
      }
    }
  }
  // Array tuple scope coupling: `items` skips indices covered by sibling `prefixItems`!
  if (
    (a.items !== undefined && b.prefixItems !== undefined) ||
    (b.items !== undefined && a.prefixItems !== undefined)
  ) {
    return true;
  }
  return false;
}

/**
 * Intersect two normalized schema objects without losing ANY constraint or altering lexical scope.
 * When scope-coupled or non-trivially mergeable keywords collide, preserves `{ allOf: [a, b] }`.
 */
function intersectSchemas(
  target: JsonSchemaProperty,
  sibling: JsonSchemaProperty,
): JsonSchemaProperty {
  if (hasLexicalScopeCoupling(target, sibling)) {
    const annotations: Record<string, unknown> = {};
    const siblingConstraints: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sibling)) {
      if (v === undefined) continue;
      if (ANNOTATION_KEYWORDS.has(k)) annotations[k] = v;
      else siblingConstraints[k] = v;
    }
    if (Object.keys(siblingConstraints).length === 0) {
      return { ...target, ...annotations } as JsonSchemaProperty;
    }
    return {
      ...annotations,
      allOf: [target, siblingConstraints as JsonSchemaProperty],
    } as JsonSchemaProperty;
  }

  const out: Record<string, unknown> = { ...target };
  const lowerBoundKeys = new Set([
    "minimum",
    "exclusiveMinimum",
    "minLength",
    "minItems",
    "minProperties",
  ]);
  const upperBoundKeys = new Set([
    "maximum",
    "exclusiveMaximum",
    "maxLength",
    "maxItems",
    "maxProperties",
  ]);

  let hasUnmergeableCollision = false;
  for (const [k, sibVal] of Object.entries(sibling)) {
    if (sibVal === undefined) continue;
    if (!(k in out) || out[k] === undefined) {
      out[k] = sibVal;
      continue;
    }
    const baseVal = out[k];
    if (ANNOTATION_KEYWORDS.has(k)) {
      // Sibling annotations override display metadata cleanly without changing validation semantics.
      out[k] = sibVal;
    } else if (lowerBoundKeys.has(k) && typeof baseVal === "number" && typeof sibVal === "number") {
      out[k] = Math.max(baseVal, sibVal);
    } else if (upperBoundKeys.has(k) && typeof baseVal === "number" && typeof sibVal === "number") {
      out[k] = Math.min(baseVal, sibVal);
    } else if (k === "required" && Array.isArray(baseVal) && Array.isArray(sibVal)) {
      out[k] = [...new Set([...(baseVal as string[]), ...(sibVal as string[])])].sort();
    } else if (k === "uniqueItems" && typeof baseVal === "boolean" && typeof sibVal === "boolean") {
      out[k] = baseVal || sibVal;
    } else if (deepEqual(baseVal, sibVal)) {
      // Identical constraint -> no conflict.
    } else {
      hasUnmergeableCollision = true;
      break;
    }
  }

  if (hasUnmergeableCollision) {
    return { allOf: [target, sibling] };
  }
  return out as JsonSchemaProperty;
}

function normalizeNode(
  node: JsonSchemaProperty,
  defs: Map<string, JsonSchemaProperty>,
  visiting: Set<string>,
): JsonSchemaProperty {
  if (typeof node.$ref === "string" && defs.has(node.$ref) && !visiting.has(node.$ref)) {
    const target = defs.get(node.$ref)!;
    const nextVisiting = new Set(visiting);
    nextVisiting.add(node.$ref);
    const resolved = normalizeNode(target, defs, nextVisiting);
    // Keep the edge into a recursive definition. Inlining even its first
    // level would add another copy on every projection and transport pass.
    if (!containsRef(resolved)) {
      const { $ref: _ref, ...siblings } = node;
      return intersectSchemas(resolved, normalizeNode(siblings, defs, visiting));
    }
  }

  const working: Record<string, unknown> = { ...node };

  if (isPlainObject(working.properties)) {
    const normProps: Record<string, JsonSchemaProperty> = {};
    for (const key of Object.keys(working.properties).sort()) {
      const prop = working.properties[key];
      if (isPlainObject(prop)) {
        defineOwnDataProperty(normProps, key, normalizeNode(prop as JsonSchemaProperty, defs, visiting));
      }
    }
    working.properties = normProps;
  }
  if (Array.isArray(working.required)) {
    working.required = [
      ...new Set(working.required.filter((s): s is string => typeof s === "string")),
    ].sort();
  }
  if (isPlainObject(working.items)) {
    working.items = normalizeNode(working.items as JsonSchemaProperty, defs, visiting);
  }
  if (Array.isArray(working.prefixItems)) {
    working.prefixItems = (working.prefixItems as unknown[]).map((sub) =>
      isPlainObject(sub) ? normalizeNode(sub as JsonSchemaProperty, defs, visiting) : sub,
    );
  }
  if (isPlainObject(working.propertyNames)) {
    working.propertyNames = normalizeNode(
      working.propertyNames as JsonSchemaProperty,
      defs,
      visiting,
    );
  }
  if (isPlainObject(working.not)) {
    working.not = normalizeNode(working.not as JsonSchemaProperty, defs, visiting);
  }
  if (isPlainObject(working.additionalProperties)) {
    working.additionalProperties = normalizeNode(
      working.additionalProperties as JsonSchemaProperty,
      defs,
      visiting,
    );
  }
  for (const comb of ["allOf", "anyOf", "oneOf"] as const) {
    if (Array.isArray(working[comb])) {
      working[comb] = (working[comb] as unknown[]).map((sub) =>
        isPlainObject(sub) ? normalizeNode(sub as JsonSchemaProperty, defs, visiting) : sub,
      );
    }
  }

  return working as JsonSchemaProperty;
}

function containsRef(value: unknown, matches: (ref: string) => boolean = () => true): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.$ref === "string" && matches(value.$ref)) return true;
  // Only visit schema positions, never examples, defaults or literal enum values.
  const visit = (node: unknown) => containsRef(node, matches);
  return [value.properties, value.$defs, value.definitions].some(obj =>
    isPlainObject(obj) && Object.values(obj).some(visit)) ||
    [value.items, value.not, value.propertyNames, value.additionalProperties].some(visit) ||
    [value.prefixItems, value.allOf, value.anyOf, value.oneOf].some(list => Array.isArray(list) && list.some(visit));
}

function defineOwnDataProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function canonicalizeKeys(value: unknown, serializeRegExp = false): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeKeys(item, serializeRegExp));
  if (serializeRegExp && value instanceof RegExp) {
    return {
      $flags: value.flags.replace(/[gy]/g, "").split("").sort().join(""),
      $regexp: value.source,
    };
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) {
      defineOwnDataProperty(out, key, canonicalizeKeys(v, serializeRegExp));
    }
  }
  return out;
}
