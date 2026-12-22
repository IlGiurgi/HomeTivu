#!/usr/bin/env node
/*
 * Test E2E dei bug trovati nel controllo generale del 2026-12-22: ogni passo riproduce il caso che prima falliva.
 *
 *   node tests/e2e/regressions.js
 */
/* global Remote, FavSync */
'use strict';

var assert = require('assert');
var chromium = require('playwright').chromium;
var server = require('../../dev/mock-server.js');

/* Eseguiti nella pagina prima degli script dell'app. */
function installTv(config) {
  localStorage.setItem('xtreamtv.account', JSON.stringify(config.account));
  if (config.home) localStorage.setItem('xtreamtv.home', JSON.stringify(config.home));
  localStorage.setItem('xtreamtv.settings', JSON.stringify({ startSection: 'live', resumeLastChannel: false }));
  var fake = {
    state: 'NONE', failAll: false, opens: [], closes: [],
    open: function (url) { fake.state = 'IDLE'; fake.opens.push({ at: Date.now(), url: url }); },
    close: function () { fake.state = 'NONE'; fake.closes.push(Date.now()); },
    prepareAsync: function (ok, fail) {
      setTimeout(function () { if (fake.failAll) fail('PLAYER_ERROR_CONNECTION_FAILED'); else ok(); }, 10);
    },
    setDisplayRect: function () {}, setDisplayMethod: function () {}, setListener: function () {},
    play: function () { fake.state = 'PLAYING'; }, pause: function () {}, stop: function () { fake.state = 'IDLE'; },
    seekTo: function () {}, getState: function () { return fake.state; }, getDuration: function () { return 0; },
    getCurrentTime: function () { return 0; }, suspend: function () {}, restore: function () {}
  };
  window.webapis = { avplay: fake };
  window.fakeAvplay = fake;
}

function installPhone(config) {
  localStorage.setItem('xtreamtv.account', JSON.stringify(config.account));
  localStorage.setItem('xtreamtv.home', JSON.stringify(config.home));
  window.plays = [];
  var plugins = {
    NativePlayer: { play: function (options) { window.plays.push(options.items[options.index].url); return new Promise(function () {}); } },
    ServerTrust: { setAllowedHost: function () { return Promise.resolve(); } },
    App: { addListener: function () {}, exitApp: function () {} }
  };
  window.Capacitor = {
    isNativePlatform: function () { return true; },
    registerPlugin: function (name) { return plugins[name]; }
  };
}

async function main() {
  await new Promise(function (resolve) { server.listen(0, resolve); });
  var base = 'http://localhost:' + server.address().port;
  var browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  var account = { server: base, username: 'demo', password: 'demo' };
  var home = { url: base, token: 'ha-test-token' };
  var errors = [];

  async function newPage(options, install, config) {
    var context = await browser.newContext(options);
    var page = await context.newPage();
    page.on('pageerror', function (err) { errors.push(err.message); });
    await page.addInitScript(install, config);
    return page;
  }
  async function openTv(withHome) {
    var page = await newPage({ viewport: { width: 1920, height: 1080 } }, installTv, { account: account, home: withHome ? home : null });
    await page.goto(base);
    await page.waitForSelector('#screen-browse.active .items .row');
    return page;
  }
  async function openChannel(page) {
    await page.evaluate(function () {
      return App.loadSection('live').then(function (data) { App.show('player', { playlist: data.items, index: 0 }); });
    });
    await page.waitForFunction(function () { return window.fakeAvplay.state === 'PLAYING'; });
  }
  async function step(name, fn) {
    await fn();
    console.log('ok -', name);
  }

  await step('Home Assistant rifiuta lo stato: niente raffica, e poi lo stato arriva', async function () {
    var page = await openTv(true);
    var tries = 0;
    var refuse = true;
    var accepted = 0;
    await page.route('**/api/states/sensor.hometivu_*', function (route) {
      tries++;
      if (refuse) return route.fulfill({ status: 401, body: '{}' });
      accepted++;
      return route.continue();
    });
    await openChannel(page);
    await page.waitForTimeout(3000);
    assert.ok(tries >= 1 && tries <= 5, 'richieste in 3 s: ' + tries);
    refuse = false;
    for (var i = 0; i < 120 && !accepted; i++) await page.waitForTimeout(100);
    assert.ok(accepted, 'lo stato deve arrivare quando Home Assistant torna');
    await page.context().close();
  });

  await step('canale che cade: una sola lettura di controllo, lontana da chiusure e riaperture', async function () {
    var page = await openTv(false);
    var probes = [];
    await page.route('**/live/**', function (route) {
      probes.push({ at: Date.now(), url: route.request().url() });
      return route.fulfill({ status: 200, body: 'x' });
    });
    await page.evaluate(function (server) {
      function url(id) { return server + '/live/demo/demo/' + id + '.ts'; }
      window.fakeAvplay.failAll = true;
      Player.play(url(1), 0, true);
      Player.setAlternates([2, 3].map(function (id) { return { url: url(id), label: 'riserva ' + id }; }));
    }, base);
    await page.waitForFunction(function () { return window.fakeAvplay.opens.length >= 4; }, null, { timeout: 30000 });
    var calls = await page.evaluate(function () { return { opens: window.fakeAvplay.opens, closes: window.fakeAvplay.closes }; });
    assert.strictEqual(probes.length, 1, 'letture: ' + probes.length);
    assert.ok(/\/1\.ts$/.test(probes[0].url), 'si legge lo stream caduto, non la riserva');
    var closedAt = Math.max.apply(null, calls.closes.filter(function (at) { return at <= probes[0].at; }));
    var reopenedAt = calls.opens.filter(function (o) { return o.at > probes[0].at; })[0].at;
    assert.ok(probes[0].at - closedAt >= 1400, 'pausa prima della lettura: ' + (probes[0].at - closedAt));
    assert.ok(reopenedAt - probes[0].at >= 1400, 'pausa dopo la lettura: ' + (reopenedAt - probes[0].at));
    await page.context().close();
  });

  await step('"Ferma TV" ferma anche il canale nel riquadro', async function () {
    var page = await openTv(true);
    await openChannel(page);
    await page.keyboard.press('Escape');
    await page.waitForFunction(function () { return MiniPlayer.active; });
    await page.evaluate(function () { Remote.handle({ target: '', action: 'stop' }); });
    assert.deepStrictEqual(await page.evaluate(function () {
      return { mini: MiniPlayer.active, url: Player.url, state: window.fakeAvplay.state };
    }), { mini: false, url: null, state: 'NONE' });
    await page.context().close();
  });

  await step('il timer di spegnimento sopravvive al cambio canale e si azzera uscendo', async function () {
    var page = await openTv(false);
    await openChannel(page);
    var after = await page.evaluate(function () {
      Sleep.cycle();
      App.handleAction('up');
      Sleep.check();
      return Sleep.remaining();
    });
    assert.strictEqual(after, 30);
    assert.strictEqual(await page.evaluate(function () {
      App.handleAction('stop');
      Sleep.check();
      return Sleep.remaining();
    }), 0);
    await page.context().close();
  });

  await step('telefono: doppio tocco su un canale, un solo lettore', async function () {
    var page = await newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true }, installPhone, { account: account, home: home });
    await page.route('**/api/states', async function (route) {
      await new Promise(function (resolve) { setTimeout(resolve, 400); });
      await route.continue();
    });
    await page.goto(base);
    await page.waitForSelector('.items .row');
    var row = page.locator('.items .row').first();
    await row.tap();
    await page.waitForTimeout(150);
    await row.tap();
    await page.waitForFunction(function () { return window.plays.length > 0; });
    await page.waitForTimeout(800);
    assert.strictEqual(await page.evaluate(function () { return window.plays.length; }), 1);
    await page.context().close();
  });

  await step('preferiti sincronizzati anche dopo un accesso manuale', async function () {
    var page = await newPage({ viewport: { width: 1280, height: 720 } }, function (saved) {
      localStorage.setItem('xtreamtv.home', JSON.stringify(saved));
    }, home);
    await page.goto(base);
    await page.fill('#login-server', base);
    await page.fill('#login-username', 'demo');
    await page.fill('#login-password', 'demo');
    await page.click('#login-submit');
    await page.waitForSelector('#screen-browse.active .items .row');
    await page.waitForFunction(function () { return /^ok/.test(FavSync.status); }, null, { timeout: 5000 });
    await page.context().close();
  });

  assert.deepStrictEqual(errors, [], 'errori JavaScript');
  await browser.close();
  server.close();
  console.log('Tutti i test di regressione superati');
  process.exit(0);
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
