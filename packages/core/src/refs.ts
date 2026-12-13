/** 批处理结果引用解析：DSL 与内核 FX 编译器共用，避免两套语义。 */
export function resolveRefs(value: unknown, names: Map<string, unknown>, results: Array<{ value?: unknown }>): unknown {
  if (typeof value === 'string') {
    if (/^\$[A-Za-z0-9_]+$/.test(value)) return names.get(value.slice(1));
    if (value === '@last') return results.length ? results[results.length - 1].value : undefined;
    const indexed = /^@(\d+)$/.exec(value);
    if (indexed) return results[Number(indexed[1])]?.value;
    return value;
  }
  if (Array.isArray(value)) return value.map(v => resolveRefs(v, names, results));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveRefs(v, names, results);
    return out;
  }
  return value;
}
