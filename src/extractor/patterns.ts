import type ts from 'typescript';
import { getStaticParts, getStaticPrefix, getStringValue, unwrapExpression } from './ast-utils';
import { loadTypeScript } from './lazy-typescript';
import type { ExtractionOptions, ExtractedKey } from './types';

const DEFAULT_KEY_FIELDS = ['labelKey', 'titleKey', 'translationKey'];

/** Function names recognized as translation calls even when not traced to useI18n(). */
const TRANSLATION_CALLEE_NAMES = new Set(['t', 'get']);

/**
 * Translator methods `useI18n()` returns whose first argument is a key, and
 * whether the call copes with that key being absent.
 */
const HOOK_METHODS = new Map<string, { optional: boolean }>([
  ['t', { optional: false }],
  ['get', { optional: false }],
  ['require', { optional: false }],
  ['tryGet', { optional: true }],
  ['has', { optional: true }],
  ['exists', { optional: true }],
]);

function getKeyFields(options: ExtractionOptions): Set<string> {
  if (!options.keyFields || options.keyFields.length === 0) {
    return new Set(DEFAULT_KEY_FIELDS);
  }
  return new Set([...DEFAULT_KEY_FIELDS, ...options.keyFields]);
}
const PACKAGE_NAMES = new Set([
  'vite-bundled-i18n',
  'vite-bundled-i18n/react',
  'vite-bundled-i18n/vue',
  'vite-i18n-manager',
  'vite-i18n-manager/react',
]);

/**
 * Package specifiers recognized as ours.
 *
 * @param specifier - The import module specifier to check.
 * @param hookSources - Additional module specifiers configured via `extraction.hookSources`.
 */
function isOurPackage(specifier: string, hookSources?: string[]): boolean {
  return (
    PACKAGE_NAMES.has(specifier) ||
    specifier.includes('/core/t') ||
    specifier.includes('/react/useI18n') ||
    matchesHookSource(specifier, hookSources)
  );
}

/**
 * Checks if a module specifier exports `useI18n`.
 *
 * @param specifier - The import module specifier to check.
 * @param hookSources - Additional module specifiers configured via `extraction.hookSources`.
 */
function isUseI18nPackage(specifier: string, hookSources?: string[]): boolean {
  return (
    specifier === 'vite-bundled-i18n/react' ||
    specifier === 'vite-bundled-i18n/vue' ||
    specifier === 'vite-i18n-manager/react' ||
    specifier.includes('/react/useI18n') ||
    matchesHookSource(specifier, hookSources)
  );
}

/**
 * Checks if a specifier matches any configured hook source.
 * Uses exact match or endsWith to handle path alias resolution.
 */
function matchesHookSource(specifier: string, hookSources?: string[]): boolean {
  if (!hookSources || hookSources.length === 0) return false;
  return hookSources.some(source => specifier === source || specifier.endsWith(source));
}

/**
 * Checks if a module specifier is one that exports the global `t`.
 */
function isGlobalTPackage(specifier: string): boolean {
  return (
    specifier === 'vite-bundled-i18n' ||
    specifier === 'vite-i18n-manager' ||
    specifier.includes('/core/t')
  );
}

/**
 * Extract the fallback string from a t() call's arguments.
 * - t(key, fallback) where fallback is a string literal
 * - t(key, params, fallback) where params is an object literal and fallback is a string literal
 */
function extractFallback(args: ts.NodeArray<ts.Expression>): string | undefined {
  const ts = loadTypeScript();
  if (args.length >= 2) {
    const second = args[1];
    // t(key, fallbackString)
    const secondStr = getStringValue(second);
    if (secondStr !== undefined) {
      return secondStr;
    }
    // t(key, paramsObject, fallbackString)
    if (args.length >= 3 && ts.isObjectLiteralExpression(second)) {
      const third = args[2];
      const thirdStr = getStringValue(third);
      if (thirdStr !== undefined) {
        return thirdStr;
      }
    }
  }
  return undefined;
}

/**
 * Finds all t() translation calls in a source file.
 */
export function findTranslationCalls(
  sourceFile: ts.SourceFile,
  options: ExtractionOptions,
): ExtractedKey[] {
  const ts = loadTypeScript();
  const results: ExtractedKey[] = [];
  const seenStaticFieldKeys = new Set<string>();

  // Local names bound to one of our translators: the global `t`, or a method
  // destructured from `useI18n()`.
  const trackedNames = new Map<string, { optional: boolean }>();

  // Set of local names bound to our `useI18n` import
  const useI18nNames = new Set<string>();
  const i18nKeyNames = new Set<string>();
  /** Constants that hold one of a few known keys: name → possible values. */
  const literalConstants = new Map<string, string[]>();
  /** Tracks `as const` objects and string enums: varName → (propName → stringValue) */
  const constObjectMaps = new Map<string, Map<string, string>>();

  // Pass 1: Walk imports
  ts.forEachChild(sourceFile, (node) => {
    if (!ts.isImportDeclaration(node)) return;
    if (!ts.isStringLiteral(node.moduleSpecifier)) return;
    const specifier = node.moduleSpecifier.text;
    if (!isOurPackage(specifier, options.hookSources)) return;

    const clause = node.importClause;
    if (!clause) return;
    const bindings = clause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return;

    for (const element of bindings.elements) {
      const importedName = (element.propertyName ?? element.name).text;
      const localName = element.name.text;

      if (importedName === 't' && isGlobalTPackage(specifier)) {
        if (options.scope !== 'scoped') {
          trackedNames.set(localName, { optional: false });
        }
      }

      if (importedName === 'useI18n' && isUseI18nPackage(specifier, options.hookSources)) {
        useI18nNames.add(localName);
      }

      if (importedName === 'i18nKey' && isOurPackage(specifier, options.hookSources)) {
        i18nKeyNames.add(localName);
      }
    }
  });

  // Pass 1b: Collect `as const` objects and string enums
  ts.forEachChild(sourceFile, (node) => {
    // as const objects: const X = { ... } as const
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        // `as const`, alone or combined with `satisfies`
        const isAsserted = ts.isAsExpression(decl.initializer)
          || (ts.isSatisfiesExpression(decl.initializer) && ts.isAsExpression(decl.initializer.expression));
        if (!isAsserted) continue;
        const init = unwrapExpression(decl.initializer);
        if (!ts.isObjectLiteralExpression(init)) continue;

        const entries = new Map<string, string>();
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const propName = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : undefined;
          if (!propName) continue;
          const value = getStringValue(prop.initializer);
          if (value !== undefined) {
            entries.set(propName, value);
          }
        }
        if (entries.size > 0) {
          constObjectMaps.set(decl.name.text, entries);
        }
      }
    }

    // String enums
    if (ts.isEnumDeclaration(node) && ts.isIdentifier(node.name)) {
      const entries = new Map<string, string>();
      for (const member of node.members) {
        const memberName = ts.isIdentifier(member.name)
          ? member.name.text
          : ts.isStringLiteral(member.name)
            ? member.name.text
            : undefined;
        if (!memberName || !member.initializer) continue;
        const value = getStringValue(member.initializer);
        if (value !== undefined) {
          entries.set(memberName, value);
        }
      }
      if (entries.size > 0) {
        constObjectMaps.set(node.name.text, entries);
      }
    }
  });

  // Pass 2: Walk entire AST to find useI18n destructuring and t() calls
  const keyFields = getKeyFields(options);

  /** Keys an expression without branches can produce, or undefined if unknown. */
  function resolveStaticKeys(keyArg: ts.Expression): string[] | undefined {
    const text = getStringValue(keyArg);
    if (text !== undefined) return [text];
    // `'cart.' + 'title'`: nothing unknown in between
    const parts = getStaticParts(keyArg);
    if (parts?.length === 1) return parts;

    if (ts.isIdentifier(keyArg)) {
      return literalConstants.get(keyArg.text);
    }

    if (ts.isPropertyAccessExpression(keyArg) && ts.isIdentifier(keyArg.expression)) {
      const objMap = constObjectMaps.get(keyArg.expression.text);
      const value = objMap?.get(keyArg.name.text);
      return value === undefined ? undefined : [value];
    }

    if (ts.isElementAccessExpression(keyArg) && ts.isIdentifier(keyArg.expression)) {
      const objMap = constObjectMaps.get(keyArg.expression.text);
      if (!objMap) return undefined;

      const staticMember = keyArg.argumentExpression
        ? getStringValue(keyArg.argumentExpression)
        : undefined;
      if (staticMember !== undefined) {
        const value = objMap.get(staticMember);
        return value === undefined ? undefined : [value];
      }

      return [...objMap.values()];
    }

    return undefined;
  }

  /**
   * Every key an expression can produce. Follows both sides of `a ? b : c`,
   * `a ?? b` and `a || b`; the parts that can't be resolved end up in
   * `unknown`.
   */
  function resolveKeys(
    expression: ts.Expression,
    into: { keys: string[]; unknown: ts.Expression[] } = { keys: [], unknown: [] },
  ): { keys: string[]; unknown: ts.Expression[] } {
    const node = unwrapExpression(expression);

    if (ts.isConditionalExpression(node)) {
      resolveKeys(node.whenTrue, into);
      resolveKeys(node.whenFalse, into);
      return into;
    }

    if (
      ts.isBinaryExpression(node)
      && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      resolveKeys(node.left, into);
      resolveKeys(node.right, into);
      return into;
    }

    const keys = resolveStaticKeys(node);
    if (keys) into.keys.push(...keys);
    else into.unknown.push(node);
    return into;
  }

  function positionOf(node: ts.Node): { line: number; column: number } {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
    return { line: line + 1, column: character };
  }

  /** Records the key argument of a translator call, known and unknown parts. */
  function pushCall(
    node: ts.CallExpression,
    details: { fallback?: string; optional?: boolean },
  ): void {
    const { keys, unknown } = resolveKeys(node.arguments[0]);
    const position = positionOf(node);
    const optional = details.optional ? { optional: true } : undefined;

    for (const key of keys) {
      results.push({ key, fallback: details.fallback, dynamic: false, ...position, ...optional });
    }
    for (const expression of unknown) {
      const prefix = getStaticPrefix(expression);
      results.push({
        key: prefix ? `${prefix}.*` : '*',
        dynamic: true,
        staticPrefix: prefix,
        ...(prefix ? { staticParts: getStaticParts(expression) } : undefined),
        ...position,
        ...optional,
      });
    }
  }

  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const { keys, unknown } = resolveKeys(node.initializer);
      if (unknown.length === 0) literalConstants.set(node.name.text, keys);
    }

    // Look for: const { t } = useI18n(...)  or  const { t: alias } = useI18n(...)
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      useI18nNames.has(node.initializer.expression.text) &&
      node.name &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const element of node.name.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const propName = element.propertyName
          ? ts.isIdentifier(element.propertyName)
            ? element.propertyName.text
            : undefined
          : element.name.text;

        const method = propName === undefined ? undefined : HOOK_METHODS.get(propName);
        if (method) trackedNames.set(element.name.text, method);
      }
    }

    // Look for calls to tracked identifiers
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.arguments.length > 0
    ) {
      const tracked = trackedNames.get(node.expression.text);
      if (tracked) {
        pushCall(node, { fallback: extractFallback(node.arguments), optional: tracked.optional });
      }
      if (i18nKeyNames.has(node.expression.text)) {
        pushCall(node, {});
      }
    }

    // Catch t() / get() calls from untracked sources (e.g., t passed as argument to helpers).
    // Only fires in global extraction mode — scoped mode only tracks traced identifiers.
    if (
      options.scope !== 'scoped' &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      !trackedNames.has(node.expression.text) &&
      !i18nKeyNames.has(node.expression.text) &&
      TRANSLATION_CALLEE_NAMES.has(node.expression.text) &&
      node.arguments.length > 0
    ) {
      // Only extract if it looks like a dotted translation key (has at least one dot)
      const position = positionOf(node);
      for (const key of resolveKeys(node.arguments[0]).keys) {
        if (key.includes('.')) {
          results.push({ key, fallback: undefined, dynamic: false, ...position });
        }
      }
    }

    if (
      ts.isPropertyAssignment(node) &&
      ((ts.isIdentifier(node.name) && keyFields.has(node.name.text))
        || (ts.isStringLiteral(node.name) && keyFields.has(node.name.text)))
    ) {
      const position = positionOf(node);
      for (const key of resolveKeys(node.initializer).keys) {
        if (seenStaticFieldKeys.has(key)) continue;
        seenStaticFieldKeys.add(key);
        results.push({ key, dynamic: false, ...position });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return results;
}

/**
 * Extracts scope strings from all useI18n() calls in a source file.
 *
 * @param sourceFile - The parsed TypeScript source file.
 * @param hookSources - Additional module specifiers that export `useI18n`.
 */
export function extractScopes(sourceFile: ts.SourceFile, hookSources?: string[]): string[] {
  const ts = loadTypeScript();
  const scopes: string[] = [];

  // First check that useI18n is actually imported from our package
  const useI18nNames = new Set<string>();

  ts.forEachChild(sourceFile, (node) => {
    if (!ts.isImportDeclaration(node)) return;
    if (!ts.isStringLiteral(node.moduleSpecifier)) return;
    const specifier = node.moduleSpecifier.text;
    if (!isUseI18nPackage(specifier, hookSources)) return;

    const clause = node.importClause;
    if (!clause) return;
    const bindings = clause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return;

    for (const element of bindings.elements) {
      const importedName = (element.propertyName ?? element.name).text;
      const localName = element.name.text;
      if (importedName === 'useI18n') {
        useI18nNames.add(localName);
      }
    }
  });

  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      useI18nNames.has(node.expression.text) &&
      node.arguments.length > 0
    ) {
      const scopeArg = node.arguments[0];
      const scopeStr = getStringValue(scopeArg);
      if (scopeStr !== undefined) {
        scopes.push(scopeStr);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return scopes;
}
