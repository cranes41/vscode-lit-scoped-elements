/**
 * Whether a `/`-separated path relative to a workspace folder is excluded by one of [globs] (`files.exclude` syntax:
 * `**`, `*`, `?`, `{a,b}`, `[abc]`). A folder matching a glob excludes everything in it, as in the search.
 *
 * The globs come from the workspace settings, which a cloned repository can set: they are matched without regular
 * expressions, by stepping through every glob position at once, so the time is linear in the path for each glob
 * position and no glob can make matching blow up. Brace alternatives are expanded up to [MAX_ALTERNATIVES].
 */
export function globExcluder(globs: string[]): (relativePath: string) => boolean {
  const patterns = globs.filter((g) => g.length <= MAX_GLOB_LENGTH).flatMap((g) => expandBraces(normalize(g)) ?? []).map(tokenize);
  return (relativePath) => {
    const segments = relativePath.split('/').filter((s) => s.length > 0);
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join('/');
      if (patterns.some((p) => matches(p, prefix))) return true;
    }
    return false;
  };
}

const MAX_GLOB_LENGTH = 1000;
const MAX_ALTERNATIVES = 64;

type Token =
  | { kind: 'char'; value: string }
  | { kind: 'one' } // `?`: one character, not `/`
  | { kind: 'class'; chars: string; negated: boolean } // `[abc]`, `[a-z]`, `[!abc]`
  | { kind: 'star' } // `*`: any characters but `/`
  | { kind: 'globstar' } // `**`: any characters
  | { kind: 'folders' }; // `**/`: nothing, or any characters ending with `/`

function normalize(glob: string): string {
  return glob.trim().replace(/\\/g, '/').replace(/^\.?\//, '');
}

/** `a{b,c{d,e}}` → `ab`, `acd`, `ace`; undefined when unbalanced or past [MAX_ALTERNATIVES]. */
function expandBraces(glob: string): string[] | undefined {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  let depth = 0;
  const commas: number[] = [];
  let close = -1;
  for (let i = open; i < glob.length && close < 0; i++) {
    if (glob[i] === '{') depth++;
    else if (glob[i] === '}' && --depth === 0) close = i;
    else if (glob[i] === ',' && depth === 1) commas.push(i);
  }
  if (close < 0) return undefined;
  const bounds = [open, ...commas, close];
  const result: string[] = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const expanded = expandBraces(glob.slice(0, open) + glob.slice(bounds[k] + 1, bounds[k + 1]) + glob.slice(close + 1));
    if (!expanded) return undefined;
    result.push(...expanded);
    if (result.length > MAX_ALTERNATIVES) return undefined;
  }
  return result;
}

function tokenize(glob: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      let stars = 1;
      while (glob[i + 1] === '*') {
        stars++;
        i++;
      }
      const previous = tokens[tokens.length - 1];
      // Consecutive wildcards match the same as one: merging them keeps the number of positions small.
      if (stars > 1 && glob[i + 1] === '/') {
        i++;
        if (previous?.kind !== 'folders') tokens.push({ kind: 'folders' });
      } else if (stars > 1) {
        if (previous?.kind === 'star') tokens.pop();
        if (tokens[tokens.length - 1]?.kind !== 'globstar') tokens.push({ kind: 'globstar' });
      } else if (previous?.kind !== 'star' && previous?.kind !== 'globstar') {
        tokens.push({ kind: 'star' });
      }
    } else if (c === '?') {
      tokens.push({ kind: 'one' });
    } else if (c === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2);
      const body = glob.slice(i + 1, end);
      const negated = body.startsWith('!') || body.startsWith('^');
      tokens.push({ kind: 'class', chars: negated ? body.slice(1) : body, negated });
      i = end;
    } else {
      tokens.push({ kind: 'char', value: c });
    }
  }
  return tokens;
}

function inClass(token: { chars: string; negated: boolean }, c: string): boolean {
  let found = false;
  const chars = token.chars;
  for (let i = 0; i < chars.length && !found; i++) {
    if (chars[i + 1] === '-' && i + 2 < chars.length) {
      found = c >= chars[i] && c <= chars[i + 2];
      i += 2;
    } else {
      found = chars[i] === c;
    }
  }
  return found !== token.negated && c !== '/';
}

/** Runs the glob as a set of positions over [text]: O(tokens × text length). */
function matches(tokens: Token[], text: string): boolean {
  const n = tokens.length;
  let current = new Uint8Array(n + 1);
  // Wildcards can match nothing: reaching one also reaches the position after it.
  const close = (states: Uint8Array): void => {
    for (let i = 0; i < n; i++) {
      const kind = tokens[i].kind;
      if (states[i] && (kind === 'star' || kind === 'globstar' || kind === 'folders')) states[i + 1] = 1;
    }
  };
  current[0] = 1;
  close(current);
  for (const c of text) {
    const next = new Uint8Array(n + 1);
    let any = false;
    for (let i = 0; i < n; i++) {
      if (!current[i]) continue;
      const token = tokens[i];
      switch (token.kind) {
        case 'char':
          if (token.value === c) next[i + 1] = 1;
          break;
        case 'one':
          if (c !== '/') next[i + 1] = 1;
          break;
        case 'class':
          if (inClass(token, c)) next[i + 1] = 1;
          break;
        case 'star':
          if (c !== '/') next[i] = 1;
          break;
        case 'globstar':
          next[i] = 1;
          break;
        case 'folders':
          next[i] = 1;
          if (c === '/') next[i + 1] = 1;
          break;
      }
    }
    close(next);
    for (let i = 0; i <= n && !any; i++) any = next[i] === 1;
    if (!any) return false;
    current = next;
  }
  return current[n] === 1;
}
