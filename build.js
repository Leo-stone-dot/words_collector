const isRelease = process.argv.includes("--release");
const isDev = !isRelease;

require("esbuild").build({
  entryPoints: ["src/background.js", "src/offscreen.js", "manager.js"],
  bundle: true,
  format: "iife",
  outdir: "dist",
  entryNames: "[name]",
  platform: "browser",
  target: ["chrome130"],
  banner: { js: "var __WC_DEV__ = " + (isDev ? "true" : "false") + ";" }
}).catch(() => process.exit(1));
