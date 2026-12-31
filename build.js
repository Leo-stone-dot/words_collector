require("esbuild").build({
  entryPoints: ["src/background.js", "src/offscreen.js"],
  bundle: true,
  format: "iife",
  outdir: "dist",
  platform: "browser",
  target: ["chrome130"]
}).catch(() => process.exit(1));