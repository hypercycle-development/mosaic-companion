export function isValidToolSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return false;
  }

  const value = schema as Record<string, unknown>;

  if (value.type !== "object") return false;

  if (
    !value.properties ||
    typeof value.properties !== "object" ||
    Array.isArray(value.properties)
  ) {
    return false;
  }

  if (
    value.required !== undefined &&
    (!Array.isArray(value.required) ||
      !value.required.every((item) => typeof item === "string"))
  ) {
    return false;
  }

  return true;
}
