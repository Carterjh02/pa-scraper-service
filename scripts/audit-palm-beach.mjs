import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";

const PARCEL_ID = "00404235000002230";

const TARGET_URL =
  `https://pbcpao.gov/Property/Details?parcelId=${PARCEL_ID}`;

const OUTPUT_DIR = path.resolve(
  "audit-output",
  `palm-beach-${PARCEL_ID}`
);

const EXPECTED = {
  street: "17104 TANGERINE BLVD",
  city: "LOXAHATCHEE",
  zip: "33470",
  owner: "MARKOVICH JOANNE",
  parcel: "00-40-42-35-00-000-2230",
  legalDescription:
    "35-42-40, W 207 FT OF E 656 FT OF S 242.9 FT OF N 2741.9 FT OF SEC",
  municipality: "UNINCORPORATED",
  sketchHeading: "Sketch for Building 1",
};

async function saveJson(filename, data) {
  await fs.writeFile(
    path.join(OUTPUT_DIR, filename),
    JSON.stringify(data, null, 2),
    "utf8"
  );
}

async function main() {
  await fs.mkdir(OUTPUT_DIR, {
    recursive: true,
  });

  const browser = await chromium.launch({
    headless: false,
  });

  const context = await browser.newContext({
    viewport: {
      width: 1440,
      height: 1000,
    },
  });

  const page = await context.newPage();

  const networkResponses = [];
  const failedRequests = [];
  const browserErrors = [];
  const pendingResponses = new Set();

  let responseCounter = 0;

  /*
   * Capture network requests that may contain
   * property data or building sketches.
   */

  page.on("response", (response) => {
    const task = (async () => {
      const url = response.url();
      const headers = response.headers();
      const contentType =
        headers["content-type"] || "";

      const resourceType =
        response.request().resourceType();

      const relevant =
        ["image", "xhr", "fetch"].includes(resourceType) ||
        /sketch|building|parcel|property|drawing/i.test(url);

      if (!relevant) {
        return;
      }

      const record = {
        url,
        status: response.status(),
        resourceType,
        contentType,
      };

      networkResponses.push(record);

      if (!response.ok()) {
        return;
      }

      const isImage =
        contentType.startsWith("image/");

      const isJson =
        contentType.includes("application/json");

      const isSketchRelated =
        /sketch|drawing|building/i.test(url);

      if (!isImage && !isJson && !isSketchRelated) {
        return;
      }

      try {
        const contentLength = Number(
          headers["content-length"] || 0
        );

        // Avoid downloading excessively large responses.
        if (contentLength > 15 * 1024 * 1024) {
          record.note = "Response exceeds audit size limit";
          return;
        }

        const body = await response.body();

        if (body.length > 15 * 1024 * 1024) {
          record.note = "Response exceeds audit size limit";
          return;
        }

        let extension = "txt";

        if (contentType.includes("png")) {
          extension = "png";
        } else if (
          contentType.includes("jpeg") ||
          contentType.includes("jpg")
        ) {
          extension = "jpg";
        } else if (contentType.includes("svg")) {
          extension = "svg";
        } else if (contentType.includes("gif")) {
          extension = "gif";
        } else if (contentType.includes("webp")) {
          extension = "webp";
        } else if (isJson) {
          extension = "json";
        } else if (
          contentType.includes("application/pdf")
        ) {
          extension = "pdf";
        } else if (contentType.includes("text/html")) {
          extension = "html";
        } else {
          extension = "bin";
        }

        const networkDir = path.join(
          OUTPUT_DIR,
          "network-assets"
        );

        await fs.mkdir(networkDir, {
          recursive: true,
        });

        const filename =
          `response-${++responseCounter}.${extension}`;

        await fs.writeFile(
          path.join(networkDir, filename),
          body
        );

        record.savedFile =
          `network-assets/${filename}`;

        record.bytes = body.length;
      } catch (error) {
        record.captureError = String(error);
      }
    })();

    pendingResponses.add(task);

    task.finally(() => {
      pendingResponses.delete(task);
    });
  });

  page.on("requestfailed", (request) => {
    failedRequests.push({
      url: request.url(),
      resourceType: request.resourceType(),
      error: request.failure()?.errorText,
    });
  });

  page.on("pageerror", (error) => {
    browserErrors.push(String(error));
  });

  try {
    console.log("\nOpening Palm Beach parcel:");
    console.log(TARGET_URL);

    const response = await page.goto(TARGET_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    console.log(
      "Page status:",
      response?.status()
    );

    /*
     * Wait for actual property details rather
     * than capturing HTML prematurely.
     */

    try {
      await page.waitForFunction(
        () =>
          document.body?.innerText
            .toUpperCase()
            .includes("17104 TANGERINE BLVD"),
        null,
        {
          timeout: 30000,
        }
      );

      console.log("Property details detected.");
    } catch {
      console.warn(
        "Expected property address was not detected."
      );
    }

    /*
     * Save the initially rendered HTML.
     */

    await fs.writeFile(
      path.join(OUTPUT_DIR, "parcel-initial.html"),
      await page.content(),
      "utf8"
    );

    /*
     * Scroll through the page to trigger lazy-loaded
     * images and other property details.
     */

    console.log("Checking for lazy-loaded content...");

    let previousHeight = 0;

    for (let i = 0; i < 100; i++) {
      const dimensions = await page.evaluate(() => ({
        scrollY: window.scrollY,
        viewport: window.innerHeight,
        height: document.documentElement.scrollHeight,
      }));

      if (
        dimensions.scrollY + dimensions.viewport >=
          dimensions.height - 5 &&
        dimensions.height === previousHeight
      ) {
        break;
      }

      previousHeight = dimensions.height;

      await page.evaluate(() => {
        window.scrollBy(
          0,
          Math.floor(window.innerHeight * 0.8)
        );
      });

      await page.waitForTimeout(250);
    }

    /*
     * If the sketch section is collapsed, open it
     * manually before continuing.
     */

    console.log("\nReview the open browser.");
    console.log(
      'If necessary, expand the "Sketch for Building 1" section.'
    );
    console.log(
      "Once the building sketch is visible, press Enter here."
    );

    await new Promise((resolve) => {
      process.stdin.resume();

      process.stdin.once("data", () => {
        process.stdin.pause();
        resolve();
      });
    });

    await page.waitForTimeout(1500);

    try {
      await page.waitForLoadState("networkidle", {
        timeout: 10000,
      });
    } catch {
      console.log(
        "Network remained active; continuing audit."
      );
    }

    /*
     * Capture the complete rendered HTML.
     */

    const html = await page.content();
    const bodyText = await page.locator("body").innerText();

    await fs.writeFile(
      path.join(OUTPUT_DIR, "parcel-rendered.html"),
      html,
      "utf8"
    );

    await fs.writeFile(
      path.join(OUTPUT_DIR, "parcel-text.txt"),
      bodyText,
      "utf8"
    );

    /*
     * Inventory images, SVGs, canvases, links,
     * embedded content and background images.
     */

    const inventory = await page.evaluate(() => {
      function rectangle(element) {
        const rect =
          element.getBoundingClientRect();

        return {
          x: rect.x,
          y: rect.y + window.scrollY,
          width: rect.width,
          height: rect.height,
        };
      }

      function nearbyText(element) {
        return (
          element.parentElement?.innerText || ""
        )
          .trim()
          .slice(0, 600);
      }

      function safeSource(value) {
        if (!value) {
          return null;
        }

        if (value.startsWith("data:")) {
          return {
            dataUrl: true,
            length: value.length,
            prefix: value.slice(0, 100),
          };
        }

        return value;
      }

      const images = [...document.images].map(
        (img, index) => ({
          index,
          id: img.id,
          className: img.className,
          alt: img.alt,
          title: img.title,
          src: safeSource(img.getAttribute("src")),
          currentSrc: safeSource(img.currentSrc),
          dataSrc: safeSource(
            img.getAttribute("data-src")
          ),
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          complete: img.complete,
          rectangle: rectangle(img),
          nearbyText: nearbyText(img),
        })
      );

      const svgs = [
        ...document.querySelectorAll("svg"),
      ].map((svg, index) => ({
        index,
        id: svg.id,
        rectangle: rectangle(svg),
        nearbyText: nearbyText(svg),
        markup: svg.outerHTML.slice(0, 2000),
      }));

      const canvases = [
        ...document.querySelectorAll("canvas"),
      ].map((canvas, index) => ({
        index,
        id: canvas.id,
        width: canvas.width,
        height: canvas.height,
        rectangle: rectangle(canvas),
        nearbyText: nearbyText(canvas),
      }));

      const frames = [
        ...document.querySelectorAll("iframe"),
      ].map((frame, index) => ({
        index,
        id: frame.id,
        src: frame.src,
        rectangle: rectangle(frame),
      }));

      const links = [
        ...document.querySelectorAll("a[href]"),
      ]
        .map((link) => ({
          text: link.innerText.trim(),
          href: link.href,
          title: link.title,
        }))
        .filter((link) =>
          /sketch|building|drawing|photo|image/i.test(
            `${link.text} ${link.href} ${link.title}`
          )
        );

      const backgroundImages = [
        ...document.querySelectorAll("body *"),
      ]
        .map((element) => ({
          element,
          backgroundImage:
            getComputedStyle(element).backgroundImage,
        }))
        .filter(
          (item) =>
            item.backgroundImage !== "none"
        )
        .map(({ element, backgroundImage }) => ({
          tag: element.tagName,
          id: element.id,
          backgroundImage: safeSource(backgroundImage),
          rectangle: rectangle(element),
          nearbyText: nearbyText(element),
        }));

      return {
        images,
        svgs,
        canvases,
        frames,
        links,
        backgroundImages,
      };
    });

    await saveJson("asset-inventory.json", inventory);

    /*
     * Save rendered SVG and canvas assets.
     */

    const svgElements = await page.locator("svg").all();

    for (let i = 0; i < svgElements.length; i++) {
      const markup = await svgElements[i].evaluate(
        (element) => element.outerHTML
      );

      await fs.writeFile(
        path.join(OUTPUT_DIR, `svg-${i}.svg`),
        markup,
        "utf8"
      );
    }

    const canvasElements =
      await page.locator("canvas").all();

    for (let i = 0; i < canvasElements.length; i++) {
      try {
        const dataUrl =
          await canvasElements[i].evaluate(
            (canvas) => canvas.toDataURL("image/png")
          );

        const base64 = dataUrl.split(",")[1];

        if (base64) {
          await fs.writeFile(
            path.join(OUTPUT_DIR, `canvas-${i}.png`),
            Buffer.from(base64, "base64")
          );
        }
      } catch (error) {
        console.warn(
          `Could not export canvas ${i}:`,
          String(error)
        );
      }
    }

    /*
     * Save child-frame HTML, if applicable.
     */

    const frames = page.frames();

    for (let i = 0; i < frames.length; i++) {
      if (frames[i] === page.mainFrame()) {
        continue;
      }

      try {
        await fs.writeFile(
          path.join(OUTPUT_DIR, `frame-${i}.html`),
          await frames[i].content(),
          "utf8"
        );
      } catch (error) {
        console.warn(
          `Could not capture frame ${i}:`,
          String(error)
        );
      }
    }

    /*
     * Locate the building sketch section.
     */

    const sketchElements = page.getByText(
      /Sketch for Building 1/i
    );

    const sketchCount =
      await sketchElements.count();

    const sketchSections = [];

    for (let i = 0; i < sketchCount; i++) {
      const section = await sketchElements
        .nth(i)
        .evaluate((element) => ({
          text: element.innerText,
          parentHtml:
            element.parentElement?.outerHTML,
          grandparentHtml:
            element.parentElement
              ?.parentElement?.outerHTML,
        }));

      sketchSections.push(section);
    }

    await saveJson(
      "sketch-sections.json",
      sketchSections
    );

    /*
     * Extract the embedded JSON model used by the
     * existing Palm Beach parser.
     */

    const modelMatch = html.match(
      /var\s+model\s*=\s*(\{[\s\S]*?\});/i
    );

    if (modelMatch) {
      await fs.writeFile(
        path.join(OUTPUT_DIR, "embedded-model-raw.txt"),
        modelMatch[1],
        "utf8"
      );

      try {
        const model = JSON.parse(modelMatch[1]);

        await saveJson(
          "embedded-model.json",
          model
        );

        console.log("Embedded JSON model captured.");
      } catch (error) {
        console.warn(
          "Embedded model could not be parsed:",
          String(error)
        );
      }
    } else {
      console.warn("Embedded JSON model not found.");
    }

    /*
     * Verify the expected property information.
     */

    const normalizedText = bodyText
      .replace(/\s+/g, " ")
      .toUpperCase();

    const validation = Object.entries(EXPECTED).map(
      ([field, expected]) => ({
        field,
        expected,
        found: normalizedText.includes(
          expected
            .replace(/\s+/g, " ")
            .toUpperCase()
        ),
      })
    );

    await saveJson(
      "validation.json",
      validation
    );

    await page.screenshot({
      path: path.join(OUTPUT_DIR, "parcel-full.png"),
      fullPage: true,
      timeout: 60000,
    });

    console.log("\nProperty validation:");
    console.table(validation);

    console.log("\nAssets discovered:");
    console.table({
      images: inventory.images.length,
      svgs: inventory.svgs.length,
      canvases: inventory.canvases.length,
      frames: inventory.frames.length,
      relevantLinks: inventory.links.length,
      sketchSections: sketchCount,
    });
  } finally {
    await Promise.allSettled(
      [...pendingResponses]
    );

    await saveJson(
      "network-responses.json",
      networkResponses
    );

    await saveJson(
      "failed-requests.json",
      failedRequests
    );

    await saveJson(
      "browser-errors.json",
      browserErrors
    );

    await saveJson("audit-summary.json", {
      parcelId: PARCEL_ID,
      requestedUrl: TARGET_URL,
      finalUrl: page.url(),
      capturedAt: new Date().toISOString(),
      networkResponses: networkResponses.length,
      failedRequests: failedRequests.length,
      browserErrors: browserErrors.length,
    });

    await browser.close();

    console.log("\nAudit files saved to:");
    console.log(OUTPUT_DIR);
  }
}

main().catch((error) => {
  console.error("Palm Beach audit failed:", error);
  process.exitCode = 1;
});