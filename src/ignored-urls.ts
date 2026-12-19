export function exactUrlPattern(url: string): string {
  return url.replace(/[\\*]/g, '\\$&');
}

export function isUrlPattern(value: unknown): value is string {
  return typeof value === 'string' && value.includes('*') && !/[\r\n]/.test(value);
}

export function urlPatternSource(pattern: string): string {
  const parts = [''];
  for (const [token] of pattern.matchAll(/\\[\\*]|\*+|[^*\\]+|\\/g)) {
    if (token.startsWith('*')) parts.push('');
    else {
      const literal = token.length === 2 && token.startsWith('\\') ? token.slice(1) : token;
      parts[parts.length - 1] += literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  if (parts.length === 1) return `^${parts[0]}$`;
  // Commit to the first occurrence of each interior part to avoid retrying
  // combinations of wildcard lengths when the final part does not match.
  const middle = parts.slice(1, -1).map((part, index) => `(?=(.*?${part}))\\${index + 1}`).join('');
  return `^${parts[0]}${middle}.*${parts.at(-1)}$`;
}
