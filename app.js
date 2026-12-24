/* 3d Forge stock-take app: catalogue, local stocktake state, Dropbox photo queue, added products. */
(function () {
  const CATALOGUE = window.CATALOGUE_PRODUCTS || [];
  const DB_NAME = '3dForgeStockTakeDB';
  const DB_VERSION = 2;
  const QTY_KEY = '3dforge_qty_overrides_v1';
  const DISCREPANCY_KEY = '3dforge_discrepancies_v1';
  const SETTINGS_KEY = '3dforge_settings_v1';
  const AUTH_KEY = '3dforge_dropbox_auth_v1';
  const DEFAULT_FOLDER = '/Grokbot/Chief of Staff/Print Lab pics - Shopify ready';
  const MATERIALS = ['PLA', 'PLA+', 'PETG', 'ABS', 'ASA', 'TPU', 'Nylon', 'PC', 'PVA', 'Other'];

  let db = null;
  let qtyOverrides = {};
  let photosBySku = {};
  let discrepancies = {};
  let customProducts = [];
  let uploadState = {};
  let ownedFiles = {};
  let pendingOps = [];
  let settings = { folderPath: DEFAULT_FOLDER, appKey: '', mockDropbox: false };
  let auth = null;
  let dropboxClient = null;
  let currentFilter = 'all';
  let searchQuery = '';
  let selectedProductId = CATALOGUE.length ? CATALOGUE[0].id : null;
  let viewMode = 'list';
  let uploadLoopRunning = false;
  let addFormState = emptyAddForm();
  let editingProductId = null;
  let lastQueueError = '';
  let retryAfterUntil = 0;

  function emptyAddForm() {
    return {
      brand: '',
      material: 'PLA',
      colour: '',
      weight: '',
      diameter: '',
      sku: '',
      barcode: '',
      price: '',
      quantity: '',
      keepShared: true
    };
  }

  function allProducts() {
    return CATALOGUE.concat(customProducts);
  }

  function isCustomProduct(product) {
    return !!(product && product.custom);
  }

  function skuAttr(sku) {
    return String(sku).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'sku' });
        if (!d.objectStoreNames.contains('customProducts')) d.createObjectStore('customProducts', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('uploadState')) d.createObjectStore('uploadState', { keyPath: 'photoId' });
        if (!d.objectStoreNames.contains('ownedFiles')) d.createObjectStore('ownedFiles', { keyPath: 'path' });
        if (!d.objectStoreNames.contains('pendingOps')) d.createObjectStore('pendingOps', { keyPath: 'id' });
      };
      req.onsuccess = (e) => { db = e.target.result; resolve(db); };
      req.onerror = (e) => reject(e);
    });
  }

  function idbGetAll(storeName) {
    return new Promise((resolve) => {
      if (!db || !db.objectStoreNames.contains(storeName)) return resolve([]);
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  }

  function idbPut(storeName, value) {
    return new Promise((resolve) => {
      if (!db) return resolve();
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  function idbDelete(storeName, key) {
    return new Promise((resolve) => {
      if (!db) return resolve();
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  function idbClear(storeName) {
    return new Promise((resolve) => {
      if (!db || !db.objectStoreNames.contains(storeName)) return resolve();
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (raw) settings = Object.assign(settings, JSON.parse(raw));
    } catch (e) {}
    if (!settings.folderPath) settings.folderPath = DEFAULT_FOLDER;
    const params = new URLSearchParams(location.search);
    if (params.get('mockDropbox') === '1' || localStorage.getItem('3dforge_use_mock_dropbox') === '1') {
      settings.mockDropbox = true;
      localStorage.setItem('3dforge_use_mock_dropbox', '1');
    }
  }

  function saveSettingsLocal() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      folderPath: settings.folderPath,
      appKey: settings.appKey
    }));
  }

  function loadAuth() {
    try {
      const raw = localStorage.getItem(AUTH_KEY);
      auth = raw ? JSON.parse(raw) : null;
    } catch (e) { auth = null; }
  }

  function saveAuth() {
    if (auth) localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
    else localStorage.removeItem(AUTH_KEY);
  }

  function redirectUri() {
    return location.origin + location.pathname;
  }

  function normalizeFolder(path) {
    let p = String(path || '').trim() || DEFAULT_FOLDER;
    if (!p.startsWith('/')) p = '/' + p;
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    return p;
  }

  async function loadSavedState() {
    try {
      const savedQty = localStorage.getItem(QTY_KEY);
      if (savedQty) qtyOverrides = JSON.parse(savedQty) || {};
    } catch (e) {}
    try {
      const savedDisc = localStorage.getItem(DISCREPANCY_KEY);
      if (savedDisc) {
        const parsed = JSON.parse(savedDisc);
        discrepancies = (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      }
    } catch (e) {}

    await openDB();
    const photoRows = await idbGetAll('photos');
    let photosMigrated = false;
    photoRows.forEach((r) => {
      if (r.sku && Array.isArray(r.items) && r.items.length) {
        r.items.forEach((item) => {
          if (!item.id) {
            item.id = makePhotoId();
            photosMigrated = true;
          }
        });
        photosBySku[r.sku] = r.items;
      }
    });
    if (photosMigrated) {
      for (const sku of Object.keys(photosBySku)) await savePhotosForSku(sku);
    }

    customProducts = await idbGetAll('customProducts');
    const uploadRows = await idbGetAll('uploadState');
    uploadRows.forEach((row) => { uploadState[row.photoId] = row; });
    const ownedRows = await idbGetAll('ownedFiles');
    ownedRows.forEach((row) => { ownedFiles[row.path] = row; });
    pendingOps = await idbGetAll('pendingOps');
  }

  function saveQtyState() {
    try { localStorage.setItem(QTY_KEY, JSON.stringify(qtyOverrides)); } catch (e) {}
  }
  function saveDiscrepancyState() {
    try { localStorage.setItem(DISCREPANCY_KEY, JSON.stringify(discrepancies)); } catch (e) {}
  }

  async function savePhotosForSku(sku) {
    const items = photosBySku[sku] || [];
    if (!items.length) await idbDelete('photos', sku);
    else await idbPut('photos', { sku, items });
  }

  async function saveCustomProducts() {
    await idbClear('customProducts');
    for (const p of customProducts) await idbPut('customProducts', p);
  }

  async function saveUploadRow(row) {
    uploadState[row.photoId] = row;
    await idbPut('uploadState', row);
  }

  async function saveOwnedFile(row) {
    ownedFiles[row.path] = row;
    await idbPut('ownedFiles', row);
  }

  async function deleteOwnedFile(path) {
    delete ownedFiles[path];
    await idbDelete('ownedFiles', path);
  }

  async function savePendingOp(op) {
    pendingOps = pendingOps.filter((x) => x.id !== op.id).concat([op]);
    await idbPut('pendingOps', op);
  }

  async function deletePendingOp(id) {
    pendingOps = pendingOps.filter((x) => x.id !== id);
    await idbDelete('pendingOps', id);
  }

  function makePhotoId() {
    return 'ph' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function makeTempSku() {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    return 'TEMP-3DF-' + stamp + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  }

  function encodeSkuForFilename(sku) {
    return String(sku || 'UNKNOWN_SKU').replace(/[^A-Za-z0-9.-]/g, (ch) =>
      '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
    );
  }

  function decodeSkuFromFilename(filename) {
    const base = String(filename || '').replace(/\.jpg$/i, '');
    const skuPart = base.split('__')[0] || '';
    return skuPart.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  function legacyCleanSku(sku) {
    return String(sku || 'UNKNOWN_SKU').replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function knownSkus() {
    const skus = [];
    allProducts().forEach((p) => (p.variants || []).forEach((v) => { if (v.sku) skus.push(v.sku); }));
    Object.keys(photosBySku).forEach((sku) => { if (sku && !skus.includes(sku)) skus.push(sku); });
    return skus;
  }

  function isNewFormatFilename(filename) {
    return String(filename || '').includes('__');
  }

  function fileMatchesSku(filename, sku) {
    const name = String(filename || '');
    if (isNewFormatFilename(name)) return decodeSkuFromFilename(name) === sku;
    const base = name.replace(/\.jpe?g$/i, '');
    const clean = legacyCleanSku(sku);
    if (base === clean) return true;
    if (!new RegExp('^' + escapeRegExp(clean) + '_\\d+$').test(base)) return false;
    const claimedByOtherSku = knownSkus().some((other) => other !== sku && legacyCleanSku(other) === base);
    return !claimedByOtherSku;
  }

  function isLegacyFilenameForSku(filename, sku) {
    return !isNewFormatFilename(filename) && fileMatchesSku(filename, sku);
  }

  function encodePhotoId(id) {
    return String(id || 'unknown').replace(/[^A-Za-z0-9.-]/g, (ch) =>
      '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
    );
  }

  function getPhotoExportFilename(sku, index, totalForSku, photoId) {
    const nn = String(index + 1).padStart(2, '0');
    const id = encodePhotoId(photoId || 'legacy');
    return encodeSkuForFilename(sku) + '__' + nn + '__' + id + '.jpg';
  }

  function photoFilenameFor(sku, index) {
    const arr = photosBySku[sku] || [];
    const item = arr[index];
    return getPhotoExportFilename(sku, index, arr.length, item && item.id);
  }

  function dataUrlToUint8Array(dataUrl) {
    const base64 = dataUrl.split(',')[1];
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function isProductFlagged(product) {
    const id = typeof product === 'string' ? product : (product && product.id);
    const entry = discrepancies[id];
    return !!(entry && entry.flagged);
  }
  function getDiscrepancy(product) {
    const id = typeof product === 'string' ? product : (product && product.id);
    const entry = discrepancies[id];
    return (entry && entry.flagged) ? entry : null;
  }

  function flagDiscrepancy(productId) {
    const existing = discrepancies[productId];
    if (existing && existing.flagged) return;
    discrepancies[productId] = { flagged: true, note: (existing && existing.note) ? existing.note : '', flaggedAt: new Date().toISOString() };
    saveDiscrepancyState();
    refreshAll();
    showToast('Discrepancy flagged');
  }
  function unflagDiscrepancy(productId) {
    const entry = discrepancies[productId];
    const note = entry && entry.note ? String(entry.note).trim() : '';
    if (note && !confirm('Unflag this product and discard the discrepancy note?')) return;
    delete discrepancies[productId];
    saveDiscrepancyState();
    refreshAll();
    showToast('Discrepancy flag removed');
  }
  function updateDiscrepancyNote(productId, note) {
    const existing = discrepancies[productId];
    if (!existing || !existing.flagged) return;
    existing.note = note;
    saveDiscrepancyState();
  }

  function getVariantQty(variant) {
    if (Object.prototype.hasOwnProperty.call(qtyOverrides, variant.sku)) return qtyOverrides[variant.sku];
    return variant.inventoryQuantity;
  }
  function isVariantQtyEdited(variant) {
    return Object.prototype.hasOwnProperty.call(qtyOverrides, variant.sku) && qtyOverrides[variant.sku] !== variant.inventoryQuantity;
  }
  function isProductEdited(product) {
    return product.variants.some((v) => isVariantQtyEdited(v));
  }
  function getProductPhotoCount(product) {
    return product.variants.reduce((acc, v) => acc + ((photosBySku[v.sku] || []).length), 0);
  }
  function getProductTotalQty(product) {
    return product.variants.reduce((acc, v) => acc + getVariantQty(v), 0);
  }

  function showToast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(window._toastTimer);
    window._toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  function hideAllPanes() {
    document.getElementById('listPane').classList.add('hidden');
    document.getElementById('detailPane').classList.remove('active');
    document.getElementById('addProductPane').classList.remove('active');
    document.getElementById('uploadPane').classList.remove('active');
    document.getElementById('settingsPane').classList.remove('active');
  }

  function updateViewModeUI() {
    hideAllPanes();
    const topBackBtn = document.getElementById('topBackToListBtn');
    const bottomPrevBtn = document.getElementById('bottomPrevBtn');
    const bottomNextBtn = document.getElementById('bottomNextBtn');
    if (viewMode === 'detail') {
      document.getElementById('detailPane').classList.add('active');
      topBackBtn.style.display = 'flex';
      bottomPrevBtn.style.display = 'inline-flex';
      bottomNextBtn.style.display = 'inline-flex';
    } else if (viewMode === 'add') {
      document.getElementById('addProductPane').classList.add('active');
      topBackBtn.style.display = 'flex';
      bottomPrevBtn.style.display = 'none';
      bottomNextBtn.style.display = 'none';
    } else if (viewMode === 'uploads') {
      document.getElementById('uploadPane').classList.add('active');
      topBackBtn.style.display = 'flex';
      bottomPrevBtn.style.display = 'none';
      bottomNextBtn.style.display = 'none';
    } else if (viewMode === 'settings') {
      document.getElementById('settingsPane').classList.add('active');
      topBackBtn.style.display = 'flex';
      bottomPrevBtn.style.display = 'none';
      bottomNextBtn.style.display = 'none';
    } else {
      document.getElementById('listPane').classList.remove('hidden');
      topBackBtn.style.display = 'none';
      bottomPrevBtn.style.display = 'none';
      bottomNextBtn.style.display = 'none';
    }
    const searchWrap = document.querySelector('.search-input-wrap');
    const filterRow = document.querySelector('.filter-row');
    const showSearch = viewMode === 'list';
    if (searchWrap) searchWrap.style.display = showSearch ? 'flex' : 'none';
    if (filterRow) filterRow.style.display = showSearch ? 'flex' : 'none';
  }

  function showListView() {
    viewMode = 'list';
    updateViewModeUI();
    renderProductList();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function focusSearch() {
    showListView();
    const inp = document.getElementById('searchInput');
    if (inp) { inp.focus(); inp.select(); }
  }
  function clearSearch() {
    document.getElementById('searchInput').value = '';
    searchQuery = '';
    document.getElementById('clearSearchBtn').style.display = 'none';
    showListView();
  }

  function uploadCounts() {
    const counts = { uploaded: 0, waiting: 0, failed: 0, local: 0, total: 0 };
    Object.keys(photosBySku).forEach((sku) => {
      (photosBySku[sku] || []).forEach((ph) => {
        counts.total++;
        const st = (uploadState[ph.id] && uploadState[ph.id].status) || 'local';
        if (st === 'uploaded') counts.uploaded++;
        else if (st === 'failed') counts.failed++;
        else if (st === 'waiting' || st === 'uploading') counts.waiting++;
        else counts.local++;
      });
    });
    return counts;
  }

  function updateStats() {
    const products = allProducts();
    let editedVariantCount = 0, editedProductCount = 0, totalPhotoCount = 0, skusWithPhotosCount = 0;
    let productsWithPhotosCount = 0, flaggedProductCount = 0;
    products.forEach((p) => {
      if (isProductEdited(p)) editedProductCount++;
      if (isProductFlagged(p)) flaggedProductCount++;
      const pPhotos = getProductPhotoCount(p);
      if (pPhotos > 0) productsWithPhotosCount++;
      p.variants.forEach((v) => {
        if (isVariantQtyEdited(v)) editedVariantCount++;
        const arr = photosBySku[v.sku] || [];
        if (arr.length) { skusWithPhotosCount++; totalPhotoCount += arr.length; }
      });
    });
    document.getElementById('statEdited').textContent = '✏️ ' + editedVariantCount + ' Qty Updated';
    document.getElementById('statPhotos').textContent = '📷 ' + totalPhotoCount + ' Photos (' + skusWithPhotosCount + ' SKUs)';
    document.getElementById('statFlagged').textContent = '🚩 ' + flaggedProductCount + ' Flagged';
    const up = uploadCounts();
    const upEl = document.getElementById('statUploads');
    upEl.className = 'stat-pill uploads' + (up.failed ? ' failed' : (up.waiting || up.local ? ' waiting' : (up.uploaded ? ' ok' : '')));
    upEl.textContent = '☁️ ' + up.uploaded + ' uploaded · ' + (up.waiting + up.local) + ' waiting · ' + up.failed + ' failed';
    document.getElementById('tabAll').textContent = 'All (' + products.length + ')';
    document.getElementById('tabEdited').textContent = 'Edited Qty (' + editedProductCount + ')';
    document.getElementById('tabFlagged').textContent = 'Flagged (' + flaggedProductCount + ')';
    document.getElementById('tabPhotos').textContent = 'Has Photos (' + productsWithPhotosCount + ')';
    document.getElementById('tabNeedsPhotos').textContent = 'No Photos (' + (products.length - productsWithPhotosCount) + ')';
    document.getElementById('tabAdded').textContent = 'Added (' + customProducts.length + ')';
    document.getElementById('brandSubtitle').textContent = CATALOGUE.length + ' catalogue products • ' + customProducts.length + ' added • ' + products.reduce((n, p) => n + p.variants.length, 0) + ' SKUs';
    const mPhoto = document.getElementById('modalPhotoSummary');
    if (mPhoto) mPhoto.textContent = totalPhotoCount ? (up.uploaded + ' uploaded, ' + (up.waiting + up.local) + ' waiting, ' + up.failed + ' failed.') : 'No photos added yet.';
    const mQty = document.getElementById('modalQtySummary');
    if (mQty) mQty.textContent = editedVariantCount + ' variant quantity change(s) across ' + editedProductCount + ' product(s). ' + customProducts.length + ' added product(s).';
    const mFlag = document.getElementById('modalFlagSummary');
    if (mFlag) mFlag.textContent = flaggedProductCount ? (flaggedProductCount + ' product(s) flagged.') : 'No discrepancy flags yet.';
  }

  function productSearchBlob(p) {
    const bits = [p.title, p.handle, p.vendor, p.productType, p.description, p.material, p.diameter];
    p.variants.forEach((v) => {
      bits.push(v.sku, v.title, v.barcode, v.price);
      (v.selectedOptions || []).forEach((o) => bits.push(o.name, o.value));
    });
    return bits.filter(Boolean).join(' ').toLowerCase();
  }

  function getFilteredProducts() {
    const q = searchQuery.trim().toLowerCase();
    return allProducts().filter((p) => {
      if (currentFilter === 'edited' && !isProductEdited(p)) return false;
      if (currentFilter === 'flagged' && !isProductFlagged(p)) return false;
      if (currentFilter === 'photos' && getProductPhotoCount(p) === 0) return false;
      if (currentFilter === 'needs_photos' && getProductPhotoCount(p) > 0) return false;
      if (currentFilter === 'added' && !p.custom) return false;
      if (currentFilter === 'in_stock' && getProductTotalQty(p) <= 0) return false;
      if (currentFilter === 'zero_stock' && getProductTotalQty(p) !== 0) return false;
      if (!q) return true;
      return productSearchBlob(p).includes(q);
    });
  }

  function renderProductList() {
    const listEl = document.getElementById('productList');
    const filtered = getFilteredProducts();
    const countLbl = document.getElementById('listCountLabel');
    if (countLbl) countLbl.textContent = 'Showing ' + filtered.length + ' of ' + allProducts().length + ' products — tap any product to edit stock & add photos';
    if (!filtered.length) {
      listEl.innerHTML = '<div style="padding:30px 16px; text-align:center; color:var(--text-muted); font-size:14px; background:var(--bg-panel); border-radius:10px; border:1px solid var(--border);">No products match "<strong>' + escapeHtml(searchQuery) + '</strong>".<div style="margin-top:10px;"><button class="btn btn-primary btn-sm" onclick="clearSearch(); setFilter(\'all\');">Reset Search &amp; Filters</button></div></div>';
      return;
    }
    listEl.innerHTML = filtered.map((p, idx) => {
      const flagged = isProductFlagged(p);
      const photoCnt = getProductPhotoCount(p);
      const firstSku = p.variants[0] ? p.variants[0].sku : '';
      return '<div class="product-item ' + (p.id === selectedProductId ? 'selected ' : '') + (flagged ? 'flagged' : '') + '" onclick="selectProduct(\'' + skuAttr(p.id) + '\')">' +
        '<div class="product-item-top"><div class="product-item-title">' + (flagged ? '🚩 ' : '') + (idx + 1) + '. ' + escapeHtml(p.title) + '</div>' +
        '<span class="badge badge-qty">Qty: ' + getProductTotalQty(p) + '</span></div>' +
        '<div class="product-item-meta"><div><span class="sku-code">' + escapeHtml(firstSku) + (p.variants.length > 1 ? ' (+' + (p.variants.length - 1) + ' variants)' : '') + '</span></div>' +
        '<div class="badges">' +
        (p.custom ? '<span class="badge badge-custom">Added</span>' : '') +
        (p.variants.some((v) => v.skuTemporary) ? '<span class="badge badge-temp">Temp SKU</span>' : '') +
        (p.variants.length > 1 ? '<span class="badge badge-variants">' + p.variants.length + ' SKUs</span>' : '') +
        (flagged ? '<span class="badge badge-flagged">🚩 Flagged</span>' : '') +
        (isProductEdited(p) ? '<span class="badge badge-edited">✏️ Edited</span>' : '') +
        (photoCnt > 0 ? '<span class="badge badge-photo">📷 ' + photoCnt + '</span>' : '') +
        '<span class="badge" style="background:var(--accent); color:#0f172a;">Open →</span></div></div></div>';
    }).join('');
  }

  function selectProduct(productId) {
    selectedProductId = productId;
    viewMode = 'detail';
    updateViewModeUI();
    renderProductList();
    renderDetailPane();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function stepProduct(delta) {
    const filtered = getFilteredProducts();
    if (!filtered.length) return;
    const idx = filtered.findIndex((p) => p.id === selectedProductId);
    let nextIdx = idx + delta;
    if (nextIdx < 0) nextIdx = filtered.length - 1;
    if (nextIdx >= filtered.length) nextIdx = 0;
    selectProduct(filtered[nextIdx].id);
  }

  function photoStatusLabel(photoId) {
    const row = uploadState[photoId];
    if (!isDropboxReady()) return { cls: 'local', text: 'On phone' };
    if (!row) return { cls: 'waiting', text: 'Waiting' };
    if (row.status === 'uploaded') return { cls: 'uploaded', text: 'Uploaded' };
    if (row.status === 'failed') return { cls: 'failed', text: 'Failed' };
    if (row.status === 'uploading') return { cls: 'uploading', text: 'Uploading' };
    return { cls: 'waiting', text: 'Waiting' };
  }

  function renderDetailPane() {
    const headerEl = document.getElementById('detailHeader');
    const bodyEl = document.getElementById('detailBody');
    const product = allProducts().find((p) => p.id === selectedProductId);
    if (!product) {
      headerEl.innerHTML = '<div style="color:var(--text-muted)">Select a product from the list</div>';
      bodyEl.innerHTML = '';
      return;
    }
    const filtered = getFilteredProducts();
    const posIdx = filtered.findIndex((p) => p.id === product.id);
    headerEl.innerHTML =
      '<div class="detail-nav-row"><button class="btn btn-success" onclick="showListView()">📋 ← Back to Product List (' + filtered.length + ')</button>' +
      '<div class="detail-nav"><span style="font-size:12.5px; font-weight:700; color:var(--accent); margin-right:4px;">' + (posIdx >= 0 ? 'Item ' + (posIdx + 1) + ' of ' + filtered.length : '') + '</span>' +
      '<button class="btn btn-sm" onclick="stepProduct(-1)">← Prev</button><button class="btn btn-primary btn-sm" onclick="stepProduct(1)">Next →</button></div></div>' +
      '<div><h2 style="font-size:19px; font-weight:800; line-height:1.3;">' + escapeHtml(product.title) + '</h2>' +
      '<div style="font-size:12px; color:var(--text-muted); margin-top:4px;">Handle: <code>' + escapeHtml(product.handle) + '</code> • Vendor: <strong>' + escapeHtml(product.vendor || '—') + '</strong></div>' +
      (product.custom ? '<div class="export-btn-row"><button class="btn btn-sm" onclick="openEditProduct(\'' + skuAttr(product.id) + '\')">Edit added product</button><button class="btn btn-sm btn-danger" onclick="deleteCustomProduct(\'' + skuAttr(product.id) + '\')">Delete added product</button><button class="btn btn-sm btn-primary" onclick="addAnotherColour(\'' + skuAttr(product.id) + '\')">Add another colour</button></div>' : '') +
      '</div>';

    const variantsHtml = product.variants.map((v) => {
      const photos = photosBySku[v.sku] || [];
      const thumbsHtml = photos.map((ph, idx) => {
        const fname = photoFilenameFor(v.sku, idx);
        const st = photoStatusLabel(ph.id);
        return '<div class="photo-thumb-card"><img src="' + ph.dataUrl + '" alt="' + escapeHtml(fname) + '" onclick="openLightbox(\'' + skuAttr(v.sku) + '\', ' + idx + ')" />' +
          '<button class="photo-remove-btn" title="Remove photo" onclick="removePhoto(\'' + skuAttr(v.sku) + '\', ' + idx + ')">×</button>' +
          '<div class="photo-status ' + st.cls + '">' + st.text + '</div>' +
          '<div class="photo-thumb-meta">' + escapeHtml(fname) + '</div>' +
          '<div class="photo-tools">' +
          (idx > 0 ? '<button class="btn btn-sm" onclick="movePhoto(\'' + skuAttr(v.sku) + '\',' + idx + ',-1)">←</button>' : '') +
          (idx < photos.length - 1 ? '<button class="btn btn-sm" onclick="movePhoto(\'' + skuAttr(v.sku) + '\',' + idx + ',1)">→</button>' : '') +
          '<label class="btn btn-sm" style="cursor:pointer;">Replace<input type="file" accept="image/*" style="display:none;" onchange="replacePhoto(\'' + skuAttr(v.sku) + '\',' + idx + ', this.files); this.value=\'\';" /></label>' +
          '</div></div>';
      }).join('');
      const optBadges = (v.selectedOptions || []).map((o) => '<span class="badge" style="background:var(--bg-input); border:1px solid var(--border); color:#cbd5e1;">' + escapeHtml(o.name) + ': ' + escapeHtml(o.value) + '</span>').join(' ');
      return '<div class="variant-card ' + (isVariantQtyEdited(v) ? 'modified' : '') + ' ' + (photos.length ? 'has-photos' : '') + '">' +
        '<div class="variant-top"><div><div class="variant-name"><span>' + escapeHtml(v.title === 'Default Title' ? product.title : v.title) + '</span>' +
        '<span style="font-size:13px; font-weight:600; color:var(--accent);">' + (v.price ? '$' + escapeHtml(v.price) + ' AUD' : 'Price not set') + '</span></div>' +
        '<div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:4px;">' + optBadges +
        (v.skuTemporary ? '<span class="badge badge-temp">Temporary SKU</span>' : '') +
        (v.barcode ? '<span class="badge">Barcode ' + escapeHtml(v.barcode) + '</span>' : '') +
        '</div></div><div class="sku-pill"><span>SKU: <strong>' + escapeHtml(v.sku) + '</strong></span>' +
        '<button class="btn btn-sm" style="padding:2px 6px; font-size:11px;" onclick="copySku(\'' + skuAttr(v.sku) + '\')">Copy</button></div></div>' +
        '<div class="variant-controls-grid"><div class="qty-box"><div class="qty-header"><span>STOCK QUANTITY</span><span>Shopify Orig: <strong>' + v.inventoryQuantity + '</strong>' +
        (isVariantQtyEdited(v) ? '<button class="btn btn-sm" style="padding:1px 6px; font-size:10.5px; margin-left:6px;" onclick="resetVariantQty(\'' + skuAttr(v.sku) + '\')">Revert</button>' : '') +
        '</span></div><div class="qty-stepper"><button class="step-btn" onclick="adjustQty(\'' + skuAttr(v.sku) + '\', -1)">−</button>' +
        '<input type="number" class="qty-input" value="' + getVariantQty(v) + '" onchange="setQty(\'' + skuAttr(v.sku) + '\', this.value)" oninput="setQtyLive(\'' + skuAttr(v.sku) + '\', this.value)" />' +
        '<button class="step-btn" onclick="adjustQty(\'' + skuAttr(v.sku) + '\', 1)">+</button></div>' +
        '<div class="qty-quick-row"><span style="font-size:11px; color:var(--text-muted);">Quick:</span>' +
        [0, 1, 2, 5, 10].map((n) => '<button class="quick-chip" onclick="setQty(\'' + skuAttr(v.sku) + '\', ' + n + ')">' + n + '</button>').join('') +
        '<button class="quick-chip" onclick="adjustQty(\'' + skuAttr(v.sku) + '\', 5)">+5</button></div></div>' +
        '<div class="photo-box" ondragover="handleDragOver(event, this)" ondragleave="handleDragLeave(event, this)" ondrop="handleDrop(event, \'' + skuAttr(v.sku) + '\', this)">' +
        '<div class="photo-box-header"><span>PHOTOS FOR SKU <code>' + escapeHtml(v.sku) + '</code></span><span style="color:#4ade80;">' +
        (photos.length ? photos.length + ' photo(s), ordered names' : 'Named from SKU after capture') + '</span></div>' +
        '<div class="photo-actions"><label class="btn btn-primary btn-sm" style="cursor:pointer;">📷 Take Photo (Camera)<input type="file" accept="image/*" capture="environment" multiple style="display:none;" onchange="handleFilesSelected(\'' + skuAttr(v.sku) + '\', this.files); this.value=\'\';" /></label>' +
        '<label class="btn btn-sm" style="cursor:pointer;">🖼️ Upload Image(s)<input type="file" accept="image/*" multiple style="display:none;" onchange="handleFilesSelected(\'' + skuAttr(v.sku) + '\', this.files); this.value=\'\';" /></label>' +
        (photos.length ? '<button class="btn btn-sm" onclick="downloadSingleSkuPhotos(\'' + skuAttr(v.sku) + '\')">⬇️ Fallback save</button>' : '') +
        '</div>' + (photos.length ? '<div class="photo-grid">' + thumbsHtml + '</div>' : '<div style="font-size:11.5px; color:var(--text-muted); padding:6px 0;">Take or upload photos. They queue for Dropbox automatically.</div>') +
        '</div></div></div>';
    }).join('');

    const disc = getDiscrepancy(product);
    const discrepancyHtml = disc
      ? '<div class="discrepancy-box flagged"><div class="discrepancy-box-header"><strong>🚩 Flagged discrepancy</strong><button type="button" class="btn btn-sm btn-danger" onclick="unflagDiscrepancy(\'' + skuAttr(product.id) + '\')">✖ Unflag</button></div><textarea class="discrepancy-note" rows="3" oninput="updateDiscrepancyNote(\'' + skuAttr(product.id) + '\', this.value)">' + escapeHtml(disc.note || '') + '</textarea></div>'
      : '<div class="discrepancy-box"><div class="discrepancy-box-header"><span style="font-size:13px; color:var(--text-muted);">Found a packing, labelling, or quantity mismatch?</span><button type="button" class="btn btn-amber" onclick="flagDiscrepancy(\'' + skuAttr(product.id) + '\')">🚩 Flag discrepancy</button></div></div>';

    bodyEl.innerHTML = '<div class="product-info-box"><div class="info-grid"><div>Status: <strong>' + escapeHtml(product.status) + '</strong></div><div>Variants: <strong>' + product.variants.length + '</strong></div><div>Total Stock (Updated): <strong>' + getProductTotalQty(product) + '</strong></div></div>' +
      discrepancyHtml + (product.description ? '<div class="desc-box">' + escapeHtml(product.description) + '</div>' : '') + '</div>' + variantsHtml;
  }

  function findVariantBySku(sku) {
    for (const p of allProducts()) {
      for (const v of p.variants) if (v.sku === sku) return { product: p, variant: v };
    }
    return null;
  }

  function setQty(sku, val) {
    const found = findVariantBySku(sku);
    if (!found) return;
    const parsed = parseInt(val, 10);
    const clean = isNaN(parsed) ? 0 : Math.max(0, parsed);
    if (clean === found.variant.inventoryQuantity) delete qtyOverrides[sku];
    else qtyOverrides[sku] = clean;
    saveQtyState();
    refreshAll();
    showToast('Updated ' + sku + ' quantity → ' + clean);
  }
  function setQtyLive(sku, val) {
    const found = findVariantBySku(sku);
    if (!found) return;
    const parsed = parseInt(val, 10);
    if (isNaN(parsed)) return;
    const clean = Math.max(0, parsed);
    if (clean === found.variant.inventoryQuantity) delete qtyOverrides[sku];
    else qtyOverrides[sku] = clean;
    saveQtyState();
    updateStats();
    renderProductList();
  }
  function adjustQty(sku, delta) {
    const found = findVariantBySku(sku);
    if (!found) return;
    setQty(sku, Math.max(0, getVariantQty(found.variant) + delta));
  }
  function resetVariantQty(sku) {
    delete qtyOverrides[sku];
    saveQtyState();
    refreshAll();
  }
  function copySku(sku) {
    navigator.clipboard && navigator.clipboard.writeText(sku);
    showToast('Copied SKU: ' + sku);
  }

  function convertFileToJpegDataUrl(file, maxDim, quality) {
    maxDim = maxDim || 2400;
    quality = quality || 0.92;
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else { w = Math.round((w * maxDim) / h); h = maxDim; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.onerror = () => reject(new Error('Could not decode image'));
        img.src = e.target.result;
      };
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.readAsDataURL(file);
    });
  }

  async function handleFilesSelected(sku, fileList) {
    if (!fileList || !fileList.length) return;
    if (!photosBySku[sku]) photosBySku[sku] = [];
    showToast('Processing ' + fileList.length + ' photo(s) for ' + sku + '...');
    for (const file of Array.from(fileList)) {
      try {
        const dataUrl = await convertFileToJpegDataUrl(file);
        const bytes = dataUrlToUint8Array(dataUrl);
        const photo = { id: makePhotoId(), dataUrl, addedAt: Date.now(), origName: file.name, contentHash: await DropboxStocktake.dropboxContentHash(bytes) };
        photosBySku[sku].push(photo);
        await queuePhotoUpload(sku, photo);
      } catch (err) {
        alert('Could not process image ' + file.name);
      }
    }
    await savePhotosForSku(sku);
    await syncSkuFilenames(sku);
    refreshAll();
    processUploadQueue();
    showToast('Saved ' + photosBySku[sku].length + ' photo(s) for ' + sku);
  }

  async function replacePhoto(sku, index, fileList) {
    if (!fileList || !fileList[0] || !photosBySku[sku] || !photosBySku[sku][index]) return;
    const old = photosBySku[sku][index];
    try {
      const dataUrl = await convertFileToJpegDataUrl(fileList[0]);
      const bytes = dataUrlToUint8Array(dataUrl);
      const photo = { id: makePhotoId(), dataUrl, addedAt: Date.now(), origName: fileList[0].name, contentHash: await DropboxStocktake.dropboxContentHash(bytes) };
      photosBySku[sku][index] = photo;
      await queueOwnedDelete(old);
      await queuePhotoUpload(sku, photo);
      await savePhotosForSku(sku);
      await syncSkuFilenames(sku);
      refreshAll();
      processUploadQueue();
      showToast('Replaced photo for ' + sku);
    } catch (e) {
      alert('Could not replace that image');
    }
  }

  async function removePhoto(sku, index) {
    if (!photosBySku[sku]) return;
    const removed = photosBySku[sku][index];
    photosBySku[sku].splice(index, 1);
    if (!photosBySku[sku].length) delete photosBySku[sku];
    if (removed) await queueOwnedDelete(removed);
    await savePhotosForSku(sku);
    await syncSkuFilenames(sku);
    refreshAll();
    processUploadQueue();
    showToast('Removed photo from ' + sku);
  }

  async function movePhoto(sku, index, delta) {
    const arr = photosBySku[sku] || [];
    const next = index + delta;
    if (next < 0 || next >= arr.length) return;
    const tmp = arr[index];
    arr[index] = arr[next];
    arr[next] = tmp;
    await savePhotosForSku(sku);
    await syncSkuFilenames(sku);
    refreshAll();
    processUploadQueue();
  }

  function handleDragOver(e, el) { e.preventDefault(); el.classList.add('dragover'); }
  function handleDragLeave(e, el) { el.classList.remove('dragover'); }
  function handleDrop(e, sku, el) {
    e.preventDefault();
    el.classList.remove('dragover');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) handleFilesSelected(sku, e.dataTransfer.files);
  }
  function openLightbox(sku, idx) {
    const item = (photosBySku[sku] || [])[idx];
    if (!item) return;
    document.getElementById('lightboxImg').src = item.dataUrl;
    document.getElementById('lightboxCaption').textContent = photoFilenameFor(sku, idx);
    document.getElementById('lightbox').classList.add('open');
  }
  function closeLightbox() { document.getElementById('lightbox').classList.remove('open'); }

  function setFilter(f) {
    currentFilter = f;
    document.querySelectorAll('.filter-tab').forEach((btn) => btn.classList.toggle('active', btn.getAttribute('data-filter') === f));
    if (viewMode !== 'list') viewMode = 'list';
    updateViewModeUI();
    renderProductList();
  }

  function openExportModal() { updateStats(); document.getElementById('exportModal').classList.add('open'); }
  function closeExportModal() { document.getElementById('exportModal').classList.remove('open'); }

  function getAllExportPhotos() {
    const list = [];
    Object.keys(photosBySku).sort().forEach((sku) => {
      (photosBySku[sku] || []).forEach((ph, idx) => {
        list.push({ sku, filename: photoFilenameFor(sku, idx), dataUrl: ph.dataUrl, bytes: dataUrlToUint8Array(ph.dataUrl) });
      });
    });
    return list;
  }

  function downloadSingleSkuPhotos(sku) {
    const arr = photosBySku[sku] || [];
    arr.forEach((ph, idx) => {
      const a = document.createElement('a');
      a.href = ph.dataUrl;
      a.download = photoFilenameFor(sku, idx);
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
  }

  async function savePhotosToFolderPicker() {
    const allPhotos = getAllExportPhotos();
    if (!allPhotos.length) { alert('No photos have been added yet.'); return; }
    if (!window.showDirectoryPicker) { downloadPhotosZip(); return; }
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      for (const item of allPhotos) {
        const fileHandle = await dirHandle.getFileHandle(item.filename, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(item.bytes);
        await writable.close();
      }
      showToast('Saved ' + allPhotos.length + ' photo(s) to folder');
    } catch (err) {
      if (err.name !== 'AbortError') downloadPhotosZip();
    }
  }

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    return table;
  })();
  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  function buildZipBlob(files) {
    const encoder = new TextEncoder();
    const localHeaders = [], centralHeaders = [];
    let offset = 0;
    for (const f of files) {
      const nameBytes = encoder.encode(f.path);
      const data = f.bytes;
      const crc = crc32(data);
      const size = data.length;
      const lh = new Uint8Array(30 + nameBytes.length);
      const lhv = new DataView(lh.buffer);
      lhv.setUint32(0, 0x04034b50, true); lhv.setUint16(4, 20, true); lhv.setUint16(6, 0x0800, true);
      lhv.setUint32(14, crc, true); lhv.setUint32(18, size, true); lhv.setUint32(22, size, true);
      lhv.setUint16(26, nameBytes.length, true); lh.set(nameBytes, 30);
      localHeaders.push(lh, data);
      const ch = new Uint8Array(46 + nameBytes.length);
      const chv = new DataView(ch.buffer);
      chv.setUint32(0, 0x02014b50, true); chv.setUint16(4, 20, true); chv.setUint16(6, 20, true); chv.setUint16(8, 0x0800, true);
      chv.setUint32(16, crc, true); chv.setUint32(20, size, true); chv.setUint32(24, size, true);
      chv.setUint16(28, nameBytes.length, true); chv.setUint32(42, offset, true); ch.set(nameBytes, 46);
      centralHeaders.push(ch);
      offset += lh.length + data.length;
    }
    const cdSize = centralHeaders.reduce((acc, b) => acc + b.length, 0);
    const eocd = new Uint8Array(22);
    const eocdv = new DataView(eocd.buffer);
    eocdv.setUint32(0, 0x06054b50, true); eocdv.setUint16(8, files.length, true); eocdv.setUint16(10, files.length, true);
    eocdv.setUint32(12, cdSize, true); eocdv.setUint32(16, offset, true);
    return new Blob([].concat(localHeaders, centralHeaders, [eocd]), { type: 'application/zip' });
  }
  function downloadPhotosZip() {
    const allPhotos = getAllExportPhotos();
    if (!allPhotos.length) { alert('No photos have been added yet.'); return; }
    const blob = buildZipBlob(allPhotos.map((item) => ({ path: item.filename, bytes: item.bytes })));
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = '3d-forge-photos.zip';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast('Fallback ZIP downloaded');
  }

  function csvEscape(val) {
    const s = val === null || val === undefined ? '' : String(val);
    if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function triggerCsvDownload(filename, rows) {
    const csvContent = '\uFEFF' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function exportShopifyProductsCSV() {
    const headers = ['Handle', 'Title', 'Body (HTML)', 'Vendor', 'Product Category', 'Type', 'Tags', 'Published', 'Option1 Name', 'Option1 Value', 'Option2 Name', 'Option2 Value', 'Option3 Name', 'Option3 Value', 'Variant SKU', 'Variant Grams', 'Variant Inventory Tracker', 'Variant Inventory Qty', 'Variant Inventory Policy', 'Variant Fulfillment Service', 'Variant Price', 'Variant Compare At Price', 'Variant Requires Shipping', 'Variant Taxable', 'Status'];
    const rows = [headers];
    CATALOGUE.forEach((p) => {
      const opts = p.options || [];
      p.variants.forEach((v, idx) => {
        const sel = v.selectedOptions || [];
        rows.push([
          p.handle, idx === 0 ? p.title : '', idx === 0 ? (p.descriptionHtml || '') : '', idx === 0 ? (p.vendor || '') : '', '',
          idx === 0 ? (p.productType || '') : '', idx === 0 ? (p.tags || []).join(', ') : '', idx === 0 ? 'TRUE' : '',
          idx === 0 ? (opts[0] ? opts[0].name : 'Title') : '', sel[0] ? sel[0].value : (v.title || 'Default Title'),
          idx === 0 ? (opts[1] ? opts[1].name : '') : '', sel[1] ? sel[1].value : '',
          idx === 0 ? (opts[2] ? opts[2].name : '') : '', sel[2] ? sel[2].value : '',
          v.sku, '0', 'shopify', String(getVariantQty(v)), 'deny', 'manual', String(v.price), '', 'TRUE', 'TRUE',
          idx === 0 ? (p.status || 'ACTIVE').toLowerCase() : ''
        ]);
      });
    });
    triggerCsvDownload('3d-forge-shopify-products-updated.csv', rows);
    showToast('Exported existing products CSV');
  }

  function exportShopifyInventoryCSV() {
    const headers = ['Handle', 'Title', 'Option1 Name', 'Option1 Value', 'Option2 Name', 'Option2 Value', 'Option3 Name', 'Option3 Value', 'SKU', 'Variant Price', 'Original Shopify Qty', 'Variant Inventory Qty', 'Qty Changed', 'Attached Photo Filenames'];
    const rows = [headers];
    allProducts().forEach((p) => {
      const opts = p.options || [];
      p.variants.forEach((v) => {
        const sel = v.selectedOptions || [];
        const photos = photosBySku[v.sku] || [];
        rows.push([
          p.handle, p.title, opts[0] ? opts[0].name : 'Title', sel[0] ? sel[0].value : (v.title || 'Default Title'),
          opts[1] ? opts[1].name : '', sel[1] ? sel[1].value : '', opts[2] ? opts[2].name : '', sel[2] ? sel[2].value : '',
          v.sku, v.price || '', String(v.inventoryQuantity), String(getVariantQty(v)), isVariantQtyEdited(v) ? 'YES' : 'NO',
          photos.map((_, i) => photoFilenameFor(v.sku, i)).join('; ')
        ]);
      });
    });
    triggerCsvDownload('3d-forge-shopify-inventory-updated.csv', rows);
    showToast('Exported inventory CSV');
  }

  function exportChangedOnlyCSV() {
    const headers = ['Handle', 'Title', 'Variant Title', 'SKU', 'Original Shopify Qty', 'Updated Qty', 'Delta', 'New Photos Count', 'Saved Photo Filenames', 'Discrepancy', 'Discrepancy Note'];
    const rows = [headers];
    allProducts().forEach((p) => {
      const flagged = isProductFlagged(p);
      const disc = getDiscrepancy(p);
      p.variants.forEach((v) => {
        const photos = photosBySku[v.sku] || [];
        if (!isVariantQtyEdited(v) && !photos.length && !flagged && !p.custom) return;
        const updatedQty = getVariantQty(v);
        rows.push([p.handle, p.title, v.title, v.sku, String(v.inventoryQuantity), String(updatedQty), String(updatedQty - v.inventoryQuantity), String(photos.length), photos.map((_, i) => photoFilenameFor(v.sku, i)).join('; '), flagged ? 'Yes' : '', flagged ? ((disc && disc.note) || '') : '']);
      });
    });
    if (rows.length === 1) { alert('No quantities, photos, added products, or discrepancies have been changed yet.'); return; }
    triggerCsvDownload('3d-forge-changed-skus-only.csv', rows);
  }

  function exportDiscrepanciesCSV() {
    const headers = ['Handle', 'Title', 'Variant Title(s)', 'SKU(s)', 'Note', 'Flagged at timestamp'];
    const rows = [headers];
    allProducts().forEach((p) => {
      const disc = getDiscrepancy(p);
      if (!disc) return;
      rows.push([p.handle, p.title, p.variants.map((v) => v.title || '').join('; '), p.variants.map((v) => v.sku || '').join('; '), disc.note || '', disc.flaggedAt || '']);
    });
    if (rows.length === 1) { alert('No products have been flagged.'); return; }
    triggerCsvDownload('3d-forge-discrepancies.csv', rows);
  }

  function slugify(text) {
    return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'added-product';
  }

  function uniqueHandle(base) {
    let handle = slugify(base);
    const used = new Set(allProducts().map((p) => p.handle));
    if (!used.has(handle)) return handle;
    let i = 2;
    while (used.has(handle + '-' + i)) i++;
    return handle + '-' + i;
  }

  function exportAddedProductsCSV() {
    if (!customProducts.length) { alert('No added products to export.'); return; }
    const headers = ['Title', 'URL handle', 'Description', 'Vendor', 'Product category', 'Type', 'Tags', 'Published on online store', 'Status', 'SKU', 'Barcodes', 'Option1 name', 'Option1 value', 'Option2 name', 'Option2 value', 'Option3 name', 'Option3 value', 'Price', 'Charge tax', 'Inventory tracker', 'Inventory quantity', 'Continue selling when out of stock', 'Fulfillment service', 'Requires shipping', 'Weight value (grams)', 'Weight unit for display'];
    const rows = [headers];
    customProducts.forEach((p) => {
      p.variants.forEach((v, idx) => {
        const sel = v.selectedOptions || [];
        const opts = p.options || [];
        rows.push([
          idx === 0 ? p.title : '',
          p.handle,
          idx === 0 ? (p.description || '') : '',
          idx === 0 ? (p.vendor || '') : '',
          '',
          idx === 0 ? (p.productType || p.material || '') : '',
          idx === 0 ? (p.tags || []).join(', ') : '',
          idx === 0 ? 'false' : '',
          idx === 0 ? 'draft' : '',
          v.sku,
          v.barcode || '',
          idx === 0 ? (opts[0] ? opts[0].name : 'Title') : '',
          sel[0] ? sel[0].value : 'Default Title',
          idx === 0 ? (opts[1] ? opts[1].name : '') : '',
          sel[1] ? sel[1].value : '',
          idx === 0 ? (opts[2] ? opts[2].name : '') : '',
          sel[2] ? sel[2].value : '',
          v.price || '',
          'true',
          'shopify',
          String(getVariantQty(v)),
          'deny',
          'manual',
          'true',
          '',
          ''
        ]);
      });
    });
    triggerCsvDownload('3d-forge-added-products-draft.csv', rows);
    showToast('Exported added products as Shopify draft CSV');
  }

  function exportSessionBackupJSON() {
    const payload = { store: '3d Forge', exportedAt: new Date().toISOString(), qtyOverrides, photosBySku, discrepancies, customProducts, uploadState };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = '3d-forge-stocktake-backup.json';
    document.body.appendChild(a); a.click(); a.remove();
  }

  async function resetAllEdits() {
    if (!confirm('Clear edited quantities, attached photos, and discrepancy flags? Added products stay unless you delete them.')) return;
    qtyOverrides = {};
    photosBySku = {};
    discrepancies = {};
    uploadState = {};
    localStorage.removeItem(QTY_KEY);
    localStorage.removeItem(DISCREPANCY_KEY);
    await idbClear('photos');
    await idbClear('uploadState');
    refreshAll();
    closeExportModal();
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function refreshAll() {
    updateStats();
    if (viewMode === 'list') renderProductList();
    if (viewMode === 'detail') renderDetailPane();
    if (viewMode === 'uploads') renderUploadScreen();
    if (viewMode === 'settings') renderSettingsScreen();
    if (viewMode === 'add') renderAddProductForm();
  }

  /* ---------- Add / edit products ---------- */
  function findSkuClash(sku, ignoreProductId) {
    if (!sku) return null;
    for (const p of allProducts()) {
      if (ignoreProductId && p.id === ignoreProductId) continue;
      for (const v of p.variants) if (String(v.sku).toLowerCase() === String(sku).toLowerCase()) return p;
    }
    return null;
  }

  function findLikelyDuplicates(form, ignoreProductId) {
    const brand = form.brand.trim().toLowerCase();
    const material = form.material.trim().toLowerCase();
    const colour = form.colour.trim().toLowerCase();
    const weight = form.weight.trim().toLowerCase();
    if (!brand || !material || !colour) return [];
    return allProducts().filter((p) => {
      if (ignoreProductId && p.id === ignoreProductId) return false;
      const title = (p.title || '').toLowerCase();
      const vendor = (p.vendor || '').toLowerCase();
      const sameBrand = vendor.includes(brand) || title.includes(brand);
      const sameMaterial = title.includes(material) || String(p.material || p.productType || '').toLowerCase().includes(material);
      const colourHit = p.variants.some((v) => (v.selectedOptions || []).some((o) => String(o.value).toLowerCase() === colour) || String(v.title).toLowerCase().includes(colour));
      const weightHit = !weight || p.variants.some((v) => (v.selectedOptions || []).some((o) => String(o.value).toLowerCase() === weight) || String(v.title).toLowerCase().includes(weight));
      return sameBrand && sameMaterial && colourHit && weightHit;
    });
  }

  function openAddProductScreen() {
    editingProductId = null;
    addFormState = emptyAddForm();
    viewMode = 'add';
    document.getElementById('addProductTitle').textContent = 'Add product';
    updateViewModeUI();
    renderAddProductForm();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function openEditProduct(productId) {
    const product = customProducts.find((p) => p.id === productId);
    if (!product) return;
    editingProductId = productId;
    const v = product.variants[0] || {};
    const colour = ((v.selectedOptions || []).find((o) => o.name === 'Colour') || {}).value || '';
    const weight = ((v.selectedOptions || []).find((o) => o.name === 'Weight') || {}).value || '';
    const diameter = ((v.selectedOptions || []).find((o) => o.name === 'Diameter') || {}).value || product.diameter || '';
    addFormState = {
      brand: product.vendor || '',
      material: product.material || product.productType || 'PLA',
      colour,
      weight,
      diameter,
      sku: v.skuTemporary ? '' : (v.sku || ''),
      barcode: v.barcode || '',
      price: v.price || '',
      quantity: String(getVariantQty(v)),
      keepShared: true
    };
    viewMode = 'add';
    document.getElementById('addProductTitle').textContent = 'Edit added product';
    updateViewModeUI();
    renderAddProductForm();
  }

  function addAnotherColour(productId) {
    const product = customProducts.find((p) => p.id === productId);
    if (!product) return;
    editingProductId = null;
    addFormState = emptyAddForm();
    addFormState.brand = product.vendor || '';
    addFormState.material = product.material || 'PLA';
    addFormState.weight = ((product.variants[0].selectedOptions || []).find((o) => o.name === 'Weight') || {}).value || '';
    addFormState.diameter = product.diameter || '';
    addFormState.price = product.variants[0].price || '';
    addFormState._appendTo = product.id;
    viewMode = 'add';
    document.getElementById('addProductTitle').textContent = 'Add another colour';
    updateViewModeUI();
    renderAddProductForm();
  }

  function readAddFormFromDom() {
    const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
    addFormState.brand = val('addBrand');
    addFormState.material = val('addMaterial');
    addFormState.colour = val('addColour');
    addFormState.weight = val('addWeight');
    addFormState.diameter = val('addDiameter');
    addFormState.sku = val('addSku');
    addFormState.barcode = val('addBarcode');
    addFormState.price = val('addPrice');
    addFormState.quantity = val('addQty');
  }

  function renderAddProductForm() {
    const form = addFormState;
    const dups = findLikelyDuplicates(form, editingProductId);
    const clash = form.sku.trim() ? findSkuClash(form.sku.trim(), editingProductId) : null;
    const materialOpts = MATERIALS.map((m) => '<option value="' + m + '"' + (form.material === m ? ' selected' : '') + '>' + m + '</option>').join('');
    document.getElementById('addProductForm').innerHTML =
      (dups.length ? '<div class="warn-box">Possible duplicate: ' + dups.map((p) => escapeHtml(p.title)).join('; ') + '</div>' : '') +
      (clash ? '<div class="error-box">SKU clash with ' + escapeHtml(clash.title) + '</div>' : '') +
      '<div class="export-card"><div class="form-grid">' +
      field('addBrand', 'Brand *', form.brand, 'e.g. Polymaker') +
      '<div class="form-field"><label for="addMaterial">Material *</label><select id="addMaterial">' + materialOpts + '</select></div>' +
      field('addColour', 'Colour *', form.colour, 'e.g. Galaxy Black') +
      field('addWeight', 'Weight', form.weight, 'e.g. 1kg') +
      field('addDiameter', 'Diameter', form.diameter, 'e.g. 1.75mm') +
      field('addSku', 'SKU', form.sku, 'Leave blank for a temporary SKU') +
      field('addBarcode', 'Barcode', form.barcode, '') +
      field('addPrice', 'Price (AUD)', form.price, 'Leave blank if unknown') +
      field('addQty', 'Quantity', form.quantity, '0') +
      '</div>' +
      '<p class="hint">Leave price, weight, diameter, barcode and SKU blank if you do not know them. Nothing is invented.</p>' +
      '<div class="export-btn-row">' +
      '<button class="btn btn-success" id="saveProductBtn" onclick="saveAddProduct(false)">Save product</button>' +
      '<button class="btn btn-primary" id="saveAndColourBtn" onclick="saveAddProduct(true)">Save &amp; add another colour</button>' +
      '<button class="btn" onclick="showListView()">Cancel</button></div></div>';
    ['addBrand', 'addMaterial', 'addColour', 'addWeight', 'addSku'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', () => { readAddFormFromDom(); renderAddProductFormWarningsOnly(); });
    });
  }

  function field(id, label, value, placeholder) {
    return '<div class="form-field"><label for="' + id + '">' + label + '</label><input id="' + id + '" value="' + escapeHtml(value || '') + '" placeholder="' + escapeHtml(placeholder || '') + '" /></div>';
  }

  function renderAddProductFormWarningsOnly() {
    const dups = findLikelyDuplicates(addFormState, editingProductId);
    const clash = addFormState.sku.trim() ? findSkuClash(addFormState.sku.trim(), editingProductId) : null;
    const box = document.getElementById('addProductForm');
    const existingWarn = box.querySelector('.warn-box, .error-box');
    // cheap refresh of warnings without wiping typed values: update a dedicated node if present
    let warnHost = document.getElementById('addWarnHost');
    if (!warnHost) {
      warnHost = document.createElement('div');
      warnHost.id = 'addWarnHost';
      box.insertBefore(warnHost, box.firstChild);
    }
    warnHost.innerHTML = (dups.length ? '<div class="warn-box">Possible duplicate: ' + dups.map((p) => escapeHtml(p.title)).join('; ') + '</div>' : '') +
      (clash ? '<div class="error-box">SKU clash with ' + escapeHtml(clash.title) + '</div>' : '');
  }

  function buildOptions(form) {
    const options = [{ name: 'Colour', values: [form.colour.trim()] }];
    const selected = [{ name: 'Colour', value: form.colour.trim() }];
    if (form.weight.trim()) {
      options.push({ name: 'Weight', values: [form.weight.trim()] });
      selected.push({ name: 'Weight', value: form.weight.trim() });
    }
    if (form.diameter.trim()) {
      options.push({ name: 'Diameter', values: [form.diameter.trim()] });
      selected.push({ name: 'Diameter', value: form.diameter.trim() });
    }
    return { options, selected, title: selected.map((o) => o.value).join(' / ') };
  }

  async function saveAddProduct(addAnother) {
    readAddFormFromDom();
    const form = addFormState;
    if (!form.brand.trim() || !form.material.trim() || !form.colour.trim()) {
      alert('Brand, material and colour are required.');
      return;
    }
    const saveBtn = document.getElementById('saveProductBtn');
    const colourBtn = document.getElementById('saveAndColourBtn');
    if (saveBtn) saveBtn.disabled = true;
    if (colourBtn) colourBtn.disabled = true;
    let sku = form.sku.trim();
    let skuTemporary = false;
    if (!sku && editingProductId) {
      const existing = customProducts.find((p) => p.id === editingProductId);
      if (existing && existing.variants[0]) {
        sku = existing.variants[0].sku;
        skuTemporary = !!existing.variants[0].skuTemporary;
      }
    }
    if (!sku) { sku = makeTempSku(); skuTemporary = true; }
    const clash = findSkuClash(sku, editingProductId);
    if (clash) {
      if (saveBtn) saveBtn.disabled = false;
      if (colourBtn) colourBtn.disabled = false;
      alert('That SKU is already used by ' + clash.title);
      return;
    }
    const dups = findLikelyDuplicates(form, editingProductId);
    if (dups.length && !confirm('This looks similar to: ' + dups.map((p) => p.title).join(', ') + '. Save anyway?')) {
      if (saveBtn) saveBtn.disabled = false;
      if (colourBtn) colourBtn.disabled = false;
      return;
    }

    const qty = form.quantity === '' ? 0 : Math.max(0, parseInt(form.quantity, 10) || 0);
    const built = buildOptions(form);
    const price = form.price.trim();

    if (editingProductId) {
      const product = customProducts.find((p) => p.id === editingProductId);
      const oldSku = product.variants[0].sku;
      product.vendor = form.brand.trim();
      product.material = form.material.trim();
      product.productType = form.material.trim();
      product.diameter = form.diameter.trim();
      product.title = form.brand.trim() + ' ' + form.material.trim();
      product.options = built.options;
      product.variants[0] = Object.assign({}, product.variants[0], {
        sku, skuTemporary, barcode: form.barcode.trim(), price, inventoryQuantity: product.variants[0].inventoryQuantity,
        title: built.title, selectedOptions: built.selected
      });
      if (oldSku !== sku && photosBySku[oldSku]) {
        photosBySku[sku] = photosBySku[oldSku];
        delete photosBySku[oldSku];
        await savePhotosForSku(sku);
        await idbDelete('photos', oldSku);
      }
      if (qty !== product.variants[0].inventoryQuantity) qtyOverrides[sku] = qty;
      else delete qtyOverrides[sku];
      saveQtyState();
      await saveCustomProducts();
      showToast('Updated added product');
      selectProduct(product.id);
      return;
    }

    if (form._appendTo) {
      const product = customProducts.find((p) => p.id === form._appendTo);
      if (product) {
        product.variants.push({
          id: 'custom-var-' + Date.now(),
          sku, skuTemporary, barcode: form.barcode.trim(), price, inventoryQuantity: 0,
          title: built.title, selectedOptions: built.selected
        });
        built.options.forEach((opt) => {
          const existing = product.options.find((o) => o.name === opt.name);
          if (existing) opt.values.forEach((val) => { if (!existing.values.includes(val)) existing.values.push(val); });
          else product.options.push(opt);
        });
        if (qty) qtyOverrides[sku] = qty;
        saveQtyState();
        await saveCustomProducts();
        showToast('Added colour ' + form.colour);
        if (addAnother) addAnotherColour(product.id);
        else selectProduct(product.id);
        return;
      }
    }

    const product = {
      id: 'custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      custom: true,
      title: form.brand.trim() + ' ' + form.material.trim(),
      handle: uniqueHandle(form.brand + '-' + form.material),
      status: 'DRAFT',
      vendor: form.brand.trim(),
      productType: form.material.trim(),
      material: form.material.trim(),
      diameter: form.diameter.trim(),
      tags: ['stocktake-added', form.material.trim()],
      description: '',
      options: built.options,
      variants: [{
        id: 'custom-var-' + Date.now(),
        sku, skuTemporary, barcode: form.barcode.trim(), price, inventoryQuantity: 0,
        title: built.title, selectedOptions: built.selected
      }]
    };
    customProducts.push(product);
    if (qty) qtyOverrides[sku] = qty;
    saveQtyState();
    await saveCustomProducts();
    showToast(skuTemporary ? 'Saved with temporary SKU ' + sku : 'Saved added product');
    if (addAnother) addAnotherColour(product.id);
    else selectProduct(product.id);
  }

  async function deleteCustomProduct(productId) {
    const product = customProducts.find((p) => p.id === productId);
    if (!product) return;
    if (!confirm('Delete added product "' + product.title + '" from this phone? Dropbox files the app uploaded for it will be removed if you are connected.')) return;
    for (const v of product.variants) {
      const photos = photosBySku[v.sku] || [];
      for (const ph of photos) await queueOwnedDelete(ph);
      delete photosBySku[v.sku];
      await idbDelete('photos', v.sku);
      delete qtyOverrides[v.sku];
    }
    customProducts = customProducts.filter((p) => p.id !== productId);
    saveQtyState();
    await saveCustomProducts();
    processUploadQueue();
    showListView();
    showToast('Deleted added product');
  }

  /* ---------- Dropbox / uploads ---------- */
  function isDropboxReady() {
    if (settings.mockDropbox) return true;
    return !!(auth && auth.access_token);
  }

  async function getAccessToken() {
    if (settings.mockDropbox) return 'mock-token';
    if (!auth || !auth.access_token) throw new Error('Not connected to Dropbox');
    const expiresAt = auth.expires_at || 0;
    if (expiresAt && Date.now() > expiresAt - 60000 && auth.refresh_token && settings.appKey) {
      const refreshed = await DropboxStocktake.refreshAccessToken(settings.appKey, auth.refresh_token);
      auth.access_token = refreshed.access_token;
      auth.expires_at = Date.now() + ((refreshed.expires_in || 14400) * 1000);
      if (refreshed.refresh_token) auth.refresh_token = refreshed.refresh_token;
      saveAuth();
    }
    return auth.access_token;
  }

  function getClient() {
    if (settings.mockDropbox) return DropboxStocktake.MockDropbox;
    if (!dropboxClient) dropboxClient = DropboxStocktake.createRealClient(getAccessToken);
    return dropboxClient;
  }

  async function queuePhotoUpload(sku, photo) {
    await saveUploadRow({
      photoId: photo.id,
      sku,
      status: isDropboxReady() ? 'waiting' : 'local',
      filename: '',
      dropboxPath: '',
      contentHash: photo.contentHash || '',
      lastError: '',
      attempts: 0,
      updatedAt: Date.now()
    });
  }

  async function queueOwnedDelete(photo) {
    const row = uploadState[photo.id];
    if (row) {
      row.status = 'deleted';
      await saveUploadRow(row);
    }
    const owned = Object.values(ownedFiles).find((f) => f.photoId === photo.id);
    if (owned) {
      await savePendingOp({ id: 'del-' + photo.id, type: 'delete', path: owned.path, photoId: photo.id, contentHash: owned.contentHash });
    }
  }

  async function syncSkuFilenames(sku) {
    const arr = photosBySku[sku] || [];
    for (let i = 0; i < arr.length; i++) {
      const photo = arr[i];
      const filename = getPhotoExportFilename(sku, i, arr.length, photo.id);
      const row = uploadState[photo.id] || { photoId: photo.id, sku, status: 'local', attempts: 0 };
      const desiredPath = normalizeFolder(settings.folderPath) + '/' + filename;
      if (row.adoptedLegacy) {
        row.sku = sku;
        row.status = 'uploaded';
        await saveUploadRow(row);
        continue;
      }
      if (row.status === 'uploaded' && row.dropboxPath && row.dropboxPath !== desiredPath && ownedFiles[row.dropboxPath]) {
        await savePendingOp({ id: 'move-' + photo.id, type: 'move', from: row.dropboxPath, to: desiredPath, photoId: photo.id, contentHash: row.contentHash });
      }
      row.filename = filename;
      row.sku = sku;
      if (row.status !== 'uploaded' && row.status !== 'deleted') row.status = isDropboxReady() ? (row.status === 'failed' ? 'failed' : 'waiting') : 'local';
      await saveUploadRow(row);
    }
  }

  async function enqueueExistingPhotos() {
    for (const sku of Object.keys(photosBySku)) {
      for (const photo of photosBySku[sku]) {
        if (!photo.contentHash) {
          photo.contentHash = await DropboxStocktake.dropboxContentHash(dataUrlToUint8Array(photo.dataUrl));
        }
        const row = uploadState[photo.id];
        if (!row || (row.status !== 'uploaded' && !row.adoptedLegacy)) await queuePhotoUpload(sku, photo);
      }
      await savePhotosForSku(sku);
      await syncSkuFilenames(sku);
    }
    refreshAll();
    processUploadQueue();
    if (uploadCounts().total) showToast('Queued photos already on this phone');
  }

  function retryUploads() {
    retryAfterUntil = 0;
    Object.keys(uploadState).forEach((id) => {
      if (uploadState[id].status === 'failed') uploadState[id].status = 'waiting';
    });
    processUploadQueue();
  }

  function noteQueueError(err) {
    const retryMs = (err && err.retryAfterMs) || 0;
    if (retryMs) retryAfterUntil = Date.now() + retryMs;
    else if (err && err.status === 429) retryAfterUntil = Date.now() + 60000;
    lastQueueError = (err && err.message) ? err.message : String(err || 'Upload pass stopped');
    if (retryMs) lastQueueError += ' Retry after ' + Math.ceil(retryMs / 1000) + 's.';
    else if (err && err.status === 429) lastQueueError += ' Retry after 60s.';
  }

  async function processUploadQueue() {
    if (uploadLoopRunning) return;
    uploadLoopRunning = true;
    try {
      if (!isDropboxReady()) return;
      if (!navigator.onLine) return;
      if (retryAfterUntil && Date.now() < retryAfterUntil) return;
      const client = getClient();
      const folder = normalizeFolder(settings.folderPath);
      try {
        await client.ensureFolder(folder);
      } catch (e) {
        noteQueueError(e);
        return;
      }

      for (const op of pendingOps.slice()) {
        try {
          if (op.type === 'delete') {
            try {
              const meta = await client.getMetadata(op.path);
              if (ownedFiles[op.path] && meta.content_hash === op.contentHash) await client.delete(op.path);
            } catch (e) {}
            await deleteOwnedFile(op.path);
          } else if (op.type === 'move') {
            const owned = ownedFiles[op.from];
            if (owned) {
              try {
                const dest = await client.getMetadata(op.to);
                if (dest.content_hash !== op.contentHash) throw new Error('Rename blocked: destination already has a different file');
              } catch (e) {
                if (!String(e.message || '').includes('not_found')) {
                  if (String(e.message || '').includes('Rename blocked')) throw e;
                }
              }
              try { await client.move(op.from, op.to); } catch (e) {
                const dest = await client.getMetadata(op.to).catch(() => null);
                if (!(dest && dest.content_hash === op.contentHash)) throw e;
              }
              await deleteOwnedFile(op.from);
              await saveOwnedFile({ path: op.to, photoId: op.photoId, contentHash: op.contentHash, sku: owned.sku });
              if (uploadState[op.photoId]) {
                uploadState[op.photoId].dropboxPath = op.to;
                uploadState[op.photoId].filename = op.to.split('/').pop();
                await saveUploadRow(uploadState[op.photoId]);
              }
            }
          }
          await deletePendingOp(op.id);
        } catch (e) {
          op.lastError = e.message;
          await savePendingOp(op);
        }
      }

      let listing = [];
      try {
        listing = await client.listFolder(folder);
        lastQueueError = '';
      } catch (e) {
        noteQueueError(e);
        return;
      }

      for (const sku of Object.keys(photosBySku)) {
        const arr = photosBySku[sku] || [];
        for (let i = 0; i < arr.length; i++) {
          const photo = arr[i];
          const filename = getPhotoExportFilename(sku, i, arr.length, photo.id);
          const path = folder + '/' + filename;
          let row = uploadState[photo.id] || { photoId: photo.id, sku, status: 'waiting', attempts: 0 };
          if (row.status === 'uploaded' && (row.adoptedLegacy || row.dropboxPath === path)) continue;
          row.status = 'uploading';
          row.filename = filename;
          await saveUploadRow(row);
          refreshAll();
          try {
            const bytes = dataUrlToUint8Array(photo.dataUrl);
            const hash = photo.contentHash || await DropboxStocktake.dropboxContentHash(bytes);
            photo.contentHash = hash;
            const sameHash = listing.find((f) => f['.tag'] === 'file' && f.content_hash === hash && fileMatchesSku(f.name, sku));
            if (sameHash) {
              const matchedName = sameHash.name || '';
              const legacy = isLegacyFilenameForSku(matchedName, sku);
              row.status = 'uploaded';
              row.dropboxPath = sameHash.path_display || (folder + '/' + matchedName);
              row.contentHash = hash;
              row.lastError = '';
              row.adoptedLegacy = legacy;
              if (legacy) row.filename = matchedName;
              await saveUploadRow(row);
              if (!legacy) await saveOwnedFile({ path: row.dropboxPath, photoId: photo.id, contentHash: hash, sku });
              continue;
            }
            const existing = listing.find((f) => f.name === filename);
            if (existing) {
              if (existing.content_hash === hash) {
                row.status = 'uploaded';
                row.dropboxPath = path;
                row.contentHash = hash;
                await saveUploadRow(row);
                await saveOwnedFile({ path, photoId: photo.id, contentHash: hash, sku });
                continue;
              }
              throw new Error('A different file already exists at ' + filename + '. Not overwritten.');
            }
            const uploaded = await client.upload(path, bytes, 'add');
            row.status = 'uploaded';
            row.dropboxPath = uploaded.path_display || path;
            row.contentHash = uploaded.content_hash || hash;
            row.lastError = '';
            row.attempts = (row.attempts || 0) + 1;
            await saveUploadRow(row);
            await saveOwnedFile({ path: row.dropboxPath, photoId: photo.id, contentHash: row.contentHash, sku });
            listing.push({ '.tag': 'file', name: filename, path_display: row.dropboxPath, content_hash: row.contentHash });
          } catch (e) {
            row.status = 'failed';
            row.lastError = e.message || String(e);
            row.attempts = (row.attempts || 0) + 1;
            await saveUploadRow(row);
          }
        }
      }
    } catch (e) {
      noteQueueError(e);
    } finally {
      uploadLoopRunning = false;
      refreshAll();
    }
  }

  function openUploadScreen() {
    viewMode = 'uploads';
    updateViewModeUI();
    renderUploadScreen();
  }

  function renderUploadScreen() {
    const counts = uploadCounts();
    document.getElementById('uploadSummary').textContent =
      (isDropboxReady() ? (settings.mockDropbox ? 'Mock Dropbox connected. ' : 'Dropbox connected. ') : 'Dropbox not connected — photos stay on this phone. ') +
      counts.uploaded + ' uploaded, ' + (counts.waiting + counts.local) + ' waiting, ' + counts.failed + ' failed. Folder: ' + normalizeFolder(settings.folderPath) +
      (lastQueueError ? ' Last error: ' + lastQueueError : '');
    document.getElementById('uploadSummary').className = lastQueueError ? 'error-box' : 'ok-box';
    const rows = [];
    Object.keys(photosBySku).sort().forEach((sku) => {
      (photosBySku[sku] || []).forEach((ph, idx) => {
        const st = photoStatusLabel(ph.id);
        const row = uploadState[ph.id] || {};
        const shownName = (row.adoptedLegacy && row.filename) ? row.filename : photoFilenameFor(sku, idx);
        rows.push('<div class="upload-row"><div><strong>' + escapeHtml(sku) + '</strong><div class="photo-thumb-meta">' + escapeHtml(shownName) + '</div>' +
          (row.lastError ? '<div class="error-box">' + escapeHtml(row.lastError) + '</div>' : '') +
          '</div><div class="photo-status ' + st.cls + '">' + st.text + '</div></div>');
      });
    });
    document.getElementById('uploadList').innerHTML = rows.length ? rows.join('') : '<p style="color:var(--text-muted);">No photos yet.</p>';
  }

  function openSettingsScreen() {
    viewMode = 'settings';
    updateViewModeUI();
    renderSettingsScreen();
  }

  function renderSettingsScreen() {
    document.getElementById('folderPathInput').value = settings.folderPath || DEFAULT_FOLDER;
    document.getElementById('appKeyInput').value = settings.appKey || '';
    const box = document.getElementById('dropboxStatusBox');
    if (settings.mockDropbox) box.textContent = 'Mock Dropbox is on for testing. Real Dropbox is not used.';
    else if (auth && auth.access_token) box.textContent = 'Connected. Token is stored only on this device.';
    else box.textContent = 'Not connected. Photos stay on this phone until you connect Dropbox.';
  }

  function saveSettings() {
    settings.folderPath = normalizeFolder(document.getElementById('folderPathInput').value);
    settings.appKey = document.getElementById('appKeyInput').value.trim();
    saveSettingsLocal();
    showToast('Settings saved');
    renderSettingsScreen();
  }

  async function connectDropbox() {
    saveSettings();
    if (settings.mockDropbox) {
      showToast('Mock Dropbox connected');
      enqueueExistingPhotos();
      return;
    }
    if (!settings.appKey) { alert('Paste the Dropbox app key first.'); return; }
    await DropboxStocktake.startPkce(settings.appKey, redirectUri());
  }

  async function disconnectDropbox() {
    if (auth && auth.access_token && !settings.mockDropbox) await DropboxStocktake.revokeToken(auth.access_token);
    auth = null;
    saveAuth();
    dropboxClient = null;
    showToast('Disconnected Dropbox on this device');
    renderSettingsScreen();
    refreshAll();
  }

  async function handleOauthReturn() {
    const params = new URLSearchParams(location.search);
    if (!params.get('code')) return;
    try {
      loadSettings();
      const token = await DropboxStocktake.finishPkce(settings.appKey, redirectUri(), params);
      auth = {
        access_token: token.access_token,
        refresh_token: token.refresh_token || '',
        expires_at: Date.now() + ((token.expires_in || 14400) * 1000)
      };
      saveAuth();
      history.replaceState({}, '', location.pathname);
      showToast('Dropbox connected');
    } catch (e) {
      alert('Dropbox sign-in failed: ' + e.message);
    }
  }

  document.getElementById('searchInput').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    document.getElementById('clearSearchBtn').style.display = searchQuery ? 'inline-flex' : 'none';
    if (viewMode !== 'list') viewMode = 'list';
    updateViewModeUI();
    renderProductList();
  });

  window.addEventListener('online', () => processUploadQueue());
  window.addEventListener('offline', () => refreshAll());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) processUploadQueue(); });
  setInterval(() => processUploadQueue(), 20000);

  // Expose UI handlers used by inline HTML.
  Object.assign(window, {
    showListView, focusSearch, clearSearch, setFilter, selectProduct, stepProduct,
    flagDiscrepancy, unflagDiscrepancy, updateDiscrepancyNote, setQty, setQtyLive, adjustQty, resetVariantQty, copySku,
    handleFilesSelected, removePhoto, replacePhoto, movePhoto, handleDragOver, handleDragLeave, handleDrop,
    openLightbox, closeLightbox, openExportModal, closeExportModal, downloadSingleSkuPhotos, savePhotosToFolderPicker, downloadPhotosZip,
    exportShopifyProductsCSV, exportShopifyInventoryCSV, exportChangedOnlyCSV, exportDiscrepanciesCSV, exportAddedProductsCSV,
    exportSessionBackupJSON, resetAllEdits, openAddProductScreen, openEditProduct, addAnotherColour, saveAddProduct, deleteCustomProduct,
    openUploadScreen, openSettingsScreen, saveSettings, connectDropbox, disconnectDropbox, retryUploads, enqueueExistingPhotos,
    decodeSkuFromFilename, getPhotoExportFilename, fileMatchesSku, processUploadQueue
  });

  (async function init() {
    loadSettings();
    loadAuth();
    await handleOauthReturn();
    await loadSavedState();
    if (settings.mockDropbox) DropboxStocktake.MockDropbox.ensureFolder(normalizeFolder(settings.folderPath));
    for (const sku of Object.keys(photosBySku)) await syncSkuFilenames(sku);
    updateStats();
    viewMode = 'list';
    updateViewModeUI();
    renderProductList();
    renderDetailPane();
    if (isDropboxReady()) {
      await enqueueExistingPhotos();
    }
  })();
})();
