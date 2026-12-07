import { createRequire } from "node:module";

const clientRequire = createRequire(new URL("../../client/package.json", import.meta.url));

export default {
  rootDir: "..",
  testMatch: ["**/admin/{api,integration}/**/*.test.mjs"],
  testEnvironment: "node",
  resolver: "<rootDir>/../server/src/tests/helpers/jestResolver.cjs",
  modulePaths: ["<rootDir>/../server/node_modules", "<rootDir>/../client/node_modules"],
  moduleNameMapper: {
    "^react$": "<rootDir>/../client/node_modules/react",
    "^react-dom$": "<rootDir>/../client/node_modules/react-dom",
    "^react-dom/client$": "<rootDir>/../client/node_modules/react-dom/client.js",
    "^react/jsx-runtime$": "<rootDir>/../client/node_modules/react/jsx-runtime.js",
    "^react/jsx-dev-runtime$": "<rootDir>/../client/node_modules/react/jsx-dev-runtime.js",
    "^react-router$": clientRequire.resolve("react-router"),
    "^react-router-dom$": clientRequire.resolve("react-router-dom"),
  },
  extensionsToTreatAsEsm: [".jsx"],
  setupFiles: ["<rootDir>/helpers/loadEnv.mjs"],
  transform: {
    "^.+\\.jsx$": [
      "babel-jest",
      {
        configFile: false,
        babelrc: false,
        presets: [["@babel/preset-react", { runtime: "automatic" }]],
      },
    ],
    "^.+\\.(mjs|js|ts)$": [
      "babel-jest",
      {
        configFile: false,
        babelrc: false,
        presets: [
          ["@babel/preset-env", { targets: { node: "current" } }],
          "@babel/preset-typescript",
        ],
      },
    ],
  },
  testTimeout: 60_000,
  maxWorkers: 1,
};
