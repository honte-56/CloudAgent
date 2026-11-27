import type { ProjectSecretEntry } from '@/shared/types';

const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.*)$/su;

function flattenJson(root: object): ProjectSecretEntry[] {
  const entries: ProjectSecretEntry[] = [];
  // Use a stack so a deeply nested pasted object does not exhaust the JS call stack.
  const pending: { path?: string; value: unknown }[] = [{ value: root }];
  while (pending.length) {
    const { path, value } = pending.pop()!;
    if (value === null) continue;
    if (typeof value !== 'object') {
      entries.push({ name: path!, value: String(value) });
      continue;
    }
    const children = Object.entries(value);
    for (let i = children.length - 1; i >= 0; i--) {
      const [key, child] = children[i];
      const segment = Array.isArray(value) ? String(i + 1) : key;
      const prefix = path ?? (Array.isArray(value) ? 'TOKEN' : undefined);
      pending.push({ path: prefix === undefined ? segment : `${prefix}_${segment}`, value: child });
    }
  }
  return entries;
}

function readEntries(text: string): ProjectSecretEntry[] {
  if (/^\s*[\[{]/u.test(text)) {
    let json: unknown;
    try { json = JSON.parse(text); } catch { /* Try assignments and delimited input next. */ }
    if (json !== null && typeof json === 'object') return flattenJson(json);
  }

  const lines = text.split(/\r\n|[\r\n]/).map(line => line.trim()).filter(Boolean);
  const assignments = lines.map(line => ASSIGNMENT.exec(line));
  if (assignments.every(match => match !== null)) {
    return assignments.map(match => {
      const [, name, raw] = match!;
      const quoted = raw.length >= 2 && (raw[0] === "'" || raw[0] === '"') && raw[raw.length - 1] === raw[0];
      return { name, value: quoted ? raw.slice(1, -1) : raw };
    });
  }
  const values = text.split(/[\s,;]+/u).filter(Boolean);
  return values.map((value, index) => ({ name: values.length === 1 ? 'TOKEN' : `TOKEN_${index + 1}`, value }));
}

/** Parses a chat token paste in input order; names already under review are reserved for subsequent pastes. */
export function parseTokenEntries(text: string, reservedNames: string[] = []): ProjectSecretEntry[] {
  const used = new Set(reservedNames);
  const nextSuffix = new Map<string, number>();
  return readEntries(text).map(({ name, value }) => {
    const base = name.replace(/[^A-Za-z0-9_]/gu, '_').replace(/^([0-9])/, '_$1') || '_';
    let unique = base;
    let suffix = nextSuffix.get(base) ?? 2;
    while (used.has(unique)) unique = `${base}_${suffix++}`;
    used.add(unique);
    nextSuffix.set(base, suffix);
    return { name: unique, value };
  });
}
