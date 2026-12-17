// A small checker for the JSON Schema keywords read-schema.mjs uses, so the tests need
// no dependency. It returns a list of problems, each with the path where it was found.
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

export function check(schema, value, path = '$') {
  const problems = [];
  const types = schema.type && [schema.type].flat();
  if (types && !types.some((t) => t === typeOf(value) || (t === 'number' && typeOf(value) === 'integer'))) {
    return [`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`];
  }
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  if (typeOf(value) === 'object' && schema.properties) {
    for (const k of schema.required ?? []) if (!(k in value)) problems.push(`${path}: missing ${k}`);
    for (const [k, sub] of Object.entries(schema.properties)) if (k in value) problems.push(...check(sub, value[k], `${path}.${k}`));
  }
  if (typeOf(value) === 'array' && schema.items) value.forEach((v, i) => problems.push(...check(schema.items, v, `${path}[${i}]`)));
  return problems;
}
