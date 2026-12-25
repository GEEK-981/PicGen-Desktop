const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const vm = require('node:vm');
const os = require('node:os');
const path = require('node:path');

const {
    downloadImageAsBase64,
    setProxyState,
    getProxyState
} = require('../apiService');
const {
    parseWindowsProxyServer,
    isLoopbackHost,
    setSystemProxyDetector
} = require('../proxyConfig');
const { ErrorLogStore } = require('../errorLogStore');
const { startServer } = require('../server');

async function listen(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections?.();
        server.close();
    });
    return `http://127.0.0.1:${server.address().port}`;
}

function resetProxy(t) {
    const previous = getProxyState();
    t.after(() => {
        setSystemProxyDetector(null);
        setProxyState(previous);
    });
}

test('Windows proxy parser handles bare, scheme-mapped, and socks values', () => {
    assert.equal(parseWindowsProxyServer('127.0.0.1:7890', 'https://example.com'), 'http://127.0.0.1:7890');
    assert.equal(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891', 'https://example.com'), 'http://127.0.0.1:7891');
    assert.equal(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891', 'http://example.com'), 'http://127.0.0.1:7890');
    assert.equal(parseWindowsProxyServer('socks=127.0.0.1:7891', 'https://example.com'), '');
    assert.equal(isLoopbackHost('http://127.0.0.1:8080/a.png'), true);
    assert.equal(isLoopbackHost('https://file2.aitohumanize.com/a.png'), false);
});

test('auto download falls back from failing proxy to direct connection', async t => {
    resetProxy(t);
    let proxyHits = 0;
    let directHits = 0;

    const proxyServer = http.createServer((req, res) => {
        proxyHits += 1;
        res.writeHead(502);
        res.end('bad gateway');
    });
    const proxyUrl = await listen(t, proxyServer);

    const originServer = http.createServer((req, res) => {
        directHits += 1;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('direct-ok-image');
    });
    const originUrl = await listen(t, originServer);

    setProxyState({ mode: 'custom', customProxy: proxyUrl });

    const result = await downloadImageAsBase64(`${originUrl}/result.png`, {
        downloadRetryDelayMs: 5,
        discoverSystemProxy: false
    });
    assert.equal(Buffer.from(result.base64, 'base64').toString(), 'direct-ok-image');
    assert.equal(result.downloadRoute, 'direct');
    assert.equal(proxyHits, 1);
    assert.equal(directHits, 1);
    assert.deepEqual(result.downloadAttempts.map(a => [a.route, a.ok]), [
        ['proxy', false],
        ['direct', true]
    ]);
});

test('auto download falls back from proxy HTTP 403 geo-block to direct connection', async t => {
    resetProxy(t);
    const proxyServer = http.createServer((_req, res) => {
        res.writeHead(403);
        res.end('blocked proxy ip');
    });
    const proxyUrl = await listen(t, proxyServer);

    const originServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('origin-image');
    });
    const originUrl = await listen(t, originServer);

    setProxyState({ mode: 'custom', customProxy: proxyUrl });
    const result = await downloadImageAsBase64(`${originUrl}/img.png`, {
        downloadRetryDelayMs: 5,
        discoverSystemProxy: false
    });
    assert.equal(Buffer.from(result.base64, 'base64').toString(), 'origin-image');
    assert.equal(result.downloadRoute, 'direct');
});

test('auto download in direct mode falls back to saved custom proxy when direct fails', async t => {
    resetProxy(t);
    let proxyHits = 0;

    // Reserve and close a port so direct connection immediately gets ECONNREFUSED.
    const closedServer = http.createServer();
    await new Promise(resolve => closedServer.listen(0, '127.0.0.1', resolve));
    const deadPort = closedServer.address().port;
    await new Promise(resolve => closedServer.close(resolve));

    const proxyServer = http.createServer((req, res) => {
        proxyHits += 1;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('proxied-image');
    });
    const proxyUrl = await listen(t, proxyServer);

    setProxyState({ mode: 'direct', customProxy: proxyUrl });

    const result = await downloadImageAsBase64(`http://127.0.0.1:${deadPort}/file.png`, {
        downloadRetryDelayMs: 5,
        discoverSystemProxy: false
    });
    assert.equal(Buffer.from(result.base64, 'base64').toString(), 'proxied-image');
    assert.equal(result.downloadRoute, 'proxy');
    assert.equal(proxyHits, 1);
    assert.deepEqual(result.downloadAttempts.map(a => [a.route, a.ok]), [
        ['direct', false],
        ['proxy', true]
    ]);
});

test('auto download alternates proxy and direct across multiple retry rounds', async t => {
    resetProxy(t);
    const seen = [];

    const proxyServer = http.createServer((_req, res) => {
        seen.push('proxy');
        res.writeHead(503);
        res.end();
    });
    const proxyUrl = await listen(t, proxyServer);

    const originServer = http.createServer((_req, res) => {
        seen.push('direct');
        if (seen.filter(item => item === 'direct').length < 2) {
            res.writeHead(503);
            res.end();
            return;
        }
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('recovered-on-round-2');
    });
    const originUrl = await listen(t, originServer);

    setProxyState({ mode: 'custom', customProxy: proxyUrl });
    const result = await downloadImageAsBase64(`${originUrl}/multi.png`, {
        downloadRetryDelayMs: 5,
        downloadRetryAttempts: 6,
        discoverSystemProxy: false
    });
    assert.equal(Buffer.from(result.base64, 'base64').toString(), 'recovered-on-round-2');
    assert.deepEqual(seen, ['proxy', 'direct', 'proxy', 'direct']);
    assert.equal(result.downloadRoute, 'direct');
});

test('explicit direct and proxy transports stay pinned to their chosen route', async t => {
    resetProxy(t);
    let proxyHits = 0;
    let directHits = 0;

    const proxyServer = http.createServer((_req, res) => {
        proxyHits += 1;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('via-proxy');
    });
    const proxyUrl = await listen(t, proxyServer);

    const originServer = http.createServer((_req, res) => {
        directHits += 1;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('via-direct');
    });
    const originUrl = await listen(t, originServer);

    setProxyState({ mode: 'custom', customProxy: proxyUrl });
    const directRes = await downloadImageAsBase64(`${originUrl}/a.png`, {
        downloadTransport: 'direct',
        downloadRetryDelayMs: 5,
        discoverSystemProxy: false
    });
    assert.equal(Buffer.from(directRes.base64, 'base64').toString(), 'via-direct');
    assert.equal(directHits, 1);
    assert.equal(proxyHits, 0);

    setProxyState({ mode: 'direct', customProxy: '' });
    await assert.rejects(
        downloadImageAsBase64(`${originUrl}/a.png`, {
            downloadTransport: 'proxy',
            discoverSystemProxy: false
        }),
        error => error.code === 'NO_PROXY_CONFIGURED'
    );
});

test('ErrorLogStore preserves signed resultUrl and keeps distinct failed downloads separate', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picgen-errlog-url-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const store = new ErrorLogStore({ filePath: path.join(dir, 'recent-errors.json') });
    const longToken = 'A'.repeat(300);
    const url1 = `https://file2.aitohumanize.com/a.png?token=${longToken}&key=signed1`;
    const url2 = `https://file2.aitohumanize.com/b.png?token=${longToken}&key=signed2`;

    const e1 = await store.record({
        source: 'generation',
        title: '图片生成失败',
        message: '下载失败',
        code: 'RESULT_DOWNLOAD_FAILED',
        providerId: 'grsai',
        model: 'nano-banana-2',
        details: { resultUrl: url1 }
    });
    const e2 = await store.record({
        source: 'generation',
        title: '图片生成失败',
        message: '下载失败',
        code: 'RESULT_DOWNLOAD_FAILED',
        providerId: 'grsai',
        model: 'nano-banana-2',
        details: { resultUrl: url2 }
    });
    const list = await store.list();
    assert.equal(list.length, 2, 'two different resultUrls must not be deduplicated into one entry');
    assert.equal(e1.details.resultUrl, url1);
    assert.equal(e2.details.resultUrl, url2);

    const updated = await store.updateDetails(e1.id, { recovered: { filePath: 'D:\\ok.png', route: 'direct' } });
    assert.equal(updated.details.recovered.filePath, 'D:\\ok.png');
    assert.equal((await store.get(e1.id)).details.recovered.route, 'direct');
});

test('POST /api/tasks/redownload recovers by resultUrl (proxy->direct) and by Grsai providerTaskId', async t => {
    resetProxy(t);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'picgen-redownload-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));

    const badProxy = http.createServer((_req, res) => { res.writeHead(502); res.end(); });
    const badProxyUrl = await listen(t, badProxy);

    let mockOriginBase = '';
    const originServer = http.createServer((req, res) => {
        req.resume();
        if (req.url === '/v1/draw/result') {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                code: 0,
                msg: 'success',
                data: { status: 'succeeded', results: [{ url: `${mockOriginBase}/recovered-from-task.png` }] }
            }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(req.url.includes('recovered-from-task') ? 'grsai-task-image' : 'direct-url-image');
    });
    mockOriginBase = await listen(t, originServer);

    const savedImages = [];
    const errorLogStore = new ErrorLogStore({ filePath: path.join(dir, 'recent-errors.json') });
    const runtime = await startServer({
        port: 0,
        host: '127.0.0.1',
        unifiedProviderStoreFile: path.join(dir, 'providers.json'),
        failoverConfigFile: path.join(dir, 'failover.json'),
        proxyConfigFile: path.join(dir, 'proxy.json'),
        mcpConfigFile: path.join(dir, 'mcp.json'),
        errorLogStore,
        resultStore: async (task, downloaded) => {
            const record = {
                id: task.id,
                filePath: path.join(dir, `${task.id}.png`),
                fileName: `${task.id}.png`,
                mimeType: downloaded.mimeType,
                base64: downloaded.base64
            };
            savedImages.push(record);
            return record;
        }
    });
    t.after(() => runtime.close());

    await runtime.proxyConfigStore.update({ mode: 'custom', customProxy: badProxyUrl });
    setProxyState({ mode: 'custom', customProxy: badProxyUrl });

    // Case 1: Error log with direct resultUrl
    const logWithUrl = await errorLogStore.record({
        source: 'generation',
        title: '图片生成失败',
        message: '下载失败',
        code: 'RESULT_DOWNLOAD_FAILED',
        providerName: 'Grsai',
        model: 'nano-banana-2',
        taskId: 'task_url_1',
        details: { resultUrl: `${mockOriginBase}/img1.png?token=keepme`, ratio: '16:9' }
    });
    const res1 = await fetch(`${runtime.url}/api/tasks/redownload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ errorLogId: logWithUrl.id, taskId: 'task_url_1', transport: 'auto' })
    });
    const body1 = await res1.json();
    assert.equal(res1.status, 200);
    assert.equal(body1.success, true);
    assert.equal(body1.route, 'direct');
    assert.equal(Buffer.from(savedImages[0].base64, 'base64').toString(), 'direct-url-image');
    assert.equal((await errorLogStore.get(logWithUrl.id)).details.recovered.route, 'direct');

    // Case 2: Error log with Grsai providerTaskId (no resultUrl yet)
    const createdProvider = await runtime.providerStore.create({
        name: 'Grsai',
        baseUrl: mockOriginBase,
        apiKey: 'grsai-key',
        models: ['nano-banana-2']
    });
    const logWithTaskId = await errorLogStore.record({
        source: 'generation',
        title: '图片生成失败',
        message: 'Grsai 图片任务轮询超时（taskId=grsai-job-99）',
        code: 'OUTCOME_UNCERTAIN',
        providerId: createdProvider.id,
        providerName: 'Grsai',
        model: 'nano-banana-2',
        protocol: 'grsai-nano-banana',
        taskId: 'task_poll_timeout_1',
        details: { providerTaskId: 'grsai-job-99', ratio: '4:3' }
    });
    const res2 = await fetch(`${runtime.url}/api/tasks/redownload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ errorLogId: logWithTaskId.id, taskId: 'task_poll_timeout_1', transport: 'auto' })
    });
    const body2 = await res2.json();
    assert.equal(res2.status, 200);
    assert.equal(body2.success, true);
    assert.equal(body2.resultUrl, `${mockOriginBase}/recovered-from-task.png`);
    assert.equal(Buffer.from(savedImages[1].base64, 'base64').toString(), 'grsai-task-image');
    const updatedLog2 = await errorLogStore.get(logWithTaskId.id);
    assert.equal(updatedLog2.details.resultUrl, `${mockOriginBase}/recovered-from-task.png`);
    assert.equal(updatedLog2.details.recovered.route, 'direct');
});

test('desktop error log UI renders redownload/proxy/direct buttons and handles clicks', async () => {
    class MockEl {
        constructor(tag = 'div') {
            this.tagName = tag.toUpperCase();
            this.children = [];
            this.dataset = {};
            this.style = {};
            this.attributes = {};
            this.className = '';
            this.hidden = false;
            this.disabled = false;
            this.value = '';
            this.listeners = {};
            this._text = '';
            this._html = '';
            this.options = [{ textContent: '最近 7 天' }];
            this.selectedIndex = 0;
        }
        get textContent() { return this._text || this.children.map(c => c.textContent).join(''); }
        set textContent(v) { this._text = String(v); }
        get innerHTML() { return this._html; }
        set innerHTML(v) { this._html = String(v); this.children = []; }
        appendChild(c) {
            if (c.tagName === '#FRAGMENT') {
                c.children.forEach(item => this.appendChild(item));
                return c;
            }
            c.parentNode = this;
            this.children.push(c);
            return c;
        }
        append(...cs) { cs.forEach(c => this.appendChild(c)); }
        setAttribute(k, v) { this.attributes[k] = String(v); }
        addEventListener(type, fn) { this.listeners[type] = fn; }
        querySelectorAll(cls) {
            const match = n => cls.startsWith('.')
                ? n.className.split(' ').includes(cls.slice(1))
                : n.tagName.toLowerCase() === cls;
            return this.children.flatMap(c => [...(match(c) ? [c] : []), ...c.querySelectorAll(cls)]);
        }
    }
    const calls = [];
    const toasts = [];
    const doc = {
        addEventListener() {},
        createElement: tag => new MockEl(tag),
        createDocumentFragment: () => new MockEl('#fragment')
    };
    const context = vm.createContext({
        console, URL, Date, Map, Set, document: doc, setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: fn => { fn(); return 1; },
        window: {
            PicGenUX: require('../userExperience'),
            PicGenImageApiProfiles: require('../imageApiProfiles'),
            PicGenRendererUtils: require('../rendererUtils'),
            PicGenGenerationSettings: require('../generationSettings'),
            PicGenMcpClientConfig: require('../mcpClientConfig'),
            picgenDesktop: {}
        },
        fetch: async (url, opts) => {
            const body = JSON.parse(opts.body);
            calls.push({ url, body });
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    success: true,
                    route: body.transport === 'proxy' ? 'proxy' : 'direct',
                    resultUrl: body.url || 'https://cdn.example/fetched.png',
                    result: { id: body.taskId || 'recovered_1', filePath: 'D:\\recovered.png', fileName: 'recovered.png' }
                })
            };
        }
    });
    vm.runInContext(fsSync.readFileSync(path.join(__dirname, '..', 'desktop.js'), 'utf8'), context);
    const state = vm.runInContext('state', context);
    const el = vm.runInContext('el', context);
    const run = code => vm.runInContext(code, context);
    state.serverUrl = 'http://127.0.0.1:9999';
    state.activeView = 'logs';
    for (const k of ['errorLogsMeta', 'errorLogsDayCount', 'errorLogsTotalCount', 'errorLogsRepeatCount', 'clearErrorLogsBtn', 'errorLogsList', 'errorLogsSearchInput', 'errorLogsSourceFilter', 'errorLogsTimeFilter', 'recentImages', 'historyImages', 'historyCount']) {
        el[k] = new MockEl();
    }
    el.errorLogsTimeFilter.value = 'all';
    context._toasts = toasts;
    run('refreshLucideIcons = () => {}; showToast = (msg, kind) => _toasts.push({ msg, kind }); renderRecentImages = () => {};');

    state.errorLogs = [
        {
            id: 'err_with_url',
            timestamp: Date.now(),
            lastSeenAt: Date.now(),
            source: 'generation',
            title: '图片生成失败',
            message: '图片已在供应商生成，但从 file2.aitohumanize.com 下载失败',
            code: 'RESULT_DOWNLOAD_FAILED',
            providerName: 'Grsai',
            model: 'nano-banana-2',
            protocol: 'grsai-nano-banana',
            taskId: 'task_dl_1',
            details: { resultUrl: 'https://file2.aitohumanize.com/test.png?token=abc', ratio: '16:9' }
        },
        {
            id: 'err_grsai_timeout',
            timestamp: Date.now() - 1000,
            lastSeenAt: Date.now() - 1000,
            source: 'generation',
            title: '图片生成失败',
            message: 'Grsai 图片任务轮询超时（taskId=6-bdd8a4f0-78c0-40cb-9a98-ce37f6e009dd）',
            code: 'OUTCOME_UNCERTAIN',
            providerId: 'api_grsai',
            providerName: 'Grsai',
            model: 'nano-banana-2',
            protocol: 'grsai-nano-banana',
            taskId: 'task_poll_1',
            details: { ratio: '4:3' }
        }
    ];

    run('renderErrorLogs()');
    const items = el.errorLogsList.children;
    assert.equal(items.length, 2);

    const urlButtons = items[0].querySelectorAll('.error-log-redownload-button');
    assert.deepEqual(urlButtons.map(b => b.dataset.redownloadTransport), ['auto', 'proxy', 'direct']);
    assert.match(urlButtons[0].innerHTML, /重新下载/);
    assert.match(urlButtons[1].innerHTML, /代理重试/);
    assert.match(urlButtons[2].innerHTML, /直连重试/);

    const pollButtons = items[1].querySelectorAll('.error-log-redownload-button');
    assert.deepEqual(pollButtons.map(b => b.dataset.redownloadTransport), ['auto', 'proxy', 'direct']);
    assert.match(pollButtons[0].innerHTML, /拉取结果并下载/);

    // Click 代理重试 on first item
    await urlButtons[1].listeners.click();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:9999/api/tasks/redownload');
    assert.equal(calls[0].body.transport, 'proxy');
    assert.equal(calls[0].body.url, 'https://file2.aitohumanize.com/test.png?token=abc');
    assert.equal(state.recentImages.length, 1);
    assert.equal(state.recentImages[0].filePath, 'D:\\recovered.png');
    assert.equal(el.errorLogsList.children[0].querySelectorAll('.error-log-recovered-badge').length, 1);
    assert.match(toasts[0].msg, /重新下载成功（经代理）/);

    // Click 拉取结果并下载 on Grsai timeout item (extracts taskId from message)
    await el.errorLogsList.children[1].querySelectorAll('.error-log-redownload-button')[0].listeners.click();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.transport, 'auto');
    assert.equal(calls[1].body.providerTaskId, '6-bdd8a4f0-78c0-40cb-9a98-ce37f6e009dd');
});
