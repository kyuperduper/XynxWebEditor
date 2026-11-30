'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, stopPythonEngine } = require('./server');

test('serves editor HTML, static assets, and proxies FFmpeg engine health', async () => {
  const app = createApp({ startEngine: true });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /XynxWebEditor/);
    assert.match(rootHtml, /id="preview"/);

    const webRes = await fetch(`${base}/web/`);
    assert.equal(webRes.status, 200);
    const webHtml = await webRes.text();
    assert.match(webHtml, /XynxWebEditor/);

    const appRes = await fetch(`${base}/app/`);
    assert.equal(appRes.status, 200);

    const cssRes = await fetch(`${base}/css/style.css`);
    assert.equal(cssRes.status, 200);

    const jsRes = await fetch(`${base}/js/main.js`);
    assert.equal(jsRes.status, 200);

    const manifestRes = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') || '', /manifest\+json/);

    const healthzRes = await fetch(`${base}/healthz`);
    assert.equal(healthzRes.status, 200);
    const healthzJson = await healthzRes.json();
    assert.equal(healthzJson.status, 'ok');

    /* Wait briefly for Python engine on 127.0.0.1:4789 and test /health proxy */
    let engineOk = false;
    for (let i = 0; i < 20; i++) {
      const hRes = await fetch(`${base}/health`);
      if (hRes.status === 200) {
        const hJson = await hRes.json();
        if (hJson.status === 'ok' && hJson.ffmpeg) {
          engineOk = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(engineOk, true, 'FFmpeg engine /health proxy should respond with status: ok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (typeof stopPythonEngine === 'function') stopPythonEngine();
  }
});
