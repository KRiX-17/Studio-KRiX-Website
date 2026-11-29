import type { ArtistLiveEvent } from "@/data/live-events";

export type SoundCloudTrack = { title: string; url: string };
export type ArtistConnectData = {
  events: ArtistLiveEvent[];
  tracks: SoundCloudTrack[];
};

function decodeXml(value: string): string {
  return value.replace(/&(?:lt|gt|quot|apos|amp|#x[0-9a-fA-F]{1,6}|#[0-9]{1,7});/g, (entity) => {
    const symbols: Record<string, string> = {
      "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&",
    };
    if (symbols[entity]) return symbols[entity];
    const hex = entity.startsWith("&#x");
    const code = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

function plain(value: unknown, max = 200): string {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
    : "";
}

export function safeSoundCloudTracks(value: unknown): SoundCloudTrack[] {
  const rows = Array.isArray(value) ? value :
    value && typeof value === "object" && "collection" in value && Array.isArray(value.collection)
      ? value.collection : [];
  const tracks: SoundCloudTrack[] = [];
  const seen = new Set<string>();
  for (const item of rows.slice(0, 30)) {
    if (!item || typeof item !== "object" || (item.sharing && item.sharing !== "public")) continue;
    const title = plain(item.title);
    const url = plain(item.permalink_url, 500);
    if (!title || !url) continue;
    try {
      const link = new URL(url);
      if (link.protocol !== "https:" || link.hostname !== "soundcloud.com" ||
          link.username || link.password || link.port ||
          !/^\/krix17\/[a-z0-9_-]+\/?$/i.test(link.pathname)) continue;
      const canonical = link.origin + link.pathname.replace(/\/$/, "");
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      tracks.push({ title, url: canonical });
    } catch { continue; }
    if (tracks.length === 8) break;
  }
  return tracks;
}

type XmlNode = { name: string; text: string; attrs: Record<string, string>; children: XmlNode[] };

/** Bounded XML reader for RA's legacy SOAP/DataSet responses. No DTD, entities or external resources. */
function readXml(xml: string): XmlNode | null {
  if (xml.length > 1_000_000 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) return null;
  const root: XmlNode = { name: "#root", text: "", attrs: {}, children: [] };
  const stack = [root];
  const tokens = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/?[A-Za-z_][\w:.-]*(?:\s[^<>]*?)?\s*\/?>|[^<]+/g;
  let previousEnd = 0;
  let count = 0;
  for (const match of xml.matchAll(tokens)) {
    if (match.index !== previousEnd || ++count > 45_000) return null;
    previousEnd += match[0].length;
    const token = match[0];
    const parent = stack[stack.length - 1];
    if (match[1] !== undefined) { parent.text += match[1]; continue; }
    if (token.startsWith("<!--") || token.startsWith("<?")) continue;
    if (!token.startsWith("<")) { parent.text += decodeXml(token); continue; }
    const name = token.match(/^<\/?([\w:.-]+)/)?.[1].split(":").at(-1)?.toLowerCase();
    if (!name) return null;
    if (token.startsWith("</")) {
      if (stack.length <= 1 || parent.name !== name) return null;
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = Object.create(null);
    for (const attr of token.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      const key = attr[1].split(":").at(-1)?.toLowerCase();
      if (key && key !== "__proto__") attrs[key] = decodeXml(attr[2] ?? attr[3] ?? "");
    }
    const node: XmlNode = { name, text: "", attrs, children: [] };
    parent.children.push(node);
    if (!token.endsWith("/>")) {
      if (stack.length >= 32) return null;
      stack.push(node);
    }
  }
  return stack.length === 1 && previousEnd === xml.length ? root : null;
}

function value(node: XmlNode, names: string[]): string {
  for (const name of names) {
    const attr = node.attrs[name];
    if (attr) return plain(attr, 300);
    const child = node.children.find((item) => item.name === name);
    if (child?.text.trim()) return plain(child.text, 300);
    if (child) {
      const nested = child.children.find((item) => item.name === "name" || item.name === "title");
      if (nested?.text.trim()) return plain(nested.text, 300);
    }
  }
  return "";
}

function eventDate(raw: string): string {
  const date = raw.match(/^(\d{4}-\d{2}-\d{2})(?:T|\s|$)/)?.[1];
  if (!date) return "";
  const test = new Date(date + "T12:00:00Z");
  return Number.isFinite(test.getTime()) && test.toISOString().slice(0, 10) === date ? date : "";
}

export function parseRaEvents(xml: string): ArtistLiveEvent[] | null {
  const root = readXml(xml.trim());
  if (!root) return null;
  const events = new Map<string, ArtistLiveEvent>();
  let resultFound = false;
  let failure = false;
  let recognizedRows = 0;

  function visit(node: XmlNode, insideResult = false, embedded = false) {
    if (node.name === "fault" || node.name === "error") { failure = true; return; }
    const isResult = node.name === "geteventsresult" || node.name === "events" ||
      node.name === "newdataset" || node.name === "dataset" || node.name === "diffgram";
    if (isResult) resultFound = true;
    const inResult = insideResult || isResult;
    if (isResult && !embedded && node.text.trim().startsWith("<")) {
      const inner = readXml(node.text.trim());
      if (!inner) { failure = true; return; }
      visit(inner, true, true);
    }
    if (inResult && ["event", "eventinfo", "eventitem", "table", "table1", "row", "eventlist", "item"].includes(node.name)) {
      const id = value(node, ["eventid", "event_id", "id"]);
      const title = value(node, ["eventtitle", "eventname", "title", "name", "event"]);
      const date = eventDate(value(node, ["eventdate", "date", "startdate", "starttime"]));
      const venue = value(node, ["venuename", "venue", "club", "clubname"]);
      if (id && title && date && venue && /^\d{1,12}$/.test(id)) {
        recognizedRows++;
        const privacy = value(node, ["private", "isprivate", "is_private", "hidden", "ishidden"]).toLowerCase();
        const status = value(node, ["status", "visibility", "sharing"]).toLowerCase();
        const published = value(node, ["published", "ispublished"]).toLowerCase();
        if (!["true", "1", "yes"].includes(privacy) &&
            !["private", "unlisted", "hidden", "cancelled", "canceled", "draft"].includes(status) &&
            !["false", "0", "no"].includes(published)) {
          const dateLabel = new Intl.DateTimeFormat("en-AU", {
            timeZone: "UTC", day: "numeric", month: "long", year: "numeric",
          }).format(new Date(date + "T12:00:00Z"));
          events.set(id, {
            id: "ra-" + id, title, date, dateLabel, venue,
            role: "KRiX · Resident Advisor listing",
            summary: "Event listed on the official KRiX Resident Advisor profile.",
            genres: [],
            sourceUrl: "https://ra.co/events/" + id,
            sourceLabel: "View on Resident Advisor",
          });
        }
      }
    }
    for (const child of node.children) visit(child, inResult, embedded);
  }
  visit(root);
  if (!resultFound || failure) return null;
  // Unknown non-empty formats fail closed rather than creating guessed events.
  const emptyResult = /<(?:[\w.-]+:)?GetEventsResult\s*\/>/i.test(xml) ||
    /<(?:[\w.-]+:)?GetEventsResult[^>]*>\s*<\/(?:[\w.-]+:)?GetEventsResult>/i.test(xml) ||
    /<(?:[\w.-]+:)?(?:NewDataSet|events)(?:\s[^>]*)?\s*\/>/i.test(xml);
  return recognizedRows > 0 || emptyResult ? [...events.values()] : null;
}

export function mergeArtistEvents(
  curated: readonly ArtistLiveEvent[], synced: readonly ArtistLiveEvent[],
): ArtistLiveEvent[] {
  const normalize = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
  const keys = (event: ArtistLiveEvent) => [
    event.sourceUrl?.match(/\/events\/(\d+)(?:[/?#]|$)/)?.[1],
    event.date + ":" + normalize(event.title),
    event.date + ":" + normalize(event.venue),
  ].filter((key): key is string => Boolean(key));
  const result = [...curated];
  const seen = new Set(curated.flatMap(keys));
  for (const item of synced) {
    const ids = keys(item);
    if (ids.some((key) => seen.has(key))) continue;
    result.push(item);
    ids.forEach((key) => seen.add(key));
  }
  return result;
}
