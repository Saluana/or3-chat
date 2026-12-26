import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { mermaidFramePlugin } from '../../plugins/vite-mermaid-frame.mjs';

const origin = 'https://diagram.example.invalid';
const privateImages = ['data:image/', 'blob:'];
const authorImages = ['https://', 'http://', '/'];
const svgImage = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="green"/></svg>';
const dataImage = 'data:image/svg+xml;base64,' + Buffer.from(svgImage).toString('base64');
const assets = new Map<string, Buffer>();
let fixtureDocument = '';

test.beforeAll(async () => {
    // This fixture mounts Vue without a Nuxt runtime. Only the code toolbar
    // needs Nuxt icons. Keep the real Markdown, diagram and image policy paths.
    const icons = resolve('tests/e2e/fixtures/mermaid-icon-stubs.ts');
    // A normal Vite production bundle exercises lazy diagram chunks and their
    // asset preloads. Playwright fulfills every request from these local bytes.
    const output = await build({
        configFile: false, publicDir: false, logLevel: 'silent',
        plugins: [mermaidFramePlugin()],
        resolve: {
            alias: {
                '#app': icons,
                '#imports': icons,
                '@nuxt/ui/components/Icon.vue': icons,
                '~/composables/useIcon': icons,
                '~': resolve('app'),
            },
        },
        worker: { format: 'es' },
        build: {
            write: false, target: 'es2022',
            rollupOptions: {
                input: resolve('tests/e2e/fixtures/mermaid-resource-policy.ts'),
                output: { entryFileNames: chunk => chunk.name === 'mermaid-resource-policy' ? 'fixture.js' : 'assets/[name]-[hash].js' },
            },
        },
    });
    const bundle = Array.isArray(output) ? output[0] : output;
    if (!bundle || !('output' in bundle)) throw new Error('Missing browser fixture');
    let styles = '';
    for (const file of bundle.output) {
        assets.set('/' + file.fileName, Buffer.from(file.type === 'chunk' ? file.code : file.source));
        if (file.type === 'chunk' && file.fileName === 'fixture.js') {
            styles = [...(file.viteMetadata?.importedCss || [])]
                .map(css => `<link rel="stylesheet" href="/${css}">`).join('');
        }
    }
    assets.set('/fixture.woff2', await readFile('app/assets/fonts/ibm-plex-sans-latin.woff2'));
    fixtureDocument = `<!doctype html><html><head>${styles}<style>
        :root { --fixture-color: rgb(105,21,150) }
        @font-face { font-family: DiagramFixture; src: url(/fixture.woff2) format('woff2') }
        </style></head><body><script type="module" src="/fixture.js"></script></body></html>`;
});

for (const managed of [false, true]) {
    test(`Mermaid uses the message image policy during measurement and display (managed CSP ${managed})`, async ({ page }, info) => {
        const imageOrigin = managed ? origin : 'https://images.example.invalid';
        const imageURL = imageOrigin + '/fixture/image.svg';
        const attempted: string[] = [];
        const receipt = [];
        await page.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.href === imageURL) {
                attempted.push(url.href);
                await route.fulfill({ contentType: 'image/svg+xml', body: svgImage, headers: { 'Cache-Control': 'no-store' } });
            } else if (url.origin === origin && url.pathname === '/') {
                const csp = "default-src 'self'; object-src 'none'; frame-ancestors 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; frame-src 'self'";
                await route.fulfill({ contentType: 'text/html', body: fixtureDocument, headers: managed ? { 'Content-Security-Policy': csp } : {} });
            } else if (url.origin === origin && assets.has(url.pathname)) {
                const type = url.pathname.endsWith('.css') ? 'text/css' : url.pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
                await route.fulfill({ contentType: type, body: assets.get(url.pathname)! });
            } else {
                attempted.push(url.href);
                await route.abort();
            }
        });
        await page.goto(origin);
        const blobImage = await page.evaluate(async svg => {
            await document.fonts.load('16px DiagramFixture');
            return URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        }, svgImage);
        const draw = async (source: string, policy = privateImages) => {
            const start = attempted.length;
            await page.evaluate(([text, prefixes]) => window.renderDiagramFixture(text, prefixes), [source, policy] as const);
            const svg = page.locator('section').last().locator('[data-streamdown=mermaid] > div > svg');
            await expect(svg).toBeVisible();
            await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
            const result = await svg.evaluate((node, urls) => {
                const image = [...node.querySelectorAll('img,image')].map(el => el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('xlink:href'));
                const rect = node.querySelector('.node rect');
                const paint = document.createElement('canvas').getContext('2d')!;
                if (rect) { paint.fillStyle = getComputedStyle(rect).fill; paint.fillRect(0, 0, 1, 1); }
                return {
                    remoteMarkup: node.outerHTML.includes(urls.remote), data: image.includes(urls.data), blob: image.includes(urls.blob),
                    title: node.querySelector('title')?.textContent, link: node.querySelector('a')?.getAttribute('href'),
                    labels: [...node.querySelectorAll('.nodeLabel')].map(label => label.textContent),
                    color: [...paint.getImageData(0, 0, 1, 1).data], width: (node as SVGSVGElement).viewBox.baseVal.width,
                };
            }, { remote: imageURL, data: dataImage, blob: blobImage });
            const record = { ...result, requests: attempted.slice(start) };
            receipt.push(record);
            return record;
        };
        const label = (url: string) => `flowchart LR\n A["<img src='${url}' width='8' height='8'/> Inbox"] --> B[Review]`;
        const shape = (url: string) => `flowchart LR\n A@{ img: "${url}", w: 8, h: 8, label: "Inbox" } --> B[Review]`;
        const publicChart = await draw(label(imageURL), authorImages);
        expect(publicChart.requests).toContain(imageURL);
        expect(publicChart.remoteMarkup).toBe(true);
        for (const source of [label(imageURL), shape(imageURL), `flowchart LR\n A["<span style='background-image:url(${imageURL})'>Inbox</span>"] --> B[Review]`]) {
            expect(await draw(source)).toMatchObject({ remoteMarkup: false, requests: [] });
        }
        expect(await draw(label(dataImage))).toMatchObject({ data: true, requests: [] });
        expect(await draw(shape(blobImage))).toMatchObject({ blob: true, requests: [] });
        const styled = '---\nconfig:\n  fontFamily: DiagramFixture\n  themeCSS: ".node rect { fill: var(--fixture-color) !important }"\n---\nflowchart LR\n A[Quarterly review] --> B[Financial operations]';
        const authored = await draw(styled, authorImages);
        expect(await draw(styled)).toMatchObject({ labels: authored.labels, width: authored.width, color: [105, 21, 150, 255], requests: [] });
        const guide = 'https://reference.example.invalid/guide';
        expect(await draw(`flowchart LR\n accTitle: Inbox workflow\n A["<a href='${guide}'>Guide</a>"] --> B[Review]`))
            .toMatchObject({ title: 'Inbox workflow', link: guide, requests: [] });
        const beforeStream = attempted.length;
        await page.evaluate(([text, policy]) => window.renderDiagramFixture(text, policy, true), [shape(imageURL), privateImages] as const);
        const streamed = page.locator('section').last();
        await expect(streamed.locator('pre')).toContainText('flowchart LR');
        await expect(streamed.locator('[data-streamdown=mermaid] > div > svg')).toHaveCount(0);
        await page.evaluate(() => window.finishDiagramFixture());
        await expect(streamed.locator('[data-streamdown=mermaid] > div > svg')).toBeVisible();
        expect(attempted.slice(beforeStream)).toEqual([]);
        await info.attach('diagram-policy.json', { contentType: 'application/json', body: Buffer.from(JSON.stringify(receipt, null, 2)) });
    });
}

async function openLayoutFixture(page: Page, stylesheetReaders: string[]) {
    await page.route(origin + '/**', async route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/') {
            await route.fulfill({ contentType: 'text/html', body: fixtureDocument });
        } else if (pathname === '/typography/theme.css') {
            await route.fulfill({ contentType: 'text/css', body: '@import url("./labels.css") layer(typography) supports(display: grid) screen;' });
        } else if (pathname === '/typography/labels.css') {
            stylesheetReaders.push(route.request().frame() === page.mainFrame() ? 'page' : 'frame');
            await route.fulfill({ contentType: 'text/css', body: '.nodeLabel, .nodeLabel p { letter-spacing: 5px !important }' });
        } else if (assets.has(pathname)) {
            const type = pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css' : 'application/octet-stream';
            await route.fulfill({ contentType: type, body: assets.get(pathname)! });
        } else {
            await route.abort();
        }
    });
    await page.goto(origin);
    await page.waitForFunction(() => typeof window.renderDiagramFixture === 'function');
}

async function renderedLayout(page: Page, chart: string, prefixes: string[]) {
    await page.evaluate(([source, policy]) => window.renderDiagramFixture(source, policy), [chart, prefixes] as const);
    const svg = page.locator('section').last().locator('[data-streamdown=mermaid] > div > svg');
    await expect(svg).toBeVisible();
    return svg;
}

for (const imported of [false, true]) {
    test('Assistant diagram layout follows the active stylesheet media' + (imported ? ' with an imported theme' : ''), async ({ page }, info) => {
        const stylesheetReaders: string[] = [];
        await openLayoutFixture(page, stylesheetReaders);
        await page.evaluate(() => {
            for (const [media, size] of [['screen', '14px'], ['print', '36px']] as const) {
                const style = document.createElement('style');
                style.media = media;
                style.textContent = '.nodeLabel, .nodeLabel p { font-size: ' + size + ' !important }';
                document.head.append(style);
            }
        });
        if (imported) await page.addStyleTag({ url: origin + '/typography/theme.css' });
        const results = [];
        for (const medium of ['screen', 'print'] as const) {
            await page.emulateMedia({ media: medium });
            const widths = [];
            for (const prefixes of [authorImages, privateImages]) {
                const chart = 'flowchart LR\n A[Quarterly financial review] --> B[Approved]\n%% ' + medium;
                const svg = await renderedLayout(page, chart, prefixes);
                if (imported && medium === 'screen') await expect(svg.locator('.nodeLabel').first()).toHaveCSS('letter-spacing', '5px');
                widths.push(await svg.evaluate(node => (node as SVGSVGElement).viewBox.baseVal.width));
            }
            results.push({ medium, author: widths[0]!, assistant: widths[1]! });
        }
        await info.attach('diagram-media-layout.json', { contentType: 'application/json', body: Buffer.from(JSON.stringify({ results, stylesheetReaders })) });
        if (imported) expect(new Set(stylesheetReaders)).toEqual(new Set(['page']));
        const [screen, print] = results;
        expect(print!.author).toBeGreaterThan(screen!.author);
        for (const result of results) expect(result.assistant, result.medium).toBe(result.author);
    });
}

test('A new assistant diagram uses current rules after a live theme edit', async ({ page }, info) => {
    await openLayoutFixture(page, []);
    await page.evaluate(() => {
        const theme = new CSSStyleSheet();
        theme.replaceSync('.nodeLabel, .nodeLabel p { letter-spacing: 1px !important }');
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, theme];
    });
    const measurements = [];
    for (const spacing of ['1px', '7px']) {
        await page.evaluate(value => {
            const theme = document.adoptedStyleSheets.at(-1)!;
            (theme.cssRules[0] as CSSStyleRule).style.setProperty('letter-spacing', value, 'important');
        }, spacing);
        const chart = 'flowchart LR\n A[Quarterly financial review] --> B[Approved]\n%% ' + spacing;
        const widths = [];
        for (const prefixes of [authorImages, privateImages]) {
            const svg = await renderedLayout(page, chart, prefixes);
            widths.push(await svg.evaluate(node => (node as SVGSVGElement).viewBox.baseVal.width));
            // Leaving the conversation removes its SVG and its scoped style.
            // The host keeps the same theme stylesheet between visits.
            await page.locator('section').last().evaluate(section => section.remove());
        }
        measurements.push({ spacing, author: widths[0]!, assistant: widths[1]! });
    }
    await info.attach('diagram-live-theme.json', { contentType: 'application/json', body: Buffer.from(JSON.stringify(measurements)) });
    expect(measurements[1]!.author).toBeGreaterThan(measurements[0]!.author);
    for (const result of measurements) expect(result.assistant, result.spacing).toBe(result.author);
});
