const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");
const sharedRoot = path.resolve(workspaceRoot, "packages/shared");
const sharedSrc = `${sharedRoot}${path.sep}src${path.sep}`;

const config = getDefaultConfig(projectRoot);

config.watchFolders = [
  ...new Set([...(config.watchFolders ?? []), workspaceRoot, sharedRoot]),
];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];

// Shared TypeScript uses NodeNext specifiers (`./types.js`) that point at `.ts` sources.
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (
    moduleName.startsWith(".") &&
    moduleName.endsWith(".js") &&
    context.originModulePath.startsWith(sharedSrc)
  ) {
    const tsModuleName = `${moduleName.slice(0, -3)}.ts`;
    try {
      return context.resolveRequest(context, tsModuleName, platform);
    } catch {
      // Fall through when a real .js file exists beside the source.
    }
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
