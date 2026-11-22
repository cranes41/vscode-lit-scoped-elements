import * as path from 'path';
import * as ts from 'typescript';
import { ClassLike, className, isClassLike } from './syntax';

/** A text change in a file. */
export interface TextEdit {
  fileName: string;
  start: number;
  end: number;
  newText: string;
}

const RELATIVE_PATH = /from\s+['"](\.{1,2}\/[^'"]+)['"]/;
const EXTENSION = /\.(m?[jt]sx?)$/;

/**
 * The edit importing [cls] into [sf], unless it is declared or imported there already. The path is relative and
 * follows the file's style: with an extension when its relative imports have one (`.ts` becomes `.js`, the ES
 * module convention), without otherwise.
 */
export function importEdit(sf: ts.SourceFile, cls: ClassLike): TextEdit | undefined {
  const name = className(cls);
  if (!name) return undefined;
  const target = cls.getSourceFile();
  if (target.fileName === sf.fileName || target.isDeclarationFile) return undefined;
  if (declaresClass(sf, name)) return undefined;

  const imports = sf.statements.filter(ts.isImportDeclaration);
  const word = new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`);
  if (imports.some((i) => word.test(i.getText(sf).split(' from ')[0]))) return undefined;

  let relative = path.relative(path.dirname(sf.fileName), target.fileName).split(path.sep).join('/');
  if (!relative.startsWith('.')) relative = `./${relative}`;
  const relativeImports = imports.map((i) => RELATIVE_PATH.exec(i.getText(sf))?.[1]).filter((p): p is string => !!p);
  const withExtension = relativeImports.length === 0 || relativeImports.some((p) => EXTENSION.test(p));
  relative = withExtension ? relative.replace(/\.tsx?$/, '.js') : relative.replace(EXTENSION, '');

  const quote = imports.length > 0 && imports[0].moduleSpecifier.getText(sf).startsWith('"') ? '"' : "'";
  const text = isDefaultExport(cls) ? `import ${name} from ${quote}${relative}${quote};` : `import { ${name} } from ${quote}${relative}${quote};`;
  const last = imports[imports.length - 1];
  if (last) return { fileName: sf.fileName, start: last.end, end: last.end, newText: `\n${text}` };
  return { fileName: sf.fileName, start: 0, end: 0, newText: `${text}\n` };
}

function declaresClass(sf: ts.SourceFile, name: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (isClassLike(node) && className(node) === name) found = true;
    else ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function isDefaultExport(cls: ClassLike): boolean {
  const modifiers = ts.canHaveModifiers(cls) ? ts.getModifiers(cls) ?? [] : [];
  if (modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return true;
  return ts.isExportAssignment(cls.parent) && !cls.parent.isExportEquals;
}
