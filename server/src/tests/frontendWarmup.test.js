import { afterEach, expect, test } from '@jest/globals';
import http from 'node:http';
import { warmFrontend } from '../utils/frontendWarmup.js';

let server;
afterEach(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
const serve = async pages => {
    const requested = [];
    server = http.createServer((req, res) => {
        requested.push(`${req.method} ${req.url}`);
        const page = pages[req.url];
        if (page === 'hang') return;
        res.writeHead(page ? 200 : 404, { 'content-type': req.url === '/' ? 'text/html' : 'text/javascript' });
        res.end(page || '');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}/`, requested };
};

test('the page, its modules and lazily loaded pages are requested once', async () => {
    const { url, requested } = await serve({
        '/': '<script type="module" src="/src/main.jsx"></script><script src="https://cdn.example.com/x.js"></script>',
        '/src/main.jsx': 'import React from "/node_modules/.vite/deps/react.js?v=1"; import "./app.css"; const Page = lazy(() => import("/src/Page.jsx"));',
        '/node_modules/.vite/deps/react.js?v=1': 'export default 1;',
        '/src/app.css': 'export default "";',
        '/src/Page.jsx': 'import main from "/src/main.jsx"; import bare from "left-pad";',
    });
    await expect(warmFrontend(url)).resolves.toEqual({ loaded: 5, complete: true });
    expect(requested.sort()).toEqual(['GET /', 'GET /node_modules/.vite/deps/react.js?v=1', 'GET /src/Page.jsx', 'GET /src/app.css', 'GET /src/main.jsx']);
});

test('a page that never answers does not hold up the run', async () => {
    const { url } = await serve({ '/': 'hang' });
    await expect(warmFrontend(url, { budgetMs: 200 })).resolves.toEqual({ loaded: 0, complete: false });
});
