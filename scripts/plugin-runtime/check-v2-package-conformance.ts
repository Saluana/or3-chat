import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import ts from 'typescript';
import { CORE_NUXT_AUTO_IMPORTS } from '../../packages/plugin-sdk/src/conformance-rules';
import {
    checkV2PackageConformance as reviewPackage,
    type ConformanceReviewMode,
    type V2ConformanceResult,
} from '../../packages/plugin-sdk/src/cli/conformance';

/**
 * OR3 host reviewer for Plugin Runtime V2 packages.
 *
 * The decision itself is made by the shared SDK engine
 * (`packages/plugin-sdk/src/conformance-engine.ts`) against the exact artifact,
 * and the result is bound to that artifact's canonical digest.
 *
 * Only the host-specific inputs differ: the compatibility ledger expands the
 * banned Nuxt auto-import set, the SDK version comes from this checkout, and the
 * module graph is derived with the TypeScript parser (the standalone SDK falls
 * back to its lexical scanner). Source review applies the packer's exclusions;
 * artifact review scans every code file actually present, so filename-based
 * exclusions cannot hide shipped code from the gate.
 */

export type {
    ConformanceReviewMode, V2ConformanceIssue, V2ConformanceIssueCode, V2ConformanceResult,
} from '../../packages/plugin-sdk/src/cli/conformance';

function autoImportNames(repoRoot: string): ReadonlySet<string> {
    const names = new Set(CORE_NUXT_AUTO_IMPORTS);
    const ledgerPath = resolve(
        repoRoot,
        'planning/complete/plugin-runtime-v2/compatibility-ledger.json'
    );
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
        modules?: Array<{ exports?: Array<{ name?: string; nuxtAutoImport?: boolean }> }>;
    };
    for (const module of ledger.modules ?? []) {
        for (const exported of module.exports ?? []) {
            if (exported.nuxtAutoImport && exported.name) names.add(exported.name);
        }
    }
    return names;
}

function sdkVersion(repoRoot: string): string {
    const packageJson = JSON.parse(
        readFileSync(resolve(repoRoot, 'packages/plugin-sdk/package.json'), 'utf8')
    ) as { version: string };
    return packageJson.version;
}

function bindingNames(name: ts.BindingName, result: Set<string>): void {
    if (ts.isIdentifier(name)) {
        result.add(name.text);
        return;
    }
    for (const element of name.elements) {
        if (!ts.isOmittedExpression(element)) bindingNames(element.name, result);
    }
}

function declaredNames(sourceFile: ts.SourceFile): Set<string> {
    const result = new Set<string>();
    const visit = (node: ts.Node): void => {
        if (ts.isImportClause(node)) {
            if (node.name) result.add(node.name.text);
            if (node.namedBindings && ts.isNamespaceImport(node.namedBindings)) {
                result.add(node.namedBindings.name.text);
            }
        } else if (ts.isImportSpecifier(node)) {
            result.add(node.name.text);
        } else if (
            ts.isVariableDeclaration(node) ||
            (ts.isParameter(node) && !ts.isArrowFunction(node.parent))
        ) {
            bindingNames(node.name, result);
        } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
            result.add(node.name.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return result;
}

function isIdentifierUse(node: ts.Identifier): boolean {
    const parent = node.parent;
    if (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isPropertyDeclaration(parent) && parent.name === node) ||
        ts.isImportClause(parent) ||
        ts.isImportSpecifier(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isBindingElement(parent) ||
        ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isClassDeclaration(parent)
    ) {
        return false;
    }
    return true;
}

function moduleSpecifiers(sourceFile: ts.SourceFile): string[] {
    const result: string[] = [];
    const visit = (node: ts.Node): void => {
        if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            result.push(node.moduleSpecifier.text);
        } else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
            node.arguments.length === 1 &&
            ts.isStringLiteral(node.arguments[0]!)
        ) {
            result.push(node.arguments[0]!.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return result;
}

function autoImportUses(
    sourceFile: ts.SourceFile,
    banned: ReadonlySet<string>
): string[] {
    const declared = declaredNames(sourceFile);
    const found = new Set<string>();
    const visit = (node: ts.Node, locals: Set<string>): void => {
        if (ts.isArrowFunction(node)) {
            locals = new Set(locals);
            for (const parameter of node.parameters) bindingNames(parameter.name, locals);
        }
        if (
            ts.isIdentifier(node) &&
            banned.has(node.text) &&
            !declared.has(node.text) &&
            !locals.has(node.text) &&
            isIdentifierUse(node)
        ) {
            found.add(node.text);
        }
        ts.forEachChild(node, child => visit(child, locals));
    };
    visit(sourceFile, new Set());
    return [...found];
}

export async function checkV2PackageConformance(
    packageRoot: string,
    options: { repoRoot?: string; mode?: ConformanceReviewMode } = {}
): Promise<V2ConformanceResult> {
    const repoRoot = options.repoRoot ?? resolve(import.meta.dirname, '../..');
    const banned = autoImportNames(repoRoot);
    return reviewPackage(packageRoot, options, {
        bannedAutoImports: banned,
        sdkVersion: () => sdkVersion(repoRoot),
        analyze(file, source) {
            const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
            return { specifiers: moduleSpecifiers(parsed), autoImportUses: autoImportUses(parsed, banned) };
        },
    });
}

if (import.meta.main) {
    const packageArg = process.argv[2];
    if (!packageArg) throw new Error('Usage: check-v2-package-conformance.ts <package-root>');
    const result = await checkV2PackageConformance(packageArg, { mode: 'artifact' });
    if (result.status === 'nonconformant') {
        for (const entry of result.issues) {
            console.error(`[${entry.code}] ${entry.file}: ${entry.message}`);
        }
        process.exitCode = 1;
    } else {
        console.log(`[plugin-v2-conformance] ${basename(resolve(packageArg))}: ${result.status}`);
    }
}
