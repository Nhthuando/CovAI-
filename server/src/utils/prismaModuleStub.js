/**
 * Source text (for a Jest setup file) of a helper that stubs a project's own Prisma module.
 * "@prisma/client" is already mocked there, so the project's module can be loaded safely. Its own helpers
 * (getPrismaClient, transaction wrappers...) have to survive, otherwise every file that uses them fails
 * with "x is not a function". Only the client objects are replaced.
 */
export const PRISMA_MODULE_STUB_SOURCE = `
function covaiPrismaModule(specifier, client, extras) {
  const stub = Object.assign({ __esModule: true, prisma: client, default: client }, extras);
  let actual = null;
  try { actual = jest.requireActual(specifier); } catch (loadError) { return stub; }
  if (!actual || (typeof actual !== 'object' && typeof actual !== 'function')) return stub;
  // module.exports = new PrismaClient()
  if (typeof actual.$connect === 'function') return client;
  const isClient = (value) => Boolean(value) && typeof value === 'object' && typeof value.$connect === 'function';
  for (const key of Object.keys(actual)) {
    if (key === '__esModule' || isClient(actual[key])) continue;
    if (key === 'default' && typeof actual[key] !== 'function') continue;
    stub[key] = actual[key];
  }
  return stub;
}
`;
