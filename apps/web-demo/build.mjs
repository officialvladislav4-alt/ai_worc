// Builds a single self-contained HTML preview from the real domain code. Output: apps/web-demo/dist/index.html
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const r = await build({ entryPoints: ["apps/web-demo/src/main.ts"], bundle: true, format: "iife", platform: "browser",
  target: "es2022", minify: true, write: false, legalComments: "none" });
const js = r.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = readFileSync("apps/web-demo/template.html", "utf8").replace("<script>/*BUNDLE*/</script>", () => `<script>{${js}}</script>`);
mkdirSync("apps/web-demo/dist", { recursive: true });
writeFileSync("apps/web-demo/dist/index.html", html);
console.log(`dist/index.html ${(html.length / 1024).toFixed(0)} KB`);
