import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchStealthBrowserPage, type StealthBrowserSession } from "../browser.js";
import { currentPageStatus, submittedFormStatus } from "./detection.js";

const RELOAD = "<script>setTimeout(() => location.reload(), 50)</script>";

/** A form that stays on its page, asks each address in turn, and then says that it found nothing. */
const inPage = (...addresses: string[]) => `<button>Search</button><script>
  document.querySelector("button").onclick = async () => {
    for (const address of ${JSON.stringify(addresses)}) await fetch(address, { method: "POST" }).catch(() => {});
    document.body.textContent = "No records found";
    document.title = "Done";
  };
</script>`;

/** What each address answers, in order. The last answer repeats. */
const ANSWERS: Record<string, Array<[status: number, title: string, body?: string]>> = {
  "/solved": [[503, "Just a moment...", RELOAD], [200, "Results"]],
  "/outage": [[403, "Just a moment...", RELOAD], [503, "Service Unavailable"]],
  "/form": [[200, "Form", '<form method="post" action="/answer"><button>Search</button></form>']],
  "/answer": [[503, "Down", "No records found"]],
  "/missing": [[404, "Not found"]],
  "/app-down": [[200, "App", inPage("/api/down", "/api/ok")]],
  "/app-empty": [[200, "App", inPage("/api/ok", "/missing")]],
  "/app-retry": [[200, "App", inPage("/api/retry", "/api/retry")]],
  "/app-check": [[200, "App", inPage("/cdn-cgi/check", "/api/ok")]],
  "/app-cut": [[200, "App", inPage("/api/cut", "/api/ok")]],
  "/app-forbidden": [[403, "App", inPage("/api/ok")]],
  "/form-tracked": [
    [200, "Form", `<form method="post" action="/answer" onsubmit="fetch('/api/ok', { keepalive: true })"><button>Search</button></form>`],
  ],
  "/api/down": [[503, ""]],
  "/api/ok": [[200, ""]],
  "/api/retry": [[503, ""], [200, ""]],
  "/cdn-cgi/check": [[401, ""]],
};

describe("Spec 036 AC-1: the status of the page that a real browser shows", () => {
  let server: Server;
  let session: StealthBrowserSession;
  const visits = new Map<string, number>();

  beforeAll(async () => {
    server = createServer((req, res: ServerResponse) => {
      const answers = ANSWERS[req.url!] ?? [[204, ""]];
      const visit = visits.get(req.url!) ?? 0;
      visits.set(req.url!, visit + 1);
      const [status, title, body = ""] = answers[Math.min(visit, answers.length - 1)]!;
      if (req.url === "/api/cut") return void req.socket.destroy();
      res.writeHead(status, { "content-type": "text/html" }).end(`<title>${title}</title><body>${body}</body>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    session = await launchStealthBrowserPage();
  }, 60_000);

  // Closing the browser took up to 23 seconds while all other tests were running.
  afterAll(async () => {
    await session?.browser.close();
    await new Promise((resolve) => server.close(resolve));
  }, 60_000);

  it.each([
    ["a solved challenge", "/solved", 503, "Results", 200],
    ["an outage after a challenge", "/outage", 403, "Service Unavailable", 503],
    ["a form that fails", "/form", 200, "Down", 503],
    ["a page that does not exist", "/missing", 404, "Not found", 404],
  ])("%s", async (_name, path, firstStatus, lastTitle, expected) => {
    const { page } = session;
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
    expect((await page.goto(url))!.status()).toBe(firstStatus);
    if (path === "/form") await page.click("button");
    await page.waitForFunction((title) => document.title === title, lastTitle);
    expect(await currentPageStatus(page)).toBe(expected);
  }, 30_000);

  it.each([
    ["loads a page that fails", "/form", "Down", 503],
    ["loads a page that fails while another request works", "/form-tracked", "Down", 503],
    ["works on a page that came with HTTP 403", "/app-forbidden", "Done", 200],
    ["fails in the background", "/app-down", "Done", 503],
    ["gets no answer in the background", "/app-cut", "Done", 0],
    ["finds nothing", "/app-empty", "Done", 200],
    ["works when it is sent again", "/app-retry", "Done", 200],
    ["works although a Cloudflare check fails", "/app-check", "Done", 200],
  ])("a form that %s", async (_name, path, lastTitle, expected) => {
    const { page } = session;
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
    const status = await submittedFormStatus(page, async () => {
      await page.click("button");
      await page.waitForFunction((title) => document.title === title, lastTitle);
    });
    expect(status).toBe(expected);
    for (const event of ["response", "requestfailed", "framenavigated"]) expect(page.listenerCount(event)).toBe(0);
  }, 30_000);

  it("counts a page that cannot be read as not loaded", async () => {
    const closed = { evaluate: async () => Promise.reject(new Error("The page was closed.")) };
    expect(await currentPageStatus(closed)).toBe(0);
  });
});
