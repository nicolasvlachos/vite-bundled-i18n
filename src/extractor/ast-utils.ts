import type ts from 'typescript';
import { loadTypeScript } from './lazy-typescript';

/**
 * Extracts a string value from a node if it's a string literal or
 * a no-substitution template literal. Returns undefined for anything else.
 */
export function getStringValue(node: ts.Expression): string | undefined {
  const ts = loadTypeScript();
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

/**
 * Strips the wrappers that don't change an expression's value: parentheses,
 * `as T`, `satisfies T` and the non-null `!`.
 */
export function unwrapExpression(node: ts.Expression): ts.Expression {
  const ts = loadTypeScript();
  let current = node;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * The fixed text of a string expression, split at every part that is only
 * known at runtime:
 *
 * - `` `status.${s}` `` → `['status.', '']`
 * - `'cart.' + id + '.title'` → `['cart.', '.title']`
 * - `'cart.' + 'title'` → `['cart.title']` (nothing unknown)
 */
function collectStaticParts(expression: ts.Expression): string[] {
  const ts = loadTypeScript();
  const node = unwrapExpression(expression);

  const text = getStringValue(node);
  if (text !== undefined) return [text];

  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
  }

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = collectStaticParts(node.left);
    const right = collectStaticParts(node.right);
    return [...left.slice(0, -1), left[left.length - 1] + right[0], ...right.slice(1)];
  }

  return ['', ''];
}

/**
 * {@link collectStaticParts}, or undefined when the expression doesn't start
 * with fixed text: without a known start it could be any key.
 */
export function getStaticParts(node: ts.Expression): string[] | undefined {
  const parts = collectStaticParts(node);
  return parts[0] ? parts : undefined;
}

/**
 * The longest static prefix of a string expression without its trailing dot,
 * or undefined when the expression doesn't start with fixed text.
 */
export function getStaticPrefix(node: ts.Expression): string | undefined {
  const head = getStaticParts(node)?.[0];
  if (!head) return undefined;
  return (head.endsWith('.') ? head.slice(0, -1) : head) || undefined;
}

/**
 * Collects all non-type-only import and export-from specifiers from a source file.
 */
export function collectImports(sourceFile: ts.SourceFile): string[] {
  const ts = loadTypeScript();
  const imports: string[] = [];

  ts.forEachChild(sourceFile, (node) => {
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.isTypeOnly) return;
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push(node.moduleSpecifier.text);
      }
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (node.isTypeOnly) return;
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push(node.moduleSpecifier.text);
      }
    }
  });

  return imports;
}

/**
 * Collects the specifiers of `import('./literal')` calls at any depth, e.g.
 * `lazy(() => import('./Modal'))`. Computed specifiers can't be followed.
 */
export function collectDynamicImports(sourceFile: ts.SourceFile): string[] {
  // Finding these takes a walk of the whole tree, and most files have none.
  if (!/\bimport\s*\(/.test(sourceFile.text)) return [];

  const ts = loadTypeScript();
  const imports: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length > 0
    ) {
      const specifier = getStringValue(node.arguments[0]);
      if (specifier !== undefined) imports.push(specifier);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}
