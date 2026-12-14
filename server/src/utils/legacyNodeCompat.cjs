// Preloaded only for legacy frontend toolchains (e.g. Create React App / react-scripts 3-4)
// running under Node.js 22+ where process.binding('http_parser') was removed, which breaks
// webpack-dev-server's spdy -> http-deceiver import even when HTTPS is disabled.
const http = require('node:http');

const originalBinding = process.binding;
if (typeof originalBinding === 'function' && !originalBinding.__covaiHttpParserShim) {
  const shim = function (name) {
    try {
      return originalBinding.apply(this, arguments);
    } catch (err) {
      if (name === 'http_parser') {
        function HTTPParser() {}
        HTTPParser.methods = http.METHODS;
        HTTPParser.kOnHeaders = 0;
        HTTPParser.kOnHeadersComplete = 1;
        HTTPParser.kOnBody = 2;
        HTTPParser.kOnMessageComplete = 3;
        HTTPParser.kOnExecute = 4;
        return { HTTPParser };
      }
      throw err;
    }
  };
  shim.__covaiHttpParserShim = true;
  process.binding = shim;
}
