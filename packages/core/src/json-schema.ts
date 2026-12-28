import { z } from "zod";

/*
 * The part of JSON Schema that `z.fromJSONSchema` checks completely. It ignores much of the rest without a word: a limit
 * without `type`, `required` without `properties`, `additionalProperties: false` next to `allOf`. A grader with such a schema
 * would pass wrong answers, so everything outside this part is a load error.
 */

const typeName = z.enum(["string", "number", "integer", "boolean", "null", "object", "array"]);
type TypeName = z.infer<typeof typeName>;

/** The keywords that have a meaning only for some types. */
const KEYWORDS_OF: [TypeName[], string[]][] = [
  [["string"], ["minLength", "maxLength", "pattern", "format"]],
  [
    ["number", "integer"],
    ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
  ],
  [
    ["object"],
    [
      "properties",
      "required",
      "additionalProperties",
      "patternProperties",
      "propertyNames",
      "minProperties",
      "maxProperties",
    ],
  ],
  [["array"], ["items", "minItems", "maxItems", "uniqueItems", "contains", "minContains", "maxContains"]],
];
const ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "description",
  "examples",
  "default",
  "$defs",
  "definitions",
]);

/** The message does not quote the text, which could be a secret in the wrong place. */
export const pattern = z
  .string()
  .refine(compiles, String.raw`Not a valid regular expression (\p{...} is not supported)`);

function compiles(source: string): boolean {
  // Without the flag `u`, \p{L} is not a letter but the text "p{L}".
  if (/\\[pP]\{/.test(source)) return false;
  try {
    return new RegExp(source) instanceof RegExp;
  } catch {
    return false;
  }
}

const size = z.number().int().min(0).optional();
const bound = z.number().optional();
const primitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const child = z
  .unknown()
  .transform((value, context) => (typeof value === "boolean" ? value : checkNode(value, context)));
const children = z.record(z.string(), child).optional();
/** With such a member, zod takes a `oneOf` as met by a property that is missing, also through `$ref`. */
const limiting = child.refine((schema) => schema !== true && !isEmpty(schema), "This accepts every value");
const definitions = z.record(z.string(), limiting).optional();

// Strict, so that a misspelled keyword is an error too.
const node = z
  .strictObject({
    $schema: z.string().optional(),
    $id: z.string().optional(),
    $comment: z.string().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    examples: z.array(z.unknown()).optional(),
    default: z.unknown().optional(),
    $defs: definitions,
    definitions,
    // zod reads only the first name after $defs, and also finds what every object inherits, such as "constructor".
    $ref: z
      .string()
      .regex(/^#(?:\/(?:\$defs|definitions)\/[^/]+)?$/, "Expected #, #/$defs/<name> or #/definitions/<name>")
      .refine((ref) => !((ref.split("/")[2] ?? "") in {}), "This name cannot be used")
      .optional(),
    type: z.union([typeName, z.array(typeName).min(1)]).optional(),
    // zod compares by identity, so an object or a list would never be equal to one in an answer.
    enum: z.array(primitive).min(1).optional(),
    const: primitive.optional(),
    anyOf: z.array(limiting).min(1).optional(),
    oneOf: z.array(limiting).min(1).optional(),
    minLength: size,
    maxLength: size,
    pattern: pattern.optional(),
    format: z
      .enum(["date-time", "date", "time", "duration", "email", "hostname", "ipv4", "ipv6", "uri", "uuid"])
      .optional(),
    minimum: bound,
    maximum: bound,
    exclusiveMinimum: bound,
    exclusiveMaximum: bound,
    multipleOf: z.number().gt(0).optional(),
    properties: children,
    required: z.array(z.string()).optional(),
    additionalProperties: child.optional(),
    patternProperties: z.record(pattern, child).optional(),
    propertyNames: z.unknown().transform(asStringSchema).pipe(child).optional(),
    minProperties: size,
    maxProperties: size,
    items: child.optional(),
    minItems: size,
    maxItems: size,
    uniqueItems: z.boolean().optional(),
    contains: child.optional(),
    minContains: size,
    maxContains: size,
  })
  .superRefine((schema, context) => {
    const problem = ignoredPart(schema);
    if (problem !== null) context.addIssue({ code: "custom", message: problem });
  })
  // It says nothing about an answer, but zod would fill in a missing property with it.
  .transform(({ default: _default, ...schema }) => schema);

function ignoredPart(schema: Record<string, unknown> & { type?: TypeName | TypeName[] | undefined }): string | null {
  const has = (keyword: string) => Object.hasOwn(schema, keyword);
  const hasOther = (...allowed: string[]) =>
    Object.keys(schema).some((keyword) => !ANNOTATIONS.has(keyword) && !allowed.includes(keyword));

  const alone = ["$ref", "anyOf", "oneOf"].find(has);
  if (alone !== undefined) return hasOther(alone) ? `Nothing can stand next to ${alone}` : null;

  const types = [schema.type ?? []].flat();
  const fixed = ["enum", "const"].find(has);
  if (fixed !== undefined) {
    if (hasOther(fixed, "type")) return `Next to ${fixed}, only type can stand`;
    const values = [schema[fixed]].flat();
    const fit = types.length === 0 || values.every((value) => types.some((type) => hasType(value, type)));
    return fit ? null : `A value of ${fixed} does not have the type`;
  }

  for (const [owners, keywords] of KEYWORDS_OF) {
    const lonely = keywords.find(has);
    if (lonely !== undefined && !owners.some((type) => types.includes(type))) {
      return `${lonely} needs type: ${owners.join(" or ")}`;
    }
  }
  if (typeof schema["additionalProperties"] === "object" && has("patternProperties")) {
    return "Next to patternProperties, additionalProperties can only be true or false";
  }
  if ((has("minItems") || has("maxItems")) && !has("items")) return "minItems and maxItems need items";
  const properties = schema["properties"] ?? {};
  const unknown = ((schema["required"] ?? []) as string[]).find((name) => !Object.hasOwn(properties, name));
  return unknown === undefined ? null : `The required property ${unknown} is not in properties`;
}

function isEmpty(schema: unknown): boolean {
  return (
    typeof schema === "object" && schema !== null && Object.keys(schema).every((keyword) => ANNOTATIONS.has(keyword))
  );
}

function hasType(value: unknown, type: TypeName): boolean {
  if (type === "null") return value === null;
  if (type === "integer") return Number.isInteger(value);
  return typeof value === type && value !== null;
}

/** The names of properties are strings, so `type` can be left out there. */
function asStringSchema(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  return ["type", "$ref", "anyOf", "oneOf"].some((keyword) => keyword in value) ? value : { type: "string", ...value };
}

/** With the messages of the inner schema. A union with `z.boolean()` would only say "Invalid input". */
function checkNode(value: unknown, context: z.core.$RefinementCtx): Record<string, unknown> {
  const result = node.safeParse(value);
  if (result.success) return result.data;
  for (const { path, message } of result.error.issues) context.addIssue({ code: "custom", path, message });
  return z.NEVER;
}

/** A JSON Schema of which zod checks every part. The result is without `default`. */
export const jsonSchema = z.record(z.string(), z.unknown()).transform((value, context) => {
  const schema = checkNode(value, context);
  if (context.issues.length > 0) return z.NEVER;
  try {
    z.fromJSONSchema(schema);
  } catch {
    context.addIssue({
      code: "custom",
      message: "This JSON Schema cannot be used. Is there a definition for every $ref?",
    });
  }
  return schema;
});
