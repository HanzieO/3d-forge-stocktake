# 3d Forge Stock-Take App

Internal stock-take and photo-capture tool for 3d Forge. Open the live page on a phone or computer, search the catalogue, adjust quantities, add missing products, and attach photos. Quantities, flags, added products and photos stay in that browser (IndexedDB and localStorage). Photos upload to one Dropbox folder after they are taken.

Live site: https://hanzieo.github.io/3d-forge-stocktake/

This repo is published so the app can be served over HTTPS (needed for the camera and local storage). The page is marked `noindex` and `robots.txt` disallows crawlers. Product names, SKUs and prices are the same data already on the public Shopify store. Do not commit API tokens, Dropbox tokens, stock counts or photos.

## Photo names

Each photo is a JPEG in one flat folder:

`<SKU>__<NN>__<photoId>.jpg`

- `<SKU>` is the exact variant SKU. Characters that are unsafe in a filename are percent-encoded, so the SKU can be recovered from the name.
- `<NN>` is the photo order for that SKU, starting at `01`.
- `<photoId>` is a stable id for that photo, so a retry or a second device does not overwrite a different picture.

Examples:

- `01KT83FNVYN5ZEJH2S30KE022P__01__ph1a2b3c.jpg`
- `TEMP-3DF-20261225-9K2A__01__ph9f8e7d.jpg`

Photos already in the folder from the previous app, named `<SKU>.jpg` or `<SKU>_<N>.jpg`, are recognised by SKU and content hash. A match is treated as already uploaded and left unchanged: the app does not rename, re-upload, or take ownership of that file. New photos for the same SKU keep the `<SKU>__<NN>__<photoId>.jpg` format and continue the order.

If a photo is deleted in the app, the app deletes that file in Dropbox only when this app uploaded it. Files the app did not upload, including the earlier `<SKU>.jpg` / `<SKU>_<N>.jpg` exports, are left alone. Reordering or replacing a photo renames or replaces only the app's own file.

If Dropbox cannot list the folder, the app uploads nothing on that pass, shows the error on the Uploads screen, and retries later.

## Dropbox setup (once)

A static page can upload to Dropbox with PKCE sign-in. No app secret is stored in this repo.

1. Open https://www.dropbox.com/developers/apps and choose **Create app**.
2. Choose **Scoped access**, then **Full Dropbox** (the photo folder is not an app folder). Name the app something like `3d Forge Stocktake`.
3. On **Permissions**, enable only `files.metadata.read` and `files.content.write`, then submit.
4. On **Settings**, turn **Allow public clients** on.
5. Add these Redirect URIs:
   - `https://hanzieo.github.io/3d-forge-stocktake/`
   - `https://hanzieo.github.io/3d-forge-stocktake/index.html`
   - `https://hanzieo.github.io/3d-forge-stocktake/3d-forge-stocktake.html`
6. Copy the **App key**. Do not copy the app secret into the stock-take app.
7. Open the stock-take app, tap **Settings**, paste the app key, check the folder path, tap **Save settings**, then **Connect Dropbox** and approve access.
8. Use **Disconnect** to remove the token from that phone.

Default folder path: `/Grokbot/Chief of Staff/Print Lab pics - Shopify ready`

Anyone who is not signed in to that Dropbox account cannot see or upload to the folder through this app.

## Added products

Tap **Add product**. Brand, material and colour are required. Leave price, SKU, barcode, weight and diameter blank if unknown. A blank SKU becomes a temporary SKU starting with `TEMP-3DF-`. Use **Save & add another colour** for a pile of the same filament. Added products appear in search and can be edited or deleted. Export them with **Added products draft CSV**. That file uses Shopify's current product CSV columns and `Status=draft`.

Existing-product quantity export is unchanged in purpose: **Existing products CSV**, **Inventory CSV**, and **Changed SKUs only**.

## Fallback photo export

ZIP download and folder save are still available from **Finish & Export**. They are fallbacks. The normal route is the automatic Dropbox upload.
