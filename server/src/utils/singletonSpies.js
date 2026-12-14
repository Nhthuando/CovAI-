/**
 * Modules that export an instance (export default new SessionService()) have no prototype property, so
 * jest.spyOn(module.default.prototype, "method") throws before the test starts. The rewritten target is the
 * prototype when a class is exported and the instance itself otherwise.
 *
 * @param {string} code
 * @returns {string}
 */
export const safeSingletonSpies = (code) =>
  String(code || "").replace(
    /(\bspyOn\(\s*)((?:[A-Za-z_$][\w$]*\.)*default)\.prototype(?=\s*,)/g,
    "$1($2.prototype ?? $2)",
  );
