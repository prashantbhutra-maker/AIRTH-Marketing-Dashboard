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

/**
 * Next's own subpath exports, which plain Node cannot resolve.
 *
 * `next/server` works inside a Next build and not outside one, so a test that
 * imported any route guard failed on the import rather than on the behaviour —
 * which meant the guards could only ever be tested by reading their source.
 * The files exist; only the subpath mapping is missing, and Node says as much
 * ("Did you mean to import next/server.js"). One line here, and a refusal can
 * be driven for real.
 */
const NEXT_SUBPATHS = new Map([
  ["next/server", "next/server.js"],
  ["next/headers", "next/headers.js"],
]);

export function resolve(specifier, context, next) {
  const mapped = NEXT_SUBPATHS.get(specifier);
  if (mapped) return next(mapped, context);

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
