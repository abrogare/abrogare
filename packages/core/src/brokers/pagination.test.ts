import { describe, expect, it } from "vitest";
import { collectPaginatedCandidates, extractNextPageUrl } from "./pagination.js";
import type { SearchCandidate } from "./matching.js";

describe("Spec 023 AC-1: Multi-Page Search Pagination Engine", () => {
  it("extracts same-origin HTTPS next-page links across rel=next, aria-label, and text anchors", () => {
    expect(
      extractNextPageUrl(
        `<html><head><link rel="next" href="/john-smith?page=2"></head></html>`,
        "https://www.usphonebook.com/john-smith",
      ),
    ).toBe("https://www.usphonebook.com/john-smith?page=2");

    expect(
      extractNextPageUrl(
        `<html><body><nav class="pagination"><a href="/john-smith/page/2" aria-label="Next Page">2</a></nav></body></html>`,
        "https://www.usphonebook.com/john-smith",
      ),
    ).toBe("https://www.usphonebook.com/john-smith/page/2");

    expect(
      extractNextPageUrl(
        `<html><body><a href="https://www.usphonebook.com/john-smith?p=3#results">Next »</a></body></html>`,
        "https://www.usphonebook.com/john-smith?p=2",
      ),
    ).toBe("https://www.usphonebook.com/john-smith?p=3");
  });

  it("rejects cross-origin, non-HTTPS, credential-bearing, javascript:, and self-loop pagination links", () => {
    const base = "https://www.usphonebook.com/john-smith?page=1";
    const hostileHtml = `
      <html><body>
        <a rel="next" href="https://evil.example/john-smith?page=2">Next</a>
        <a class="next" href="http://www.usphonebook.com/john-smith?page=2">Next</a>
        <a aria-label="Next" href="https://user:pass@example.com/john-smith?page=2">Next</a>
        <a href="javascript:alert(1)">Next</a>
        <a href="https://www.usphonebook.com/john-smith?page=1#top">Next</a>
      </body></html>
    `;
    expect(extractNextPageUrl(hostileHtml, base)).toBeNull();
  });

  it("collects and deduplicates all candidates across multiple pages up to maxPages and detects cycles", async () => {
    const pages: Record<string, string> = {
      "https://www.examplebroker.test/smith": `
        <div data-id="c1">Smith 1</div><div data-id="c2">Smith 2</div>
        <a rel="next" href="/smith?page=2">Next</a>`,
      "https://www.examplebroker.test/smith?page=2": `
        <div data-id="c2">Smith 2 dup</div><div data-id="c3">Smith 3</div>
        <a rel="next" href="/smith?page=3">Next</a>`,
      "https://www.examplebroker.test/smith?page=3": `
        <div data-id="c4">Smith 4</div>
        <a rel="next" href="/smith">Next</a>`, // cycle back to page 1!
    };

    const parsePage = (html: string): SearchCandidate[] => {
      const ids = [...html.matchAll(/data-id="([^"]+)"/g)].map((m) => m[1]!);
      return ids.map((candidateId) => ({ candidateId, observedName: `Name ${candidateId}` }));
    };

    const res = await collectPaginatedCandidates({
      initialUrl: "https://www.examplebroker.test/smith",
      fetchPage: async (url) => ({ html: pages[url] ?? "" }),
      parsePage,
      maxPages: 5,
    });

    expect(res.pagesFetched).toBe(3);
    expect(res.stoppedReason).toBe("cycle_detected");
    expect(res.candidates.map((c) => c.candidateId)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("degrades non-fatally when page 2 fails (rate limit / WAF) while preserving all page 1 candidates", async () => {
    const res = await collectPaginatedCandidates({
      initialUrl: "https://www.examplebroker.test/smith",
      fetchPage: async (_url, pageNum) => {
        if (pageNum === 1) {
          return {
            html: `<div data-id="p1-a"></div><div data-id="p1-b"></div><a rel="next" href="/smith?page=2">Next</a>`,
          };
        }
        throw new Error("HTTP 429 rate limited");
      },
      parsePage: (html) =>
        [...html.matchAll(/data-id="([^"]+)"/g)].map((m) => ({
          candidateId: m[1]!,
          observedName: "Smith",
        })),
      maxPages: 5,
    });

    expect(res.pagesFetched).toBe(1);
    expect(res.stoppedReason).toBe("next_page_error");
    expect(res.candidates.map((c) => c.candidateId)).toEqual(["p1-a", "p1-b"]);
  });

  it("propagates page 1 errors cleanly without swallowing initial search failures", async () => {
    await expect(
      collectPaginatedCandidates({
        initialUrl: "https://www.examplebroker.test/smith",
        fetchPage: async () => {
          throw new Error("ANTIBOT_BLOCKED");
        },
        parsePage: () => [],
      }),
    ).rejects.toThrow("ANTIBOT_BLOCKED");
  });
});
