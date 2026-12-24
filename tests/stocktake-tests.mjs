import { chromium } from 'playwright';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

const PORT = 8765;
const BASE = `http://127.0.0.1:${PORT}`;
const FOLDER = '/Grokbot/Chief of Staff/Print Lab pics - Shopify ready';
const SKU = '01KT83FNVYN5ZEJH2S30KE022P';
const SKU2 = '01KSQ4'; // may not exist; tests look up a real second SKU if needed

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(BASE + '/index.html');
      if (res.ok) return;
    } catch (e) {}
    await sleep(150);
  }
  throw new Error('server not up');
}

function startServer(cwd) {
  return spawn('python3', ['-m', 'http.server', String(PORT)], { cwd, stdio: 'ignore' });
}

async function stopServer(proc) {
  if (!proc) return;
  proc.kill('SIGTERM');
  await sleep(300);
}

const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const TINY2_JPEG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB=';

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail || '' });
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (detail ? ' — ' + detail : ''));
}

async function mockStats(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('3dforge_dropbox_mock_ctrl_v1') || '{}'));
}
async function mockFiles(page) {
  return page.evaluate(() => Object.keys((JSON.parse(localStorage.getItem('3dforge_dropbox_mock_v1') || '{}').files) || {}));
}

async function seedLegacyFolder(page, entries) {
  await page.evaluate(async ({ folder, entries }) => {
    const mock = window.DropboxStocktake.MockDropbox;
    await mock.ensureFolder(folder);
    for (const entry of entries) {
      const bin = Uint8Array.from(atob(entry.b64), (c) => c.charCodeAt(0));
      await mock.seedFile(folder + '/' + entry.name, bin);
    }
    const ctrl = JSON.parse(localStorage.getItem('3dforge_dropbox_mock_ctrl_v1') || '{}');
    ctrl.uploads = 0; ctrl.moves = 0; ctrl.deletes = 0;
    localStorage.setItem('3dforge_dropbox_mock_ctrl_v1', JSON.stringify(ctrl));
  }, { folder: FOLDER, entries });
}

async function seedPhonePhotos(page, sku, items) {
  await page.evaluate(async ({ sku, items }) => {
    const photos = items.map((item, idx) => ({
      id: item.id,
      dataUrl: 'data:image/jpeg;base64,' + item.b64,
      addedAt: Date.now() + idx,
      origName: item.name
    }));
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('3dForgeStockTakeDB');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('photos', 'readwrite');
        tx.objectStore('photos').put({ sku, items: photos });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, { sku, items });
}

async function main() {
  let server = startServer('/tmp/old-stocktake');
  await waitForServer();

  const browser = await chromium.launch({
    executablePath: '/usr/bin/google-chrome',
    args: ['--no-sandbox']
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true
  });
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log('PAGEERROR', err.message));
  page.on('dialog', (d) => d.accept());

  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async (jpegB64) => {
    localStorage.clear();
    localStorage.setItem('3dforge_qty_overrides_v1', JSON.stringify({ '01KT83FNVYN5ZEJH2S30KE022P': 7 }));
    localStorage.setItem('3dforge_discrepancies_v1', JSON.stringify({
      'gid://shopify/Product/9722042712307': { flagged: true, note: 'Box count mismatch', flaggedAt: '2026-12-20T00:00:00.000Z' }
    }));
    const dataUrl = 'data:image/jpeg;base64,' + jpegB64;
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('3dForgeStockTakeDB', 1);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'sku' });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('photos', 'readwrite');
        tx.objectStore('photos').put({
          sku: '01KT83FNVYN5ZEJH2S30KE022P',
          items: [{ id: 'legacyphoto1', dataUrl, addedAt: Date.now(), origName: 'old.jpg' }]
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, TINY_JPEG_B64);

  await stopServer(server);
  server = startServer('/workspace');
  await waitForServer();

  await page.goto(BASE + '/index.html?mockDropbox=1', { waitUntil: 'networkidle' });
  await page.waitForSelector('#productList .product-item');
  const migrated = await page.evaluate(async () => {
    const qty = JSON.parse(localStorage.getItem('3dforge_qty_overrides_v1') || '{}');
    const flags = JSON.parse(localStorage.getItem('3dforge_discrepancies_v1') || '{}');
    const photos = await new Promise((resolve) => {
      const req = indexedDB.open('3dForgeStockTakeDB');
      req.onsuccess = () => {
        const tx = req.result.transaction('photos', 'readonly');
        const g = tx.objectStore('photos').get('01KT83FNVYN5ZEJH2S30KE022P');
        g.onsuccess = () => resolve(g.result);
      };
    });
    return {
      qty: qty['01KT83FNVYN5ZEJH2S30KE022P'],
      flagged: !!(flags['gid://shopify/Product/9722042712307'] && flags['gid://shopify/Product/9722042712307'].flagged),
      photoCount: photos && photos.items ? photos.items.length : 0
    };
  });
  check('upgrade kept quantity, flag and photo', migrated.qty === 7 && migrated.flagged && migrated.photoCount === 1, JSON.stringify(migrated));

  await page.waitForTimeout(1200);
  let files = await mockFiles(page);
  check('empty folder uploads existing phone photo once', files.some((f) => f.includes(SKU + '__01__legacyphoto1.jpg')), files.join(','));

  await page.evaluate(() => enqueueExistingPhotos());
  await page.waitForTimeout(600);
  files = await mockFiles(page);
  check('repeat upload did not duplicate', files.filter((f) => f.endsWith('.jpg')).length === 1, files.join(','));

  await context.setOffline(true);
  const filePath = '/tmp/tiny2.jpg';
  fs.writeFileSync(filePath, Buffer.from(TINY2_JPEG_B64, 'base64'));
  await page.evaluate(() => { showListView(); });
  await page.fill('#searchInput', SKU);
  await page.click('.product-item');
  await page.locator('input[type=file]').nth(1).setInputFiles(filePath);
  await page.waitForTimeout(700);
  const offlinePhotos = await page.locator('.photo-thumb-card').count();
  check('offline photo stayed on phone', offlinePhotos >= 2, 'photos=' + offlinePhotos);
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(1200);
  files = await mockFiles(page);
  check('reconnect uploaded queued photo', files.filter((f) => f.includes(SKU)).length >= 2, files.join(','));

  await page.evaluate(() => openAddProductScreen());
  await page.waitForSelector('#addBrand');
  await page.fill('#addBrand', 'Polymaker');
  await page.selectOption('#addMaterial', 'PLA');
  await page.fill('#addColour', 'Galaxy Black');
  await page.fill('#addWeight', '1kg');
  await page.click('#saveAndColourBtn');
  await page.waitForFunction(() => document.getElementById('addColour') && document.getElementById('addColour').value === '');
  await page.fill('#addColour', 'Ivory White');
  await page.click('#saveAndColourBtn');
  await page.waitForFunction(() => document.getElementById('addColour') && document.getElementById('addColour').value === '');
  await page.fill('#addColour', 'Sakura Pink');
  await page.click('#saveProductBtn');
  await page.waitForSelector('#detailPane.active');
  const added = await page.evaluate(async () => {
    return new Promise((resolve) => {
      const req = indexedDB.open('3dForgeStockTakeDB');
      req.onsuccess = () => {
        const g = req.result.transaction('customProducts', 'readonly').objectStore('customProducts').getAll();
        g.onsuccess = () => resolve(g.result || []);
      };
    });
  });
  check('added three PLA colours with temporary SKUs and blank prices', added.length === 1 && added[0].variants.length === 3 && added[0].variants.every((v) => String(v.sku).startsWith('TEMP-3DF-') && !v.price));

  await page.evaluate(() => showListView());
  await page.fill('#searchInput', 'Sakura Pink');
  check('added colour appears in search', await page.locator('.product-item').count() >= 1);

  await page.evaluate(() => openExportModal());
  const [addedCsv] = await Promise.all([page.waitForEvent('download'), page.click('text=Added products draft CSV')]);
  await addedCsv.saveAs('/tmp/added.csv');
  const addedText = fs.readFileSync('/tmp/added.csv', 'utf8');
  check('draft CSV is Shopify draft import', addedText.includes('URL handle') && addedText.includes('draft') && addedText.includes('false') && (addedText.match(/TEMP-3DF-/g) || []).length >= 3);

  const [invCsv] = await Promise.all([page.waitForEvent('download'), page.click('text=Inventory CSV')]);
  await invCsv.saveAs('/tmp/inv.csv');
  const invText = fs.readFileSync('/tmp/inv.csv', 'utf8');
  check('inventory export still has existing SKU qty', invText.includes(SKU) && invText.includes(',7,'));

  const recovered = await page.evaluate(() => decodeSkuFromFilename('01KT83FNVYN5ZEJH2S30KE022P__01__legacyphoto1.jpg'));
  check('SKU recoverable from new filename', recovered === SKU);

  // Fresh context for legacy adoption tests
  const context2 = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page2 = await context2.newPage();
  page2.on('pageerror', (err) => console.log('PAGEERROR2', err.message));
  page2.on('dialog', (d) => d.accept());
  await page2.goto(BASE + '/index.html?mockDropbox=1', { waitUntil: 'networkidle' });
  await page2.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('3dforge_use_mock_dropbox', '1');
    window.DropboxStocktake.MockDropbox.reset();
  });

  await page2.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('3dForgeStockTakeDB');
      req.onsuccess = () => {
        const tx = req.result.transaction('customProducts', 'readwrite');
        tx.objectStore('customProducts').put({
          id: 'custom-sku-suffix',
          custom: true,
          title: 'Suffix SKU',
          handle: 'suffix-sku',
          status: 'DRAFT',
          vendor: 'Test',
          variants: [{ id: 'v1', sku: 'ABC_1', title: 'One', inventoryQuantity: 0, price: '', selectedOptions: [] }]
        });
        tx.objectStore('customProducts').put({
          id: 'custom-sku-base',
          custom: true,
          title: 'Base SKU',
          handle: 'base-sku',
          status: 'DRAFT',
          vendor: 'Test',
          variants: [{ id: 'v2', sku: 'ABC', title: 'Base', inventoryQuantity: 0, price: '', selectedOptions: [] }]
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      };
    });
  });
  await page2.reload({ waitUntil: 'networkidle' });
  const skuMatch = await page2.evaluate((SKU) => {
    return {
      single: fileMatchesSku(SKU + '.jpg', SKU),
      numbered: fileMatchesSku(SKU + '_1.jpg', SKU),
      other: fileMatchesSku('Maku-Mayku-Formbox2.webp', SKU),
      suffixSkuExact: fileMatchesSku('ABC_1.jpg', 'ABC_1'),
      suffixNotMisread: fileMatchesSku('ABC_1.jpg', 'ABC')
    };
  }, SKU);
  check('legacy names match known SKUs without misreading SKU_digits', skuMatch.single && skuMatch.numbered && !skuMatch.other && skuMatch.suffixSkuExact && !skuMatch.suffixNotMisread, JSON.stringify(skuMatch));

  await seedPhonePhotos(page2, SKU, [
    { id: 'leg1', b64: TINY_JPEG_B64, name: 'a.jpg' },
    { id: 'leg2', b64: TINY2_JPEG_B64, name: 'b.jpg' }
  ]);
  await seedLegacyFolder(page2, [
    { name: SKU + '_1.jpg', b64: TINY_JPEG_B64 },
    { name: SKU + '_2.jpg', b64: TINY2_JPEG_B64 },
    { name: 'Maku-Mayku-Formbox2.webp', b64: TINY_JPEG_B64 }
  ]);
  await page2.reload({ waitUntil: 'networkidle' });
  await page2.waitForTimeout(1500);
  let stats = await mockStats(page2);
  files = await mockFiles(page2);
  check('legacy folder adopted with 0 uploads, 0 renames, 0 deletes', stats.uploads === 0 && stats.moves === 0 && stats.deletes === 0, JSON.stringify(stats));
  check('legacy names left unchanged', files.includes(FOLDER + '/' + SKU + '_1.jpg') && files.includes(FOLDER + '/' + SKU + '_2.jpg') && files.includes(FOLDER + '/Maku-Mayku-Formbox2.webp') && !files.some((f) => f.includes('__')), files.join(','));

  await page2.reload({ waitUntil: 'networkidle' });
  await page2.waitForTimeout(1200);
  stats = await mockStats(page2);
  files = await mockFiles(page2);
  check('reload still 0 uploads/renames/deletes', stats.uploads === 0 && stats.moves === 0 && stats.deletes === 0 && files.includes(FOLDER + '/' + SKU + '_1.jpg'), JSON.stringify({ stats, files }));

  await page2.evaluate(() => { showListView(); });
  await page2.fill('#searchInput', SKU);
  await page2.click('.product-item');
  fs.writeFileSync('/tmp/tiny3.jpg', Buffer.from(TINY_JPEG_B64.replace('PxA=', 'PxC='), 'base64'));
  // use a distinct third jpeg by appending a comment-like unique payload via canvas in page
  await page2.evaluate(async (sku) => {
    const canvas = document.createElement('canvas');
    canvas.width = 2; canvas.height = 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 2, 2);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    const file = new File([blob], 'new.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    await handleFilesSelected(sku, dt.files);
  }, SKU);
  await page2.waitForTimeout(1200);
  stats = await mockStats(page2);
  files = await mockFiles(page2);
  const newUploads = files.filter((f) => f.includes(SKU + '__'));
  check('new photo for adopted SKU uploads exactly once in new name format', stats.uploads === 1 && newUploads.length === 1 && /__03__/.test(newUploads[0]), JSON.stringify({ stats, newUploads }));
  check('legacy files still present after new upload', files.includes(FOLDER + '/' + SKU + '_1.jpg') && files.includes(FOLDER + '/' + SKU + '_2.jpg'));

  await page2.evaluate((sku) => removePhoto(sku, 0), SKU);
  await page2.waitForTimeout(800);
  stats = await mockStats(page2);
  files = await mockFiles(page2);
  check('deleting adopted photo leaves legacy Dropbox file', files.includes(FOLDER + '/' + SKU + '_1.jpg') && stats.deletes === 0, JSON.stringify({ stats, files }));

  await page2.evaluate(() => {
    window.DropboxStocktake.MockDropbox.setFailList('Dropbox HTTP 429', 1200);
  });
  const beforeFailUploads = (await mockStats(page2)).uploads;
  await page2.evaluate(async (sku) => {
    const canvas = document.createElement('canvas');
    canvas.width = 3; canvas.height = 3;
    canvas.getContext('2d').fillRect(0, 0, 3, 3);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    const file = new File([blob], 'fail.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    await handleFilesSelected(sku, dt.files);
  }, SKU);
  await page2.waitForTimeout(800);
  stats = await mockStats(page2);
  await page2.evaluate(() => openUploadScreen());
  const summary = await page2.locator('#uploadSummary').textContent();
  check('failed listing uploads nothing and shows error', stats.uploads === beforeFailUploads && /429|Last error/i.test(summary), JSON.stringify({ stats, summary }));

  await page2.evaluate(() => window.DropboxStocktake.MockDropbox.clearFailList());
  await page2.waitForTimeout(1500);
  await page2.evaluate(() => retryUploads());
  await page2.waitForTimeout(1000);
  stats = await mockStats(page2);
  check('listing recovery uploads the waiting photo', stats.uploads === beforeFailUploads + 1, JSON.stringify(stats));

  // Real Dropbox request shape via intercepted network, no login
  const context3 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page3 = await context3.newPage();
  const captured = [];
  await page3.route('https://api.dropboxapi.com/**', async (route) => {
    const req = route.request();
    captured.push({
      url: req.url(),
      method: req.method(),
      headers: req.headers(),
      body: req.postData()
    });
    const url = req.url();
    if (url.includes('/oauth2/token')) {
      const body = req.postData() || '';
      if (body.includes('grant_type=refresh_token')) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ access_token: 'refreshed-token', expires_in: 14400, token_type: 'bearer' }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ access_token: 'access-token', refresh_token: 'refresh-token', expires_in: 1, token_type: 'bearer' }) });
    }
    if (url.includes('/files/get_metadata')) {
      return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error_summary: 'path/not_found/', error: { '.tag': 'path', path: { '.tag': 'not_found' } } }) });
    }
    if (url.includes('/files/create_folder_v2')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ metadata: { '.tag': 'folder', name: 'x' } }) });
    }
    if (url.includes('/files/list_folder')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ entries: [], has_more: false, cursor: 'c' }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page3.route('https://content.dropboxapi.com/**', async (route) => {
    const req = route.request();
    captured.push({ url: req.url(), method: req.method(), headers: req.headers(), body: req.postData() });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ name: 'x.jpg', path_display: FOLDER + '/x.jpg', content_hash: 'abc', size: 1, rev: '1' }) });
  });
  await page3.route('https://www.dropbox.com/oauth2/authorize**', async (route) => {
    captured.push({ url: route.request().url(), method: 'GET', headers: {}, body: '' });
    return route.fulfill({ status: 200, contentType: 'text/html', body: 'auth intercepted' });
  });

  await page3.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  await page3.evaluate(() => {
    localStorage.setItem('3dforge_settings_v1', JSON.stringify({ folderPath: '/Grokbot/Chief of Staff/Print Lab pics - Shopify ready', appKey: 'test-app-key' }));
    localStorage.setItem('3dforge_dropbox_auth_v1', JSON.stringify({
      access_token: 'expired-token',
      refresh_token: 'refresh-token',
      expires_at: Date.now() - 1000
    }));
  });
  await page3.reload({ waitUntil: 'networkidle' });
  await page3.waitForTimeout(800);

  const rpc = captured.find((c) => c.url.includes('/2/files/list_folder') || c.url.includes('/2/files/get_metadata'));
  check('RPC uses Authorization header and keeps token out of URL', !!(rpc && rpc.headers.authorization === 'Bearer refreshed-token' && !/authorization=|access_token|expired-token|refreshed-token/.test(rpc.url)), JSON.stringify(rpc && { url: rpc.url, auth: rpc.headers.authorization, ctype: rpc.headers['content-type'] }));
  check('RPC sends JSON body', !!(rpc && (rpc.headers['content-type'] || '').includes('application/json') && rpc.body && rpc.body.includes('path')), rpc && rpc.body);
  const refresh = captured.find((c) => c.url.includes('/oauth2/token') && (c.body || '').includes('refresh_token'));
  check('refresh uses client_id and no app secret', !!(refresh && refresh.body.includes('client_id=test-app-key') && !refresh.body.includes('client_secret')), refresh && refresh.body);

  await page3.evaluate(() => {
    localStorage.setItem('3dforge_settings_v1', JSON.stringify({ folderPath: '/Grokbot/Chief of Staff/Print Lab pics - Shopify ready', appKey: 'test-app-key' }));
  });
  const authNav = page3.waitForRequest((req) => req.url().startsWith('https://www.dropbox.com/oauth2/authorize'));
  await page3.evaluate(() => DropboxStocktake.startPkce('test-app-key', location.origin + location.pathname));
  const authReq = await authNav;
  const authUrl = new URL(authReq.url());
  check('PKCE requests offline access and no secret', authUrl.searchParams.get('token_access_type') === 'offline' && authUrl.searchParams.get('code_challenge_method') === 'S256' && !authUrl.searchParams.get('client_secret'), authReq.url());

  // ensureFolder must not create on non-not_found errors
  const context4 = await browser.newContext();
  const page4 = await context4.newPage();
  let created = 0;
  await page4.route('https://api.dropboxapi.com/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/files/get_metadata')) {
      return route.fulfill({ status: 429, headers: { 'Retry-After': '2' }, contentType: 'application/json', body: JSON.stringify({ error_summary: 'too_many_requests/' }) });
    }
    if (url.includes('/files/create_folder_v2')) created++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page4.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  const createdOn429 = await page4.evaluate(async () => {
    const client = window.DropboxStocktake.createRealClient(async () => 'token');
    try { await client.ensureFolder('/Grokbot/Chief of Staff/Print Lab pics - Shopify ready'); return 'created-or-ok'; }
    catch (e) { return e.status + ':' + e.message; }
  });
  check('ensureFolder does not create folders on non-not_found errors', created === 0 && String(createdOn429).startsWith('429'), JSON.stringify({ created, createdOn429 }));

  await browser.close();
  await stopServer(server);

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  if (failed.length) {
    failed.forEach((f) => console.log('FAILED', f.name, f.detail));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
