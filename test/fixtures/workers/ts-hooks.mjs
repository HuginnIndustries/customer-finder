// TEST ONLY: lets worker threads started from the TypeScript sources (Vitest) load `src/**/*.ts`. Node strips the
// types itself (type stripping, Node >= 22.18); this hook only maps the `.js` specifiers of the sources (TypeScript
// `nodenext` style) to the `.ts` file next to them when no `.js` file exists. The built app (`dist/`) never uses it.
import { register } from "node:module";

register(
  `data:text/javascript,${encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(specifier, context, next) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && specifier.endsWith(".js") && context.parentURL) {
    const target = new URL(specifier, context.parentURL);
    if (target.protocol === "file:" && !existsSync(fileURLToPath(target))) {
      const ts = new URL(target.href.slice(0, -3) + ".ts");
      if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
    }
  }
  return next(specifier, context);
}`)}`,
);
