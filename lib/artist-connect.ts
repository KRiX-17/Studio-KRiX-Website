import "server-only";
import { unstable_cache } from "next/cache";
import { parseRaEvents, safeSoundCloudTracks, type ArtistConnectData } from "@/lib/artist-connect-data";
import type { ArtistLiveEvent } from "@/data/live-events";

const RA_URL = "https://www.residentadvisor.net/api/events.asmx";
const SC_ORIGIN = "https://api.soundcloud.com";
const SC_TOKEN = "https://secure.soundcloud.com/oauth/token";

function xml(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c] ?? "");
}

// No request URLs with credentials, response bodies, tokens or exception objects are logged.
async function boundedText(response: Response, limit = 1_000_000): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("Response exceeds size limit");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}

async function raEvents(option: "1" | "2"): Promise<ArtistLiveEvent[]> {
  const user = process.env.RA_USER_ID;
  const key = process.env.RA_API_KEY;
  const dj = process.env.RA_DJ_ID;
  if (!user || !key || !dj) return [];
  const fields = { UserID: user, AccessKey: key, CountryID: "", AreaID: "", PromoterID: "", VenueID: "", DJID: dj, Option: option, Year: "" };
  const args = Object.entries(fields).map(([name, value]) => "<" + name + ">" + xml(value) + "</" + name + ">").join("");
  const envelope = '<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><GetEvents xmlns="https://www.residentadvisor.net/">' + args + '</GetEvents></soap:Body></soap:Envelope>';
  try {
    const response = await fetch(RA_URL, {
      method: "POST",
      headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: '"https://www.residentadvisor.net/GetEvents"', "User-Agent": "Studio-KRiX/1.0" },
      body: envelope,
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6500),
    });
    if (!response.ok) {
      console.info("[artist-connect] RA option " + option + ": HTTP " + response.status);
      return [];
    }
    const rows = parseRaEvents(await boundedText(response));
    console.info("[artist-connect] RA option " + option + ": " + (rows === null ? "unrecognised or fault response" : "valid response; " + rows.length + " public events"));
    return rows ?? [];
  } catch {
    console.info("[artist-connect] RA option " + option + ": request unavailable");
    return [];
  }
}

const cachedRa = unstable_cache(async () => {
  const results = await Promise.all([raEvents("1"), raEvents("2")]);
  return [...new Map(results.flat().map((row) => [row.id, row])).values()];
}, ["studio-krix-ra-events-v1"], { revalidate: 3600 });

let token: { access: string; expires: number } | undefined;
let exchange: Promise<string | null> | undefined;

async function getToken(): Promise<string | null> {
  if (token && token.expires > Date.now() + 60_000) return token.access;
  if (exchange) return exchange;
  const id = process.env.SOUNDCLOUD_CLIENT_ID;
  const secret = process.env.SOUNDCLOUD_CLIENT_SECRET;
  if (!id || !secret) return null;
  exchange = (async () => {
    const response = await fetch(SC_TOKEN, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: "grant_type=client_credentials",
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(6000),
    });
    console.info("[artist-connect] SoundCloud OAuth: HTTP " + response.status);
    if (!response.ok) return null;
    const data: unknown = JSON.parse(await boundedText(response, 32_768));
    if (!data || typeof data !== "object" || !("access_token" in data) ||
        typeof data.access_token !== "string" || !data.access_token ||
        !("expires_in" in data) || typeof data.expires_in !== "number") return null;
    token = { access: data.access_token, expires: Date.now() + data.expires_in * 1000 };
    return token.access;
  })();
  try { return await exchange; }
  finally { exchange = undefined; }
}

async function scGet(path: string, access: string): Promise<unknown> {
  let url = new URL(path, SC_ORIGIN);
  for (let i = 0; i < 3; i++) {
    if (url.origin !== SC_ORIGIN || url.username || url.password) return null;
    const response = await fetch(url, {
      headers: { Authorization: "OAuth " + access, Accept: "application/json; charset=utf-8" },
      redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return null;
      url = new URL(location, url);
      continue;
    }
    console.info("[artist-connect] SoundCloud public request: HTTP " + response.status);
    if (!response.ok) return null;
    return JSON.parse(await boundedText(response));
  }
  return null;
}

const cachedSoundCloud = unstable_cache(async () => {
  try {
    const access = await getToken();
    if (!access) return [];
    const profile = await scGet("/resolve?url=" + encodeURIComponent("https://soundcloud.com/krix17"), access);
    if (!profile || typeof profile !== "object") return [];
    const row = profile as Record<string, unknown>;
    if (typeof row.permalink_url !== "string" ||
        row.permalink_url.replace(/\/$/, "") !== "https://soundcloud.com/krix17") return [];
    const urn = typeof row.urn === "string" && /^soundcloud:users:\d+$/.test(row.urn) ? row.urn :
      typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id > 0 ? String(row.id) : null;
    if (!urn) return [];
    const data = await scGet("/users/" + encodeURIComponent(urn) + "/tracks?limit=8&linked_partitioning=true", access);
    const tracks = safeSoundCloudTracks(data);
    console.info("[artist-connect] SoundCloud: " + tracks.length + " validated public uploads");
    return tracks;
  } catch {
    console.info("[artist-connect] SoundCloud: request unavailable");
    return [];
  }
}, ["studio-krix-soundcloud-public-uploads-v1"], { revalidate: 21600 });

export async function getArtistConnectData(): Promise<ArtistConnectData> {
  const [events, tracks] = await Promise.allSettled([cachedRa(), cachedSoundCloud()]);
  return {
    events: events.status === "fulfilled" ? events.value : [],
    tracks: tracks.status === "fulfilled" ? tracks.value : [],
  };
}
