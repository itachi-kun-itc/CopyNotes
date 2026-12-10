"use strict";

const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const root = path.resolve(__dirname, "..");
const output = path.join(root, "dist");
const tabBarBundle = path.join(root, "assets/vendor/workspace-tab-bar.js");
// The upload contains only public assets. Databases, sessions and source stay out.
const files = ["index.html", "styles.css", "theme.js", "app.js", "app-config.js", "syntax.js", "links.js", "note-limits.js", "note-images.js", "note-videos.js", "attachment-storage.js", "image-transfer.js", "code-editor.js", "sharing.js", "device-storage.js", "auto-sync.js", "touch-notes.js", "reorder-notes.js", "workspace-tabs.js", "manifest.json", "assets/icon.svg", "assets/vendor/libphonenumber-max.js", "assets/vendor/libphonenumber-LICENSE.txt", "assets/vendor/libphonenumber-LICENSE-Apache.txt", "assets/vendor/workspace-tab-bar.js", "assets/vendor/glisse-LICENSE.txt", "assets/vendor/react-LICENSE.txt", "assets/vendor/react-dom-LICENSE.txt", "assets/vendor/scheduler-LICENSE.txt", "_headers", "_routes.json", ".nojekyll"];
if (path.resolve(output) !== path.join(root, "dist")) throw new Error("Unexpected output directory");
esbuild.buildSync({
  entryPoints: [path.join(root, "workspace-tab-bar.jsx")],
  outfile: tabBarBundle,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
});
if (fs.existsSync(output)) fs.rmSync(output, { recursive: true, force: true });
for (const file of files) {
  const destination = path.join(output, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(path.join(root, file), destination);
}
if (process.argv.includes("--github-pages")) {
  fs.writeFileSync(path.join(output, "app-config.js"), '"use strict";\nglobalThis.CopyNotesConfig = Object.freeze({ apiBase: "https://copynotes-bjx.pages.dev" });\n');
}
console.log(`Built ${files.length} public files in dist/ (${process.argv.includes("--github-pages") ? "GitHub Pages" : "Cloudflare / local"})`);
