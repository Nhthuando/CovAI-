const MODULE_REFERENCE = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"'\n]+)["']/g;
const PAGE_REFERENCE = /<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi;

const referencesOf = (body, contentType, from, origin) => {
    const pattern = /html/i.test(contentType) ? PAGE_REFERENCE : /javascript/i.test(contentType) ? MODULE_REFERENCE : null;
    if (!pattern) return [];
    return [...body.matchAll(pattern)].flatMap(([, reference]) => {
        // Only what the development server itself serves; a bare name is resolved by the browser or not at all.
        if (!/^(?:\/|\.|https?:)/.test(reference) || !URL.canParse(reference, from)) return [];
        const url = new URL(reference, from);
        return url.origin === origin ? [url.href] : [];
    });
};

/**
 * A development server compiles a module when it is first requested. Several browsers opening the app at once on a cold
 * server wait longer than a navigation may take, and tests that are correct fail. Requesting the page and its modules
 * once beforehand leaves the compiled result ready. Only GET requests of the page and its scripts are made.
 */
export const warmFrontend = async (pageUrl, { budgetMs = 15_000, moduleMs = 8_000, maxModules = 1500, concurrency = 24, signal } = {}) => {
    const { origin, href } = new URL(pageUrl);
    const deadline = AbortSignal.timeout(budgetMs);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const seen = new Set([href]);
    const pending = [href];
    let loaded = 0;
    let running = 0;
    const load = async url => {
        const response = await fetch(url, { signal: AbortSignal.any([stop, AbortSignal.timeout(moduleMs)]), headers: { accept: url === href ? 'text/html' : '*/*' } });
        const body = await response.text();
        loaded++;
        if (!response.ok) return;
        for (const reference of referencesOf(body, response.headers.get('content-type') || '', url, origin)) {
            if (!seen.has(reference) && seen.size < maxModules) { seen.add(reference); pending.push(reference); }
        }
    };
    await new Promise(resolve => {
        const next = () => {
            if (stop.aborted || (!pending.length && !running)) return resolve();
            while (pending.length && running < concurrency) {
                running++;
                load(pending.shift()).catch(error => {
                    if (!stop.aborted) console.warn('[frontendWarmup] A page module could not be requested:', error.message);
                }).finally(() => { running--; next(); });
            }
        };
        next();
    });
    return { loaded, complete: !pending.length && !stop.aborted };
};
