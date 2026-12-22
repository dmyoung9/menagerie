const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { chromium } = createRequire(resolve('frontend/package.json'))('playwright');
const [port, kind, id] = process.argv.slice(2);
const origin = `http://127.0.0.1:${port}`;

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const outside = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      outside.push(new URL(route.request().url()).protocol);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(origin + (kind === 'deployment' ? `/#/deployments/${id}` : '/#/overview'));
    let button;
    if (kind === 'deployment') {
      await page.getByRole('button', { name: 'Unload', exact: true }).click();
      button = page.getByRole('dialog').getByRole('button', {
        name: 'Cancel requests and unload', exact: true
      });
    } else {
      button = page.getByLabel('Operations running').getByRole('button', {
        name: 'Cancel', exact: true
      });
    }
    await button.click({ trial: true });
    let clock;
    for (let i = 0; i < 8; i++) {
      const before = Date.now();
      const browserNow = await page.evaluate(() => performance.timeOrigin + performance.now());
      const after = Date.now();
      const sample = { offset: (before + after) / 2 - browserNow, uncertainty: (after - before) / 2 + 1 };
      if (!clock || sample.uncertainty < clock.uncertainty) clock = sample;
    }
    await button.evaluate((element, kind) => {
      const visible = e => {
        if (!e?.isConnected || !e.getClientRects().length) return false;
        const css = getComputedStyle(e);
        return css.visibility === 'visible' && css.display !== 'none' && css.opacity !== '0';
      };
      const opacity = getComputedStyle(element).opacity;
      window.stopSample = null;
      element.addEventListener('click', event => {
        const input = event.timeStamp;
        const dialog = element.closest('[role="dialog"]');
        requestAnimationFrame(function observe(frame) {
          if (performance.now() - input > 2000) return;
          const feedback = kind === 'download'
            ? visible(element) && element.textContent.includes('Cancelling')
            : (visible(element) && element.disabled && getComputedStyle(element).opacity !== opacity)
              || (Boolean(dialog) && !visible(dialog));
          if (!feedback) return requestAnimationFrame(observe);
          const observed = performance.now();
          requestAnimationFrame(() => {
            window.stopSample = { inputEpoch: performance.timeOrigin + input,
              feedback: observed - input, nextFrame: performance.now() - input,
              frameStamp: frame - input, trusted: event.isTrusted };
          });
        });
      }, { capture: true, once: true });
    }, kind);
    const endpoint = kind === 'deployment'
      ? `/api/serving-deployments/${id}/stop` : `/api/downloads/${id}/stop`;
    const responsePromise = page.waitForResponse(res =>
      new URL(res.url()).pathname === endpoint && res.request().method() === 'POST');
    await button.click();
    const response = await responsePromise;
    if (response.status() !== 200) throw new Error(`Stop POST HTTP ${response.status()}`);
    await page.waitForFunction(() => window.stopSample !== null, null, { timeout: 3000 });
    const sample = await page.evaluate(() => window.stopSample);
    if (!sample.trusted || outside.length) throw new Error('Unexpected browser input or egress');
    console.log(JSON.stringify({ ...sample,
      inputEpoch: sample.inputEpoch + clock.offset, uncertainty: clock.uncertainty,
      chromium: browser.version()
    }));
    await context.close();
  } finally {
    await browser.close();
  }
})().catch(err => {
  console.error(err.message.split('\n')[0]);
  process.exitCode = 1;
});
