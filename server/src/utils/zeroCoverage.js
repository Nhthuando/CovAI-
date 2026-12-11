import { createInstrumenter } from "istanbul-lib-instrument";

/**
 * Builds the 0% coverage entry of a file that no test loaded, with the same statement, function and
 * branch maps Istanbul produces once a test does load it. Counting raw text lines instead (comments,
 * blank lines and HTML templates included) made the denominator shrink or grow between runs.
 *
 * @param {string} content
 * @param {string} filePath
 * @returns {object|null} an Istanbul file coverage object, or null when the source cannot be parsed
 */
export const buildZeroCoverage = (content, filePath) => {
  const parserPlugins = [
    "jsx",
    "classProperties",
    "classPrivateProperties",
    "classPrivateMethods",
    "topLevelAwait",
    "dynamicImport",
    "importMeta",
    "objectRestSpread",
    "optionalChaining",
    "nullishCoalescingOperator",
    ...(/\.[cm]?tsx?$/i.test(filePath) ? ["typescript", "decorators-legacy"] : []),
  ].filter((plugin) => plugin !== "jsx" || !/\.[cm]?ts$/i.test(filePath));

  let parseError = null;
  for (const esModules of [true, false]) {
    try {
      const instrumenter = createInstrumenter({ esModules, parserPlugins });
      instrumenter.instrumentSync(content, filePath);
      const { path, statementMap, fnMap, branchMap, s, f, b } =
        instrumenter.lastFileCoverage();
      return { path, statementMap, fnMap, branchMap, s, f, b };
    } catch (error) {
      parseError = error;
    }
  }
  console.warn(
    `[zeroCoverage] Could not parse ${filePath}; falling back to line counts:`,
    parseError?.message,
  );
  return null;
};
