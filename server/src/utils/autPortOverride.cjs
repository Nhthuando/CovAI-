// Loaded only for the isolated Full Stack backend. Preserve the imported source
// while adapting HTTP servers that hard-code their listening port and preventing
// dotenv({ override: true }) from overwriting isolated database/port resources.
const http = require('node:http');
const Module = require('node:module');
const lockedEntries = Object.entries(process.env).filter(([key, value]) =>
    value !== undefined && /^(?:COVAI_|PORT$|SERVER_PORT$|HTTP_PORT$|API_PORT$|BACKEND_PORT$|DATABASE_|DB_|MYSQL_|PG|POSTGRES|TYPEORM_|MONGO|SQLITE_|REDIS_|CACHE_URL$|CLIENT_URL$|FRONTEND_URL$|CORS_ORIGIN$)/.test(key)
);
const restoreLockedEnv = () => {
    for (const [key, value] of lockedEntries) process.env[key] = value;
};
const port = Number(process.env.COVAI_AUT_PORT);
const hasAutPort = Number.isInteger(port) && port > 0 && port <= 65535;
const isLoopbackOrigin = (origin) =>
    typeof origin === 'string' && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin);
const matchesOriginalOrigin = (orig, reqOrigin) => {
    if (orig === true || orig === '*') return true;
    if (orig === false || orig == null) return false;
    if (typeof orig === 'string') return orig === reqOrigin;
    if (orig instanceof RegExp) return orig.test(reqOrigin);
    if (Array.isArray(orig)) return orig.some((entry) => matchesOriginalOrigin(entry, reqOrigin));
    return false;
};
const widenLoopbackCorsOptions = (opts) => {
    if (!opts || typeof opts !== 'object' || !('origin' in opts) || opts.origin === true || opts.origin === '*') {
        return opts;
    }
    const originalOrigin = opts.origin;
    return {
        ...opts,
        origin(reqOrigin, callback) {
            if (!reqOrigin || isLoopbackOrigin(reqOrigin)) return callback(null, true);
            if (typeof originalOrigin === 'function') return originalOrigin(reqOrigin, callback);
            return callback(null, matchesOriginalOrigin(originalOrigin, reqOrigin));
        },
    };
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    const loaded = originalLoad.apply(this, arguments);
    if (request === 'dotenv' || request === 'dotenv/config' || /[\\/]dotenv(?:[\\/]|$)/.test(String(request))) {
        restoreLockedEnv();
        if (loaded && typeof loaded === 'object') {
            for (const fn of ['config', 'populate']) {
                if (typeof loaded[fn] === 'function' && !loaded[fn].__covaiWrapped) {
                    const orig = loaded[fn];
                    const wrapped = function (...args) {
                        const res = orig.apply(this, args);
                        restoreLockedEnv();
                        return res;
                    };
                    wrapped.__covaiWrapped = true;
                    try { loaded[fn] = wrapped; } catch {}
                }
            }
        }
    }
    if (hasAutPort && (request === 'cors' || /[\\/]cors(?:[\\/]|$)/.test(String(request))) && typeof loaded === 'function' && !loaded.__covaiCorsWrapped) {
        const wrappedCors = function (opts, ...rest) {
            const nextOpts = opts && typeof opts === 'object' ? widenLoopbackCorsOptions(opts) : opts;
            return loaded.call(this, nextOpts, ...rest);
        };
        Object.assign(wrappedCors, loaded);
        wrappedCors.__covaiCorsWrapped = true;
        return wrappedCors;
    }
    return loaded;
};
if (hasAutPort) {
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (...args) {
        restoreLockedEnv();
        if (!this.__covaiCorsNormalized) {
            this.__covaiCorsNormalized = true;
            this.on('request', (req, res) => {
                const reqOrigin = req?.headers?.origin;
                if (!isLoopbackOrigin(reqOrigin) || !res || typeof res.writeHead !== 'function') return;
                const origWriteHead = res.writeHead;
                res.writeHead = function (statusCode, reasonPhrase, headersObj) {
                    const current = res.getHeader?.('access-control-allow-origin');
                    if (typeof current === 'string' && isLoopbackOrigin(current) && current !== reqOrigin) {
                        res.setHeader('Access-Control-Allow-Origin', reqOrigin);
                    }
                    const hdrs = typeof reasonPhrase === 'object' && reasonPhrase !== null ? reasonPhrase : headersObj;
                    if (hdrs && typeof hdrs === 'object' && !Array.isArray(hdrs)) {
                        for (const key of Object.keys(hdrs)) {
                            if (key.toLowerCase() === 'access-control-allow-origin' && isLoopbackOrigin(hdrs[key]) && hdrs[key] !== reqOrigin) {
                                hdrs[key] = reqOrigin;
                            }
                        }
                    }
                    return origWriteHead.apply(this, arguments);
                };
            });
        }
        if (typeof args[0] === 'number' || (typeof args[0] === 'string' && /^\d+$/.test(args[0]))) args[0] = port;
        else if (args[0] && typeof args[0] === 'object' && 'port' in args[0]) args[0] = {...args[0],port};
        return listen.apply(this,args);
    };
}
