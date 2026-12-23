import { describe, expect, it } from "vitest";
import { parseOverrides } from "../hijri/overrides.js";
import { runScanner, type ScannerOptions } from "./scanner.js";
import type { FetchLike, SourceConfig } from "./sources.js";

const sources: SourceConfig[] = [{ name: "Test Feed", url: "https://feed.test/rss" }];
const maghribFor = (): Date => new Date("2025-03-29T18:30:00+05:00");

function rss(
  items: { title: string; link: string; publisher: string; pubDate?: string; summary?: string }[],
): string {
  const entries = items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.link}</link>` +
        `<source url="${item.link}">${item.publisher}</source>` +
        `${item.pubDate === undefined ? "" : `<pubDate>${item.pubDate}</pubDate>`}` +
        `<description>${item.summary ?? item.title}</description></item>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Test</title>${entries}</channel></rss>`;
}

function fetchReturning(xml: string): FetchLike {
  return async () => new Response(xml, { status: 200 });
}

const baseline = parseOverrides({
  coverage_start: "2025-03-01",
  months: { "1446-09-01": { date: "2025-03-01", sources: ["https://example.com/a"] } },
});

function options(overrides: ScannerOptions["overrides"], fetchImpl: FetchLike, now = new Date("2025-03-29T20:00:00+05:00")): ScannerOptions {
  return { overrides, fetchImpl, maghribFor, now, sources };
}

const dawn = { title: "Ruet-e-Hilal announces Ramadan will begin on March 30", link: "https://dawn.com/a", publisher: "Dawn" };
const geo = { title: "Hilal committee: Ramadan begins March 30", link: "https://geo.tv/b", publisher: "Geo" };
const bothAnnounceMarch30 = [dawn, geo];

describe("runScanner", () => {
  it("reports no baseline when the record is empty", async () => {
    const empty = parseOverrides({ coverage_start: null, months: {} });
    expect((await runScanner(options(empty, fetchReturning("")))).status).toBe("no-baseline");
  });

  it("is not due outside the polling window", async () => {
    const outcome = await runScanner(options(baseline, fetchReturning(""), new Date("2025-03-10T12:00:00+05:00")));
    expect(outcome.status).toBe("not-due");
  });

  it("reports overdue once the window closes without a confirmation", async () => {
    const outcome = await runScanner(options(baseline, fetchReturning(""), new Date("2025-04-01T12:00:00+05:00")));
    expect(outcome).toMatchObject({ status: "overdue", latest: "2025-03-31" });
    if (outcome.status === "overdue") {
      expect(outcome.expected).toEqual({ year: 1446, month: 10, day: 1 });
    }
  });

  it("proposes when two independent publishers agree", async () => {
    const outcome = await runScanner(options(baseline, fetchReturning(rss(bothAnnounceMarch30))));
    expect(outcome).toMatchObject({ status: "proposed" });
    if (outcome.status === "proposed") {
      expect(outcome.proposal.gregorian).toBe("2025-03-30");
      expect(outcome.proposal.hijriKey).toBe("1446-10-01");
      expect(outcome.sourcesQueried.map((source) => source.name)).toEqual(["Test Feed"]);
    }
  });

  it("ignores unrelated news from a general feed", async () => {
    const noise = {
      title: "Winding up PASSCO: Govt to dispose of 1m MT of wheat stock",
      link: "https://www.brecorder.com/news/passco",
      publisher: "Business Recorder",
      summary: "The committee approved the plan and the sale starts now.",
    };
    const outcome = await runScanner(
      options(
        baseline,
        fetchReturning(rss([...bothAnnounceMarch30, noise])),
        new Date("2025-03-30T10:00:00+05:00"),
      ),
    );
    expect(outcome.status).toBe("proposed");
    if (outcome.status === "proposed") {
      expect(outcome.proposal.sources).not.toContain("https://www.brecorder.com/news/passco");
    }
  });

  it("proposes when publishers name the month but never say committee", async () => {
    const app = { title: "Shawwal moon sighted in Pakistan, first day to fall on March 31", link: "https://app.com.pk/a", publisher: "| Associated Press Of Pakistan" };
    const hd = { title: "Shawwal moon sighted, first day to fall on Monday", link: "https://24newshd.tv/b", publisher: "24 News HD" };
    const outcome = await runScanner(options(baseline, fetchReturning(rss([app, hd]))));
    expect(outcome).toMatchObject({ status: "proposed" });
    if (outcome.status === "proposed") expect(outcome.proposal.gregorian).toBe("2025-03-31");
  });

  it("reports near misses when an announcement has no readable date", async () => {
    const vague = { title: "Ruet-e-Hilal Committee to announce Shawwal moon tonight", link: "https://dawn.com/x", publisher: "Dawn" };
    const outcome = await runScanner(options(baseline, fetchReturning(rss([vague]))));
    expect(outcome.status).toBe("no-announcement");
    if (outcome.status === "no-announcement") {
      expect(outcome.sightings).toEqual([]);
      expect(outcome.nearMisses).toHaveLength(1);
      expect(outcome.nearMisses[0]?.title).toContain("Shawwal");
    }
  });

  it("ignores a stale announcement from outside the polling window", async () => {
    const stale = { title: "Ruet-e-Hilal announces Ramadan will begin on March 30", link: "https://dawn.com/old", publisher: "Dawn", pubDate: "2024-03-29T20:00:00+05:00" };
    const fresh = { title: "Ruet-e-Hilal: Ramadan begins March 30", link: "https://geo.tv/new", publisher: "Geo", pubDate: "2025-03-29T20:00:00+05:00" };
    const outcome = await runScanner(options(baseline, fetchReturning(rss([stale, fresh]))));
    expect(outcome.status).toBe("no-announcement");
    if (outcome.status === "no-announcement") {
      expect(outcome.sightings.map((s) => s.publisher)).toEqual(["Geo"]);
      expect(outcome.articlesInWindow).toBe(1);
    }
  });

  it("does not propose on a single publisher", async () => {
    const single = [dawn, { ...geo, publisher: "Dawn" }];
    const outcome = await runScanner(options(baseline, fetchReturning(rss(single))));
    expect(outcome.status).toBe("no-announcement");
  });

  it("still proposes when one source fails", async () => {
    const twoSources: SourceConfig[] = [...sources, { name: "Broken", url: "https://broken.test/rss" }];
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("broken")) throw new Error("network down");
      return new Response(rss(bothAnnounceMarch30), { status: 200 });
    };
    const outcome = await runScanner({ ...options(baseline, fetchImpl), sources: twoSources });
    expect(outcome.status).toBe("proposed");
  });

  it("reports fetch-failed when every source fails", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error("network down");
    };
    const outcome = await runScanner(options(baseline, fetchImpl));
    expect(outcome.status).toBe("fetch-failed");
  });

  // End-to-end sandbox against a real announcement: the 1 Rabi al-Awwal 1448
  // (2026-08-15) decision. The record ends at Safar 1448 (2026-07-16), the two
  // winning headlines name the month but never say "committee", and the moon
  // was not sighted, so the month runs 30 days.
  it("proposes the real Rabi al-Awwal 1448 start from the actual headlines", async () => {
    const rabiOverrides = parseOverrides({
      coverage_start: "2026-06-17",
      months: {
        "1448-01-01": { date: "2026-06-17", sources: ["https://example.com/muharram"] },
        "1448-02-01": { date: "2026-07-16", sources: ["https://example.com/safar"] },
      },
    });
    const items = [
      {
        title: "Rabi ul Awal moon not sighted, Eid Milad un Nabi to fall on Aug 26",
        link: "https://www.app.com.pk/national/rabi-ul-awal-moon-not-sighted-eid-milad-un-nabi-to-fall-on-aug-26/",
        publisher: "Associated Press Of Pakistan",
        pubDate: "Thu, 13 Aug 2026 20:00:00 +0500",
      },
      {
        title: "Rabi ul Awal moon not sighted, Eid Milad un Nabi to fall on August 26",
        link: "https://www.geo.tv/latest/677497-rabi-ul-awal-moon-not-sighted",
        publisher: "Geo News",
        pubDate: "Thu, 13 Aug 2026 20:11:00 +0500",
      },
    ];
    const outcome = await runScanner({
      overrides: rabiOverrides,
      fetchImpl: fetchReturning(rss(items)),
      maghribFor: () => new Date("2026-08-13T19:10:00+05:00"),
      now: new Date("2026-08-13T20:30:00+05:00"),
      sources,
    });
    expect(outcome).toMatchObject({ status: "proposed" });
    if (outcome.status === "proposed") {
      expect(outcome.proposal.gregorian).toBe("2026-08-15");
      expect(outcome.proposal.hijriKey).toBe("1448-03-01");
    }
  });
});
