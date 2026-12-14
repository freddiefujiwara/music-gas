const fs = require("fs");
const path = require("path");

const CONTENT_MODEL_IMPORT = /^import[ \t]+\{[^}]*\}[ \t]+from[ \t]+'\.\/musicContentModel\.js';[ \t]*$/m;
const stripExports = (source) => source
  .replace(/^export[ \t]*\{[^}]*\};?[ \t]*$/gm, "")
  .replace(/^export[ \t]+/gm, "");

const build = ({
  rootDir = process.cwd(),
  fsModule = fs,
  pathModule = path,
} = {}) => {
  const srcDir = pathModule.join(rootDir, "src");
  const srcPath = pathModule.join(srcDir, "Code.js");
  const appsscriptPath = pathModule.join(rootDir, "appsscript.json");
  const distDir = pathModule.join(rootDir, "dist");
  const distPath = pathModule.join(distDir, "Code.gs");
  const distManifestPath = pathModule.join(distDir, "appsscript.json");

  fsModule.mkdirSync(distDir, { recursive: true });
  const source = fsModule.readFileSync(srcPath, "utf8");
  // Apps Script executes one classic script, with content helpers first.
  const model = fsModule.readFileSync(pathModule.join(srcDir, "musicContentModel.js"), "utf8");
  const compiled = [model, source.replace(CONTENT_MODEL_IMPORT, "")].map(stripExports).join("\n");
  fsModule.writeFileSync(distPath, compiled);
  fsModule.copyFileSync(appsscriptPath, distManifestPath);
};

const runIfMain = ({ main = require.main, current = module, buildFn = build } = {}) => {
  if (main === current) {
    buildFn();
    return true;
  }
  return false;
};

runIfMain();

module.exports = { build, runIfMain };
