import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isStringLiteral,
  SyntaxKind,
  type Node,
  type SourceFile,
} from "typescript/ast";
import { API, type RetainedSourceFile } from "typescript/sync";

export type SourceFileParser = (fileName: string, sourceText: string) => SourceFile;

/** Run synchronous TypeScript 7 AST parsing with a single worker that closes on exit. */
export function withTsSourceParser<T>(run: (parse: SourceFileParser) => T): T {
  const api = new API();
  const retained: RetainedSourceFile[] = [];
  try {
    return run((fileName, sourceText) => {
      const handle = api.createSourceFile(fileName, sourceText);
      retained.push(handle);
      return handle.sourceFile;
    });
  } finally {
    for (const handle of retained) handle.dispose();
    api.close();
  }
}

/** Collect static and dynamic module specifiers from a TypeScript source file. */
export function collectImportedFiles(parse: SourceFileParser, fileName: string, sourceText: string): string[] {
  const sourceFile = parse(fileName, sourceText);
  const specifiers: string[] = [];
  function walk(node: Node) {
    if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (isExportDeclaration(node) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      isCallExpression(node) &&
      node.expression.kind === SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    node.forEachChild(walk);
  }
  walk(sourceFile);
  return specifiers;
}
