import { describe, expect, it } from "vitest";
import { artistLiveEvents } from "@/data/live-events";
import { mergeArtistEvents, parseRaEvents, safeSoundCloudTracks } from "@/lib/artist-connect-data";
import { groupArtistEvents } from "@/lib/artist-events";

const soap = (body: string) => '<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><GetEventsResponse><GetEventsResult>' + body + '</GetEventsResult></GetEventsResponse></soap:Body></soap:Envelope>';
const row = (id: number, title: string, date: string, extra = "") => '<Event><EventID>' + id + '</EventID><EventTitle>' + title + '</EventTitle><EventDate>' + date + '</EventDate><VenueName>Test venue</VenueName>' + extra + '</Event>';

describe("Artist Connect", () => {
  it("accepts bounded legacy XML event rows and makes canonical source links", () => {
    const events = parseRaEvents(soap("<NewDataSet>" + row(123, "Test &amp; Bass", "2026-12-05T22:00:00") + "</NewDataSet>"));
    expect(events?.[0]).toMatchObject({ title: "Test & Bass", date: "2026-12-05", sourceUrl: "https://ra.co/events/123" });
  });

  it("keeps the curated poster and manual information when RA returns the same event", () => {
    const synced = parseRaEvents(soap(row(2569336, "Different title", "2026-11-20"))) ?? [];
    expect(mergeArtistEvents(artistLiveEvents, synced)).toEqual(artistLiveEvents);
  });

  it("filters private, cancelled and invalid date entries", () => {
    expect(parseRaEvents(soap(row(12, "Private", "2026-12-05", "<Private>true</Private>") + row(13, "Cancelled", "2026-12-05", "<Status>cancelled</Status>")))).toEqual([]);
    expect(parseRaEvents(soap(row(12, "Invalid date", "2026-02-30")))).toBeNull();
  });

  it("rejects malformed, DTD-bearing and SOAP fault responses", () => {
    expect(parseRaEvents("<!DOCTYPE x SYSTEM 'file:///etc/passwd'>" + soap(""))).toBeNull();
    expect(parseRaEvents("<soap:Fault/>")).toBeNull();
    expect(parseRaEvents("<GetEventsResult><event></GetEventsResult>")).toBeNull();
  });

  it("recognises an empty GetEventsResult", () => {
    expect(parseRaEvents(soap(""))).toEqual([]);
  });

  it("only lists public links on the artist's verified SoundCloud profile", () => {
    const good = { title: "Test", sharing: "public", permalink_url: "https://soundcloud.com/krix17/test" };
    expect(safeSoundCloudTracks({ collection: [
      good, good, { ...good, title: "Private", sharing: "private" },
      { ...good, permalink_url: "https://evil.example/krix17/test" },
      { ...good, permalink_url: "https://soundcloud.com/other/test" },
    ] })).toEqual([{ title: "Test", url: good.permalink_url }]);
  });

  it("moves the completed anniversary into the archive", () => {
    const groups = groupArtistEvents(artistLiveEvents, new Date("2026-11-21T04:01:00+11:00"));
    expect(groups.upcoming.some((e) => e.id === "monde-soniq-one-year-2026")).toBe(false);
    expect(groups.past.some((e) => e.id === "monde-soniq-one-year-2026")).toBe(true);
  });
});
