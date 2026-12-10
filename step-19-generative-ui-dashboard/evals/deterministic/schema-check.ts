// A small, dependency-free JSON Schema checker for the eval harness. It covers
// the subset the server's Zod-generated schemas use (type, properties,
// required, items, enum, const, anyOf/oneOf, min/max, minLength/maxLength,
// additionalProperties: false). It returns a list of problems, empty when the
// value matches. Unknown keywords are ignored, never treated as a pass reason.
type Schema = Record<string, unknown>;

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected: string, actual: string): boolean {
  return expected === actual || (expected === "number" && actual === "integer");
}

export function checkSchema(schema: unknown, value: unknown, path = "$"): string[] {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${path}: no value allowed`];
  const s = schema as Schema;
  const problems: string[] = [];

  for (const key of ["anyOf", "oneOf"] as const) {
    const options = s[key];
    if (Array.isArray(options)) {
      const matches = options.filter((option) => checkSchema(option, value, path).length === 0).length;
      if (matches === 0) problems.push(`${path}: matches none of ${key}`);
    }
  }
  if (Array.isArray(s.allOf)) for (const part of s.allOf) problems.push(...checkSchema(part, value, path));

  const actual = typeOf(value);
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => typeMatches(t, actual))) {
      problems.push(`${path}: expected ${types.join("|")}, got ${actual}`);
      return problems;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    problems.push(`${path}: not one of the enum values`);
  }
  if (s.const !== undefined && JSON.stringify(s.const) !== JSON.stringify(value)) problems.push(`${path}: not the const value`);

  if (actual === "string") {
    const text = value as string;
    if (typeof s.minLength === "number" && text.length < s.minLength) problems.push(`${path}: shorter than ${s.minLength}`);
    if (typeof s.maxLength === "number" && text.length > s.maxLength) problems.push(`${path}: longer than ${s.maxLength}`);
  }
  if (actual === "number" || actual === "integer") {
    const n = value as number;
    if (typeof s.minimum === "number" && n < s.minimum) problems.push(`${path}: below ${s.minimum}`);
    if (typeof s.maximum === "number" && n > s.maximum) problems.push(`${path}: above ${s.maximum}`);
  }
  if (actual === "array") {
    const items = value as unknown[];
    if (typeof s.maxItems === "number" && items.length > s.maxItems) problems.push(`${path}: more than ${s.maxItems} items`);
    if (typeof s.minItems === "number" && items.length < s.minItems) problems.push(`${path}: fewer than ${s.minItems} items`);
    if (s.items !== undefined) items.forEach((item, i) => problems.push(...checkSchema(s.items, item, `${path}[${i}]`)));
  }
  if (actual === "object") {
    const object = value as Record<string, unknown>;
    const properties = (s.properties ?? {}) as Record<string, unknown>;
    for (const name of (s.required as string[] | undefined) ?? []) {
      if (!(name in object)) problems.push(`${path}.${name}: required but missing`);
    }
    for (const [name, child] of Object.entries(object)) {
      if (name in properties) problems.push(...checkSchema(properties[name], child, `${path}.${name}`));
      else if (s.additionalProperties === false) problems.push(`${path}.${name}: not allowed`);
      else if (typeof s.additionalProperties === "object") problems.push(...checkSchema(s.additionalProperties, child, `${path}.${name}`));
    }
  }
  return problems;
}

/** A minimal valid value for a schema: used to call every tool with good input. */
export function sampleFor(schema: unknown): unknown {
  const s = (schema ?? {}) as Schema;
  if (s.default !== undefined) return s.default;
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum)) return s.enum[0];
  const options = (s.anyOf ?? s.oneOf) as unknown[] | undefined;
  if (Array.isArray(options)) {
    const nonNull = options.find((o) => (o as Schema).type !== "null");
    return sampleFor(nonNull ?? options[0]);
  }
  const type = Array.isArray(s.type) ? (s.type as string[]).find((t) => t !== "null") : (s.type as string | undefined);
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      const properties = (s.properties ?? {}) as Record<string, unknown>;
      for (const name of (s.required as string[] | undefined) ?? []) out[name] = sampleFor(properties[name]);
      return out;
    }
    case "array": {
      const min = typeof s.minItems === "number" ? s.minItems : 0;
      return Array.from({ length: min }, () => sampleFor(s.items));
    }
    case "integer":
    case "number":
      return typeof s.minimum === "number" ? Math.max(s.minimum, 1) : 1;
    case "boolean":
      return false;
    case "string": {
      if (s.format === "date" || /date/i.test(String(s.description ?? ""))) return "2025-01-01";
      if (s.format === "email") return "someone@example.test";
      if (s.format === "uri") return "https://example.test/hook";
      const min = typeof s.minLength === "number" ? s.minLength : 1;
      return "x".repeat(Math.max(min, 3));
    }
    default:
      return null;
  }
}
