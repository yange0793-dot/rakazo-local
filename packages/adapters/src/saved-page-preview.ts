import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import { pageViewerDocument, withSandboxedArtifactCsp } from "@rakazo/core";
import { buildPageRuntime } from "@rakazo/page-kit/runtime-build";

export const PAGE_PREVIEW_VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;

export type SavedPageViewport = keyof typeof PAGE_PREVIEW_VIEWPORTS;

const TIMEOUT_MS = 10_000;
const STEP_MS = 2_500;
const TEXT_LIMIT = 1_200;
const MAC_BROWSER = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHELL_URL = "https://rakazo-page-preview.invalid/";
const SHELL = '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">';

function previewBrowser(): string | undefined {
  const executable =
    process.env.PAGE_PREVIEW_CHROMIUM_PATH?.trim() ||
    (process.platform === "darwin" ? MAC_BROWSER : undefined);
  if (!executable || !isAbsolute(executable)) return undefined;
  try {
    accessSync(executable, constants.X_OK);
    return executable;
  } catch {
    return undefined;
  }
}

let pageRuntime: Promise<string> | undefined;
function previewRuntime() {
  pageRuntime ??= buildPageRuntime().catch((error) => {
    pageRuntime = undefined;
    throw error;
  });
  return pageRuntime;
}

type PreviewInput = {
  code: string;
  viewport: SavedPageViewport;
  controlLabel?: string;
  signal: AbortSignal;
};

type PreviewResult =
  | { error: string }
  | {
      image: string;
      visibleText: string;
      control?: { label: string; clicked: true; visibleTextChanged: boolean };
    };

/** Run the same page document as the viewer, with no app session or host actions wired in. */
export async function renderSavedPagePreview(input: PreviewInput): Promise<PreviewResult> {
  const executablePath = previewBrowser();
  if (!executablePath) {
    return { error: "The isolated page renderer is unavailable on this server." };
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([input.signal, timeout]);
  try {
    signal.throwIfAborted();
    const [{ chromium }, runtime] = await Promise.all([
      import("playwright-core"),
      previewRuntime(),
    ]);
    signal.throwIfAborted();
    const browser = await chromium.launch({
      executablePath,
      chromiumSandbox: true,
      timeout: TIMEOUT_MS,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        SystemRoot: process.env.SystemRoot,
      },
      args: [
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
      proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
    });
    const stop = () => void browser.close().catch(() => undefined);
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      const viewport = PAGE_PREVIEW_VIEWPORTS[input.viewport];
      const context = await browser.newContext({
        viewport,
        screen: viewport,
        deviceScaleFactor: 1,
        isMobile: input.viewport === "mobile",
        hasTouch: input.viewport === "mobile",
        acceptDownloads: false,
        serviceWorkers: "block",
        offline: true,
      });
      context.setDefaultTimeout(STEP_MS);
      const page = await context.newPage();
      // A synthetic top-level origin gives Chromium a site for its opaque srcdoc child.
      // Fulfill the first shell load locally; no URL, including this one, can reach the network.
      let shellServed = false;
      await context.route("**/*", (route) => {
        const request = route.request();
        if (
          !shellServed &&
          request.url() === SHELL_URL &&
          request.isNavigationRequest() &&
          request.frame() === page.mainFrame()
        ) {
          shellServed = true;
          return route.fulfill({ contentType: "text/html", body: SHELL });
        }
        return route.abort();
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const errors: string[] = [];
      page.on("pageerror", (error) => {
        if (errors.length < 3) errors.push(error.message.slice(0, TEXT_LIMIT));
      });
      page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
      await page.goto(SHELL_URL, { waitUntil: "domcontentloaded" });
      const html = withSandboxedArtifactCsp(
        pageViewerDocument({
          runtime,
          code: input.code,
          theme: "light",
          touch: input.viewport === "mobile",
          errorTitle: "This page couldn't be shown.",
        }),
      );
      await page.evaluate((srcdoc) => {
        document.body.style.margin = "0";
        const frame = document.createElement("iframe");
        frame.setAttribute("sandbox", "allow-scripts");
        frame.referrerPolicy = "no-referrer";
        frame.style.cssText = "display:block;border:0;width:100vw;height:100vh";
        frame.srcdoc = srcdoc;
        document.body.append(frame);
      }, html);
      const frame = page.frameLocator("iframe");
      const root = frame.locator("#root");
      // Wait for React's commit, including a page that renders a text node instead of an element.
      try {
        await frame.locator("#root:not(:empty)").waitFor({ state: "attached" });
      } catch {
        signal.throwIfAborted();
        return { error: errors[0] ?? "The page produced no rendered content." };
      }
      const visibleText = () =>
        root.evaluate(
          // biome-ignore lint/performance/useDomNodeTextContent: verify rendered, not hidden, text.
          (node, limit) => (node as HTMLElement).innerText.trim().slice(0, limit),
          TEXT_LIMIT,
        );
      const readRenderError = async () => {
        const panel = frame.locator(".rk-error pre").first();
        return (await panel.count())
          ? (await panel.textContent())?.slice(0, TEXT_LIMIT) || "A page section could not render."
          : errors[0];
      };
      const initialError = await readRenderError();
      if (initialError) return { error: initialError };
      const before = await visibleText();
      const label = input.controlLabel;
      if (label) {
        try {
          await frame.getByRole("button", { name: label, exact: true }).click();
        } catch {
          signal.throwIfAborted();
          return { error: "The requested button is missing, ambiguous, or not actionable." };
        }
      }
      // The first post-click frame can still be the frame before the update was painted.
      await root.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      const after = label ? await visibleText() : before;
      const image = await page.screenshot({ type: "jpeg", quality: 80, timeout: STEP_MS });
      const finalError = await readRenderError();
      signal.throwIfAborted();
      if (finalError) return { error: finalError };
      if (page.url() !== SHELL_URL || page.frames()[1]?.url() !== "about:srcdoc") {
        return { error: "The page tried to leave its isolated preview." };
      }
      return {
        image: image.toString("base64"),
        visibleText: after,
        ...(label
          ? { control: { label, clicked: true, visibleTextChanged: before !== after } }
          : {}),
      };
    } finally {
      signal.removeEventListener("abort", stop);
      await browser.close().catch(() => undefined);
    }
  } catch {
    input.signal.throwIfAborted();
    return {
      error: timeout.aborted
        ? "The isolated page preview timed out."
        : "The isolated page renderer could not complete this preview.",
    };
  }
}
