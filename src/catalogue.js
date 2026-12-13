// What can be added to the library: a short curated list, the Kiwix catalogue, and Geofabrik's region index.
import { zimSeries } from "./config.js";
import { acquisitionOf, xmlElements } from "./library.js";
import { decodeEntities } from "./text.js";

const MAX_RESPONSE = 8 * 1024 * 1024;
const CACHE_MS = 60 * 60 * 1000;
const USER_AGENT = "arviro-admin (https://github.com/ymebosma/arviro)";

/**
 * A starting point for people who do not know the catalogues yet, per language (ISO 639-3, as the Kiwix
 * catalogue uses). Nothing here is downloaded by itself; the owner chooses on the admin page.
 * `practical` marks know-how for when there is no internet (repair, medicine, water, food, power). Most of it
 * exists in English only, so those entries are also offered next to another language's own.
 * `size` is roughly what the book takes on disk, so that the owner knows before adding it.
 * A book belongs here only when the assistant can use it: its content is pages (HTML) that kiwix-serve finds.
 * A collection of PDF files behind a list of titles (the zimgit libraries, some copies of websites) is not:
 * the search finds nothing in it. Try a book with `arviro search` before it goes in this list.
 */
export const CURATED = Object.freeze([
  { kind: "zim", language: "eng", name: "wikipedia_en_all_mini", title: "Wikipedia, English, introductions only", note: "The first part of every article; the smallest edition." },
  { kind: "zim", language: "eng", name: "wikipedia_en_all_nopic", title: "Wikipedia, English, without pictures", note: "Every article in full; tens of gigabytes." },
  { kind: "zim", language: "eng", name: "wikipedia_en_medicine_maxi", title: "WikiMed, English", note: "The medical articles of Wikipedia." },
  { kind: "zim", language: "eng", name: "wikivoyage_en_all_maxi", title: "Wikivoyage, English", note: "Travel guides." },
  { kind: "zim", language: "eng", practical: true, name: "ifixit_en_all", size: "3.5 GB", title: "iFixit, English", note: "Repair guides for phones, computers, appliances and vehicles." },
  { kind: "zim", language: "eng", practical: true, name: "mdwiki_en_all_maxi", size: "2 GB", title: "MDWiki, English", note: "A medical encyclopedia, checked by clinicians." },
  { kind: "zim", language: "eng", practical: true, name: "nhs.uk_en_medicines", size: "15 MB", title: "NHS Medicines A to Z", note: "What a medicine is for, how to take it and its side effects." },
  { kind: "zim", language: "eng", practical: true, name: "ready.gov_en_all", size: "2 GB", title: "Ready.gov", note: "Preparing for and getting through emergencies (United States)." },
  { kind: "zim", language: "eng", practical: true, name: "appropedia_en_all_maxi", size: "600 MB", title: "Appropedia", note: "Appropriate technology: building, growing food, water and energy with simple means." },
  { kind: "zim", language: "eng", practical: true, name: "energypedia_en_all_nopic", size: "700 MB", title: "Energypedia", note: "Solar power, cooking energy and electricity off the grid." },
  { kind: "zim", language: "eng", practical: true, name: "wikibooks_en_all_nopic", size: "3.5 GB", title: "Wikibooks, English", note: "Textbooks and manuals, a cookbook among them." },
  { kind: "zim", language: "eng", practical: true, name: "diy.stackexchange.com_en_all", size: "2 GB", title: "Home Improvement Q&A", note: "Questions and answers on repairs around the house: wiring, plumbing, heating." },
  { kind: "zim", language: "eng", practical: true, name: "gardening.stackexchange.com_en_all", size: "900 MB", title: "Gardening Q&A", note: "Questions and answers on growing vegetables, fruit and other plants." },
  { kind: "zim", language: "eng", practical: true, name: "cooking.stackexchange.com_en_all", size: "250 MB", title: "Cooking Q&A", note: "Questions and answers on cooking and keeping food." },
  { kind: "zim", language: "eng", practical: true, name: "mechanics.stackexchange.com_en_all", size: "350 MB", title: "Motor Vehicle Mechanics Q&A", note: "Questions and answers on maintaining and repairing cars and motorcycles." },
  { kind: "zim", language: "eng", practical: true, name: "outdoors.stackexchange.com_en_all", size: "150 MB", title: "The Great Outdoors Q&A", note: "Questions and answers on camping, hiking and getting by outdoors." },
  { kind: "zim", language: "nld", name: "wikipedia_nl_all_nopic", title: "Wikipedia, Dutch, without pictures", note: "General knowledge, people, places. The smallest complete edition." },
  { kind: "zim", language: "nld", name: "wikipedia_nl_all_maxi", title: "Wikipedia, Dutch, with pictures", note: "The same articles, with images; much larger." },
  { kind: "zim", language: "nld", name: "wikivoyage_nl_all_maxi", title: "Wikivoyage, Dutch", note: "Travel guides." },
  { kind: "zim", language: "nld", name: "wiktionary_nl_all_nopic", title: "Wiktionary, Dutch", note: "Dictionary." },
  { kind: "zim", language: "nld", practical: true, name: "ifixit_nl_all", size: "3.5 GB", title: "iFixit, Dutch", note: "Repair guides for phones, computers, appliances and vehicles." },
  { kind: "zim", language: "nld", practical: true, name: "wikibooks_nl_all_maxi", size: "250 MB", title: "Wikibooks, Dutch", note: "Textbooks and manuals, a cookbook among them." },
  { kind: "zim", language: "deu", name: "wikipedia_de_all_nopic", title: "Wikipedia, German, without pictures", note: "General knowledge, people, places." },
  { kind: "zim", language: "deu", name: "wikivoyage_de_all_maxi", title: "Wikivoyage, German", note: "Travel guides." },
  { kind: "zim", language: "deu", practical: true, name: "ifixit_de_all", size: "3.5 GB", title: "iFixit, German", note: "Repair guides for phones, computers, appliances and vehicles." },
  { kind: "zim", language: "fra", name: "wikipedia_fr_all_nopic", title: "Wikipedia, French, without pictures", note: "General knowledge, people, places." },
  { kind: "zim", language: "fra", name: "wikivoyage_fr_all_maxi", title: "Wikivoyage, French", note: "Travel guides." },
  { kind: "zim", language: "fra", practical: true, name: "ifixit_fr_all", size: "3.5 GB", title: "iFixit, French", note: "Repair guides for phones, computers, appliances and vehicles." },
  { kind: "map", language: "eng", id: "gb", title: "Great Britain", url: "https://download.geofabrik.de/europe/great-britain-latest.osm.pbf" },
  { kind: "map", language: "eng", id: "ie", title: "Ireland and Northern Ireland", url: "https://download.geofabrik.de/europe/ireland-and-northern-ireland-latest.osm.pbf" },
  { kind: "map", language: "nld", id: "nl", title: "Netherlands", url: "https://download.geofabrik.de/europe/netherlands-latest.osm.pbf" },
  { kind: "map", language: "nld", id: "be", title: "Belgium", url: "https://download.geofabrik.de/europe/belgium-latest.osm.pbf" },
  { kind: "map", language: "deu", id: "de", title: "Germany", url: "https://download.geofabrik.de/europe/germany-latest.osm.pbf" },
  { kind: "map", language: "deu", id: "at", title: "Austria", url: "https://download.geofabrik.de/europe/austria-latest.osm.pbf" },
  { kind: "map", language: "deu", id: "ch", title: "Switzerland", url: "https://download.geofabrik.de/europe/switzerland-latest.osm.pbf" },
  { kind: "map", language: "fra", id: "fr", title: "France", url: "https://download.geofabrik.de/europe/france-latest.osm.pbf" },
  { kind: "map", language: "fra", id: "be", title: "Belgium", url: "https://download.geofabrik.de/europe/belgium-latest.osm.pbf" },
  { kind: "map", language: "fra", id: "ch", title: "Switzerland", url: "https://download.geofabrik.de/europe/switzerland-latest.osm.pbf" },
]);

export const CURATED_LANGUAGES = Object.freeze([...new Set(CURATED.map((item) => item.language))]);

/**
 * The curated choices of one kind for a language; an unknown or empty language gives the English ones.
 * Another language also gets the English practical books it has no edition of its own for.
 */
export function curatedFor(kind, language = "") {
  const chosen = CURATED_LANGUAGES.includes(language) ? language : "eng";
  const own = CURATED.filter((item) => item.kind === kind && item.language === chosen);
  if (chosen === "eng" || kind !== "zim") return own;
  const site = (item) => item.name.split("_")[0];
  const have = new Set(own.map(site));
  return [...own, ...CURATED.filter((item) => item.kind === "zim" && item.language === "eng" && item.practical && !have.has(site(item)))];
}

const text = (xml, name) => decodeEntities(xmlElements(xml, name)[0]?.body ?? "").trim() || null;

/**
 * Books in a Kiwix OPDS feed: { name, title, summary, language, flavour, bytes, edition, articles }.
 * `name` is the series of the file ("wikipedia_nl_all_nopic"), which is what library.downloads needs;
 * the catalogue's own `<name>` leaves the flavour out. `articles` is the number of pages the assistant can search
 * and read; a large book with a handful of pages holds files instead (PDF, video). The catalogue's `_ftindex` tag
 * does not tell: iFixit is marked "no" and can be searched, a list of PDF files is marked "yes".
 */
export function parseCatalogueFeed(xml, base = "https://library.kiwix.org/") {
  return xmlElements(xml, "entry").map((entry) => {
    const acquisition = acquisitionOf(entry.body, base);
    if (!acquisition) return null;
    return {
      name: zimSeries(acquisition.file),
      title: text(entry.body, "title"),
      summary: text(entry.body, "summary"),
      language: text(entry.body, "language"),
      flavour: text(entry.body, "flavour"),
      bytes: acquisition.bytes,
      edition: acquisition.file.match(/_(\d{4}-\d{2}(?:-\d{2})?)[a-z]?\.zim$/)?.[1] || null,
      articles: /^\d{1,12}$/.test(text(entry.body, "articleCount") || "") ? Number(text(entry.body, "articleCount")) : null,
    };
  }).filter(Boolean);
}

/** Regions of Geofabrik's index: { id, name, parent, url }. */
export function parseGeofabrikIndex(json) {
  const features = Array.isArray(json?.features) ? json.features : [];
  return features.map((feature) => {
    const properties = feature?.properties || {};
    const url = properties.urls?.pbf;
    if (!properties.id || !url) return null;
    return { id: String(properties.id), name: String(properties.name || properties.id), parent: properties.parent ? String(properties.parent) : null, url: String(url) };
  }).filter(Boolean);
}

/** A region id for the configuration: the last part of Geofabrik's id ("europe/netherlands" -> "netherlands"). */
export function regionIdFor(geofabrikId) {
  return String(geofabrikId).split("/").at(-1).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 31) || "region";
}

async function fetchBounded(fetchImpl, url, accept) {
  const response = await fetchImpl(url, { headers: { "user-agent": USER_AGENT, accept }, redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`${url} answered ${response.status}`); }
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE) throw new Error(`${url} is unexpectedly large`);
  const body = await response.text();
  if (body.length > MAX_RESPONSE) throw new Error(`${url} is unexpectedly large`);
  return body;
}

/**
 * @param {object} options
 * @param {string} options.kiwixCatalog  base URL of the Kiwix OPDS catalogue (config.library.kiwixCatalog)
 */
export function createCatalogue({ kiwixCatalog, geofabrikIndex, fetchImpl = fetch, now = () => Date.now() }) {
  let regionsCache = null;

  /** Search the Kiwix catalogue. `lang` is an ISO 639-3 code such as "nld" or "eng". */
  async function searchZim({ query = "", lang = "" } = {}) {
    const url = new URL(`${kiwixCatalog}/entries`);
    url.searchParams.set("count", "50");
    if (query.trim()) url.searchParams.set("q", query.trim().slice(0, 100));
    if (lang.trim()) url.searchParams.set("lang", lang.trim().slice(0, 10));
    return parseCatalogueFeed(await fetchBounded(fetchImpl, url.href, "application/atom+xml, application/xml, text/xml"), url.href);
  }

  async function regions() {
    if (regionsCache && now() - regionsCache.at < CACHE_MS) return regionsCache.list;
    const list = parseGeofabrikIndex(JSON.parse(await fetchBounded(fetchImpl, geofabrikIndex, "application/json")));
    regionsCache = { at: now(), list };
    return list;
  }

  /** Geofabrik regions whose name or id contains the query (all of them for an empty query). */
  async function searchMaps({ query = "" } = {}) {
    const needle = query.trim().toLowerCase();
    const list = await regions();
    return (needle ? list.filter((region) => region.name.toLowerCase().includes(needle) || region.id.toLowerCase().includes(needle)) : list)
      .slice(0, 100)
      .map((region) => ({ ...region, suggestedId: regionIdFor(region.id) }));
  }

  return { curated: CURATED, curatedFor, searchZim, searchMaps };
}
