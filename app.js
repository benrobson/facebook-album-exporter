const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");

const ALBUM_URL = process.argv[2];

if (!ALBUM_URL) {
  console.error("");
  console.error("Missing Facebook album URL.");
  console.error("");
  console.error("Usage:");
  console.error('  node app.js "https://www.facebook.com/media/set/?set=a.123456789&type=3"');
  console.error("");
  process.exit(1);
}

if (!ALBUM_URL.includes("facebook.com")) {
  console.error("This does not look like a Facebook URL.");
  process.exit(1);
}

function getAlbumIdFromUrl(url) {
  const match = url.match(/set=a\.([^&]+)/);
  return match ? match[1] : `album_${Date.now()}`;
}

const ALBUM_ID = getAlbumIdFromUrl(ALBUM_URL);
const OUTPUT_DIR = path.join(__dirname, "downloads", `facebook-album-${ALBUM_ID}`);
const PROFILE_DIR = path.join(__dirname, "facebook-browser-profile");

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeFilename(input) {
  return input
    .replace(/[^a-z0-9.-]/gi, "_")
    .replace(/_+/g, "_")
    .slice(0, 180);
}

function getExtensionFromUrl(url) {
  const cleanUrl = url.split("?")[0];
  const extMatch = cleanUrl.match(/\.(jpg|jpeg|png|webp|gif)/i);
  return extMatch ? extMatch[1].toLowerCase() : "jpg";
}

function downloadFile(url, filepath, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 10) {
      return reject(new Error("Too many redirects"));
    }

    const client = url.startsWith("https:") ? https : http;

    const request = client.get(
      url,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
          Referer: "https://www.facebook.com/",
        },
      },
      (response) => {
        const statusCode = response.statusCode;

        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          const location = response.headers.location;

          if (!location) {
            return reject(new Error("Redirect with no location header"));
          }

          const redirectedUrl = new URL(location, url).toString();
          response.resume();

          return downloadFile(redirectedUrl, filepath, redirectCount + 1)
            .then(resolve)
            .catch(reject);
        }

        if (statusCode !== 200) {
          response.resume();
          return reject(new Error(`HTTP status ${statusCode}`));
        }

        const file = fs.createWriteStream(filepath);
        response.pipe(file);

        file.on("finish", () => file.close(resolve));

        file.on("error", (error) => {
          file.close();
          if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
          reject(error);
        });
      }
    );

    request.on("error", (error) => {
      if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
      reject(error);
    });

    request.setTimeout(45000, () => {
      request.destroy(new Error("Download timed out"));
    });
  });
}

async function collectPhotoPageLinks(page) {
  return await page.evaluate(() => {
    const links = new Set();

    document.querySelectorAll("a[href]").forEach((a) => {
      const href = a.href;

      if (!href) return;

      const isPhotoLink =
        href.includes("/photo") ||
        href.includes("fbid=") ||
        href.includes("set=a.");

      const hasImageInside =
        a.querySelector("img") ||
        a.querySelector('[style*="background-image"]') ||
        a.innerHTML.includes("scontent") ||
        a.innerHTML.includes("fbcdn");

      if (isPhotoLink && hasImageInside) {
        links.add(href.split("&__cft__")[0].split("&__tn__")[0]);
      }
    });

    return Array.from(links);
  });
}

async function collectVisibleImageUrls(page) {
  return await page.evaluate(() => {
    const urls = new Set();

    document.querySelectorAll("img").forEach((img) => {
      const src = img.currentSrc || img.src;

      if (!src) return;

      const isFacebookImage =
        src.includes("fbcdn.net") ||
        src.includes("scontent");

      const usefulSize =
        img.naturalWidth >= 250 &&
        img.naturalHeight >= 250;

      const notIcon =
        !src.includes("emoji") &&
        !src.includes("static") &&
        !src.includes("rsrc.php") &&
        !src.includes("safe_image");

      if (isFacebookImage && usefulSize && notIcon) {
        urls.add(src);
      }
    });

    document.querySelectorAll("[style]").forEach((el) => {
      const style = el.getAttribute("style") || "";
      const matches = style.match(/url\(["']?(https:\/\/[^"')]+)["']?\)/g);

      if (!matches) return;

      matches.forEach((match) => {
        const url = match
          .replace(/^url\(["']?/, "")
          .replace(/["']?\)$/, "");

        if (
          (url.includes("fbcdn.net") || url.includes("scontent")) &&
          !url.includes("emoji") &&
          !url.includes("rsrc.php")
        ) {
          urls.add(url);
        }
      });
    });

    return Array.from(urls);
  });
}

async function scrollAlbumAndCollectLinks(page) {
  const photoLinks = new Set();
  const imageUrls = new Set();

  let unchangedRounds = 0;
  let lastTotal = 0;

  console.log("");
  console.log("Scrolling album and collecting photo links...");
  console.log("");

  for (let i = 0; i < 120; i++) {
    const links = await collectPhotoPageLinks(page);
    const imgs = await collectVisibleImageUrls(page);

    links.forEach((link) => photoLinks.add(link));
    imgs.forEach((img) => imageUrls.add(img));

    const total = photoLinks.size + imageUrls.size;

    console.log(
      `Scroll ${i + 1}: ${photoLinks.size} photo links, ${imageUrls.size} direct image URLs`
    );

    await page.mouse.wheel(0, 2500);
    await sleep(2000);

    if (total === lastTotal) {
      unchangedRounds++;
    } else {
      unchangedRounds = 0;
      lastTotal = total;
    }

    if (unchangedRounds >= 12) {
      console.log("");
      console.log("No new photos found after several scrolls. Stopping scan.");
      break;
    }
  }

  return {
    photoLinks: Array.from(photoLinks),
    directImageUrls: Array.from(imageUrls),
  };
}

async function getBestImageFromPhotoPage(context, photoUrl, index) {
  const page = await context.newPage();

  try {
    console.log(`Opening photo ${index}: ${photoUrl}`);

    await page.goto(photoUrl, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    await sleep(2500);

    const imageUrls = await collectVisibleImageUrls(page);

    const ranked = imageUrls
      .map((url) => {
        const sizeScore =
          (url.match(/\/v\/t\d+\./) ? 100 : 0) +
          (url.includes("scontent") ? 100 : 0) +
          url.length;

        return { url, sizeScore };
      })
      .sort((a, b) => b.sizeScore - a.sizeScore);

    if (ranked.length === 0) {
      return null;
    }

    return ranked[0].url;
  } catch (error) {
    console.log(`Failed to read photo page ${index}: ${error.message}`);
    return null;
  } finally {
    await page.close();
  }
}

async function downloadImages(urls) {
  console.log("");
  console.log(`Downloading ${urls.length} images...`);
  console.log(`Saving to: ${OUTPUT_DIR}`);
  console.log("");

  let downloaded = 0;
  let skipped = 0;
  let failed = 0;

  const manifest = [];

  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];

    try {
      const ext = getExtensionFromUrl(url);
      const filename = safeFilename(
        `facebook_album_${String(i + 1).padStart(4, "0")}.${ext}`
      );

      const filepath = path.join(OUTPUT_DIR, filename);

      if (fs.existsSync(filepath)) {
        skipped++;
        console.log(`Skipped existing: ${filename}`);

        manifest.push({
          index: i + 1,
          filename,
          url,
          status: "skipped_existing",
        });

        continue;
      }

      await downloadFile(url, filepath);

      downloaded++;
      console.log(`Downloaded ${downloaded}/${urls.length}: ${filename}`);

      manifest.push({
        index: i + 1,
        filename,
        url,
        status: "downloaded",
      });
    } catch (error) {
      failed++;
      console.log(`Failed image ${i + 1}: ${error.message}`);

      manifest.push({
        index: i + 1,
        filename: null,
        url,
        status: "failed",
        error: error.message,
      });
    }
  }

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "manifest.json"),
    JSON.stringify(manifest, null, 2)
  );

  console.log("");
  console.log("Done.");
  console.log(`Downloaded: ${downloaded}`);
  console.log(`Skipped: ${skipped}`);
  console.log(`Failed: ${failed}`);
  console.log(`Folder: ${OUTPUT_DIR}`);
}

async function main() {
  console.log("");
  console.log("Facebook Album Downloader");
  console.log("=========================");
  console.log("");
  console.log(`Album URL: ${ALBUM_URL}`);
  console.log(`Album ID: ${ALBUM_ID}`);
  console.log("");

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    channel: "chrome",
    viewport: {
      width: 1400,
      height: 1000,
    },
  });

  const page = await context.newPage();

  console.log("Opening Facebook album...");

  await page.goto(ALBUM_URL, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });

  console.log("");
  console.log("IMPORTANT:");
  console.log("1. Make sure you are logged into Facebook.");
  console.log("2. Make sure the album grid/photos are visible.");
  console.log("3. Press Enter in this terminal when ready.");
  console.log("");

  await new Promise((resolve) => process.stdin.once("data", resolve));

  const { photoLinks, directImageUrls } = await scrollAlbumAndCollectLinks(page);

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "photo-links.json"),
    JSON.stringify(photoLinks, null, 2)
  );

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "direct-image-urls.json"),
    JSON.stringify(directImageUrls, null, 2)
  );

  console.log("");
  console.log(`Found ${photoLinks.length} photo page links.`);
  console.log(`Found ${directImageUrls.length} direct image URLs.`);
  console.log("");

  const finalImageUrls = new Set(directImageUrls);

  for (let i = 0; i < photoLinks.length; i++) {
    const bestImage = await getBestImageFromPhotoPage(
      context,
      photoLinks[i],
      i + 1
    );

    if (bestImage) {
      finalImageUrls.add(bestImage);
      console.log(`Collected full image ${i + 1}/${photoLinks.length}`);
    } else {
      console.log(`No image found from photo page ${i + 1}/${photoLinks.length}`);
    }

    await sleep(800);
  }

  const urls = Array.from(finalImageUrls);

  fs.writeFileSync(
    path.join(OUTPUT_DIR, "final-image-urls.json"),
    JSON.stringify(urls, null, 2)
  );

  if (urls.length === 0) {
    console.log("");
    console.log("No images found.");
    console.log("Make sure the album grid is visible before pressing Enter.");
    await context.close();
    process.exit(0);
  }

  await downloadImages(urls);

  await context.close();
}

main().catch((error) => {
  console.error("");
  console.error("Fatal error:");
  console.error(error);
  process.exit(1);
});