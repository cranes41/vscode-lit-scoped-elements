/**
 * Whether a `/`-separated path relative to a workspace folder is excluded by one of [globs] (`files.exclude` syntax:
 * `**`, `*`, `?`, `{a,b}`, `[abc]`). A folder matching a glob excludes everything in it, as in the search.
 */
export function globExcluder(globs: string[]): (relativePath: string) => boolean {
  const patterns = globs.map(globToRegExp);
  return (relativePath) => {
    const segments = relativePath.split('/').filter((s) => s.length > 0);
    for (let i = 1; i <= segments.length; i++) {
      const prefix = segments.slice(0, i).join('/');
      if (patterns.some((p) => p.test(prefix))) return true;
    }
    return false;
  };
}

function globToRegExp(glob: string): RegExp {
  let source = '';
  let braces = 0;
  const g = glob.trim().replace(/\\/g, '/').replace(/^\.?\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') {
        i++;
        source += '(?:.*/)?';
      } else {
        source += '.*';
      }
    } else if (c === '*') {
      source += '[^/]*';
    } else if (c === '?') {
      source += '[^/]';
    } else if (c === '{') {
      braces++;
      source += '(?:';
    } else if (c === '}' && braces > 0) {
      braces--;
      source += ')';
    } else if (c === ',' && braces > 0) {
      source += '|';
    } else if (c === '[') {
      const end = g.indexOf(']', i + 1);
      if (end < 0) {
        source += '\\[';
      } else {
        source += `[${g.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else {
      source += c.replace(/[.+^$()|\\\]]/g, '\\$&');
    }
  }
  // A trailing `/**` also matches the folder itself, which then excludes its contents.
  source = source.replace(/\/\.\*$/, '(?:/.*)?');
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return /$^/;
  }
}
