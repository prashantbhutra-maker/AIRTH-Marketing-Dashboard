/**
 * Teaches plain Node two things tsconfig gives Next.js: the "@/..." path alias,
 * and extensionless imports.
 *
 * The tests import real application modules, and those modules import each
 * other as "@/lib/http/client" with no extension. Without this the suite could
 * only cover code that happens to avoid both, which is not worth having.
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = pathToFileURL(`${import.meta.dirname}/../`).href;
const CANDIDATES = [".ts", ".tsx", ".mts", ".js", "/index.ts", "/index.tsx"];

export function resolve(specifier, context, next) {
  const target = specifier.startsWith("@/") ? root + specifier.slice(2) : specifier;

  // Only relative and aliased specifiers name files; bare ones are packages.
  const relative = target.startsWith(".") || target.startsWith("file:") || target.startsWith("/");
  if (relative && !/\.[cm]?[jt]sx?$/.test(target)) {
    const base = new URL(target, context.parentURL ?? root);
    for (const extension of CANDIDATES) {
      const candidate = new URL(base.href + extension);
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
  }
  return next(target, context);
}
