import assert from "node:assert/strict";
import test from "node:test";
import { checkCitations, createLedger, isEmptyAnswer, isUnreadableToolCall, NOTES, outsideCode, saysMake } from "../src/chat.js";

function ledger() {
  const result = createLedger();
  result.record("search_library", { source: "library", query: "burn" }, JSON.stringify({
    source: "library",
    results: [
      { title: "First aid at home", read: { source: "library", path: "manuals/first-aid.md", offset: 1 } },
      { title: "Water", read: { source: "library", path: "manuals/water.md", offset: 1 } },
    ],
  }));
  result.record("search_library", { source: "wikipedia", query: "Gouda" }, JSON.stringify({
    source: "wikipedia",
    results: [
      { title: "Gouda", read: { source: "wikipedia", path: "/kiwix/content/wikipedia_nl_all_nopic_2026-04/Gouda" } },
      { title: "Mercurius (planeet)", read: { source: "wikipedia", path: "/kiwix/content/wikipedia_nl_all_nopic_2026-04/Mercurius_(planeet)" } },
    ],
  }));
  result.record("search_library", { source: "maps", query: "hospital" }, JSON.stringify({ source: "maps", results: [{ name: "Streekziekenhuis Testdorp", distanceKm: 1.2 }] }));
  result.record("read_document", { source: "library", path: "manuals/first-aid.md" }, "source: library\npath: manuals/first-aid.md\n1 | # First aid");
  // A PDF that was read without a search result in this ledger: only its file name is known.
  result.record("read_document", { source: "library", path: "05-survival/documents/who-technical-note-05-emergency-treatment-drinking-water.pdf" }, "source: library\npath: 05-survival/documents/who-technical-note-05-emergency-treatment-drinking-water.pdf\npage 1");
  result.record("read_document", { source: "library", path: "manuals/missing.md" }, "read_document could not do this: That document does not exist.");
  return result;
}

test("the ledger keeps what was read and what was only seen", () => {
  const known = ledger();
  assert.deepEqual([...known.read.values()][0], { source: "library", path: "manuals/first-aid.md", title: "First aid at home" });
  assert.deepEqual(known.all().map((item) => item.title), ["First aid at home", null, "Water", "Gouda", "Mercurius (planeet)", "Streekziekenhuis Testdorp"]);
  assert.deepEqual([...known.sources].sort(), ["library", "maps", "wikipedia"]);
});

test("checkCitations names what no tool showed, and accepts what one did", () => {
  const known = ledger();
  assert.deepEqual(checkCitations("Cool it ten minutes (library: manuals/first-aid.md, lines 10-11).", known), []);
  assert.deepEqual(checkCitations("See library/manuals/first-aid.md and /kiwix/content/wikipedia_nl_all_nopic_2026-04/Gouda.", known), []);
  assert.deepEqual(checkCitations("Zie (/kiwix/content/wikipedia_nl_all_nopic_2026-04/Mercurius_(planeet)).", known), [], "brackets that belong to a title stay");
  assert.deepEqual(checkCitations("See [kiwix/content/wikipedia_nl_all_nopic_2026-04/Gouda_(stad)].", known), ["kiwix/content/wikipedia_nl_all_nopic_2026-04/Gouda_(stad)"]);
  assert.deepEqual(checkCitations("See manuals/made-up.pdf, page 3.", known), ["manuals/made-up.pdf"]);
  assert.deepEqual(checkCitations("Web: https://example.org/guide.pdf and 1/2 cup.", known), [], "web links and fractions are not library paths");
  assert.deepEqual(checkCitations("Answer.\n\nSources: First aid at home (library); Gouda; Streekziekenhuis Testdorp", known), []);
  assert.deepEqual(checkCitations("Answer.\n\nBronnen:\n- First aid at home\n- Het Rode Kruis handboek\n\nTot ziens.", known), ["Het Rode Kruis handboek"]);
  assert.deepEqual(checkCitations("Answer.\n\nSources: none (from my own knowledge)", known), []);
  assert.deepEqual(checkCitations("Answer.\n\n**Sources:** wikipedia; library", known), [], "a source id alone names a source that was searched");
  assert.deepEqual(checkCitations("No sources line and no paths.", known), []);
  assert.deepEqual(checkCitations("Sources: Gouda", createLedger()), ["Gouda"], "nothing is known in a turn without lookups");
  // A document cited in the model's own words: its title or file name, with punctuation, small words and pages.
  assert.deepEqual(checkCitations("Answer.\n\nBronnen: WHO Technical Note 05: Emergency treatment of drinking-water at the point of use (Pagina's 1-2): boil first", known), []);
  assert.deepEqual(checkCitations("Answer.\n\nSources: First aid (library, lines 10-11)", known), [], "a shortened title");
  assert.deepEqual(checkCitations("Answer.\n\nSources: WHO Technical Note 07: Cleaning wells", known), ["WHO Technical Note 07: Cleaning wells"], "another note of the same series is not the one read");
  assert.deepEqual(checkCitations("Answer.\n\nSources: Water purification handbook", known), ["Water purification handbook"], "one shared word is not enough");
  // From the test on the Mac: a one-word title from the search results, pointers to pages of what was read,
  // and a title in quotation marks with a line number.
  assert.deepEqual(checkCitations('Gouda ligt in Zuid-Holland.\n\nBron: Wikipedia (Nederlandstalig), artikel "Gouda"', known), []);
  assert.deepEqual(checkCitations("Antwoord.\n\nBron: WHO Technical Note 05\n- Werking: Pagina 6-7 (\"Principles of solid fuel gasification\", …)\n- Materialen: Pagina 5 en 11 (Abstract en Introductie, …)", known), []);
  assert.deepEqual(checkCitations('Antwoord.\n\nBron: Wikipedia, artikel "Mercurius (planeet)" (regel 6)', known), []);
  assert.deepEqual(checkCitations('Antwoord.\n\nBron: Wikipedia, artikel "Utrecht"', known), ['Wikipedia, artikel "Utrecht"'], "a quoted title that was never seen");
  const unread = createLedger();
  unread.record("search_library", { source: "library", query: "x" }, JSON.stringify({ source: "library", results: [{ title: "Water", read: { source: "library", path: "manuals/water.md" } }] }));
  assert.deepEqual(checkCitations("Antwoord.\n\nBronnen:\n- Pagina 6-7", unread), ["Pagina 6-7"], "a page of nothing that was read");
});

test("checkCitations accepts real sources in the model's own words (issue 11), and still names made-up ones", () => {
  const known = createLedger();
  known.record("search_library", { source: "maps", query: "pharmacy Testdorp" }, JSON.stringify({ source: "maps", results: [{ name: "Apotheek Centrum", distanceKm: 0.4 }] }));
  known.record("search_library", { source: "wikipedia_nl_all", query: "Gouda" }, JSON.stringify({ source: "wikipedia_nl_all", results: [{ title: "Gouda", read: { source: "wikipedia_nl_all", path: "/kiwix/content/wikipedia_nl_all_nopic_2026-04/Gouda" } }] }));
  known.record("search_library", { source: "mdwiki", query: "dehydration" }, JSON.stringify({ source: "mdwiki", results: [{ title: "Dehydration", read: { source: "mdwiki", path: "/kiwix/content/mdwiki_en_all_maxi_2026-09/Dehydration" } }] }));
  known.record("read_document", { source: "mdwiki", path: "/kiwix/content/mdwiki_en_all_maxi_2026-09/Dehydration" }, "source: mdwiki\nlines: 1-80 of 300\n1 | Dehydration");
  known.record("search_library", { source: "offline", query: "error codes" }, JSON.stringify({ source: "offline", results: [{ title: "Boiler manual", page: 78, read: { source: "offline", path: "folder/documents/some-handbook-2021.pdf", offset: 78 } }] }));
  known.record("read_document", { source: "offline", path: "folder/documents/some-handbook-2021.pdf", offset: 78 }, "source: offline\npath: folder/documents/some-handbook-2021.pdf\npage 78\n78.1 | Error codes\npage 79\n79.1 | E12");
  const sources = [{ id: "maps", description: "OpenStreetMap places and amenities, with distances" }, { id: "wikipedia_nl_all", description: "Wikipedia (offline): general knowledge" }, { id: "mdwiki", description: "MDWiki: medical articles" }, { id: "offline", description: "Manuals of the house" }];
  const flagged = (item) => checkCitations(`Answer.\n\nSources:\n- ${item}`, known, { sources });
  for (const real of [
    'OpenStreetMap (maps), category "pharmacy", region Testdorp',
    "OpenStreetMap via maps",
    "Dutch Wikipedia, article about Gouda",
    "Nederlandse Wikipedia, artikel over Gouda",
    "[mdwiki - Dehydration](/kiwix/content/mdwiki_en_all_maxi_2026-09/Dehydration) (general symptoms)",
    "folder/documents/some-handbook-2021.pdf",
    ".../documents/some-handbook-2021.pdf",
    'Boiler manual (PDF), page 78-79, section "Error codes"',
    "Ketelhandleiding 2021*, hoofdstuk 13 (offline, p. 78–79)",
    'it says explicitly: "Cool the burn for at least ten minutes under running water"',
    "Note: although the passages I read do not name the model, the steps are the same",
    "see also p. 265–266 about cleaning)",
    "MDWiki (medical articles)",
    "Manuals of the house, page 78",
  ]) assert.deepEqual(flagged(real), [], real);
  assert.deepEqual(checkCitations("See `.../documents/some-handbook-2021.pdf` and (folder/documents/some-handbook-2021.pdf, p. 78).", known, { sources }), []);
  // What no search or read showed is still pointed out.
  for (const madeUp of [
    "Imaginary Handbook, page 12",
    "Ketelhandleiding 2021, p. 300",
    "Mayo Clinic: Dehydration in children",
    "Wikipedia, article about Utrecht",
    ".../documents/another-handbook.pdf",
    "Red Cross first aid guide (2019)",
  ]) assert.equal(flagged(madeUp).length, 1, madeUp);
  // Without a map search, the word "maps" names nothing.
  const noMap = createLedger();
  noMap.record("search_library", { source: "library", query: "x" }, JSON.stringify({ source: "library", results: [{ title: "Water", read: { source: "library", path: "manuals/water.md" } }] }));
  assert.deepEqual(checkCitations("Answer.\n\nSources: OpenStreetMap via maps", noMap), ["OpenStreetMap via maps"]);
});

test("checkCitations accepts a title in another spelling than the file name, and the title a document prints", () => {
  const known = createLedger();
  const results = (list) => JSON.stringify({ source: "library", results: list.map(([path, title]) => ({ title, read: { source: "library", path } })) });
  known.record("search_library", { source: "library", query: "manual" }, results([
    ["manuals/example-car-2025plus-manual-nl.pdf", "example car 2025plus manual nl"],
    ["manuals/example-tv-x100-e-manual-nl.pdf", "example tv x100 e manual nl"],
    ["manuals/example-tv-x100-user-manual-nl.pdf", "example tv x100 user manual nl"],
    ["water/technical-note-01-cleaning-and-disinfecting-wells.pdf", "technical note 01 cleaning and disinfecting wells"],
    ["water/example-org-household-water-2019.pdf", "example org household water 2019"],
  ]));
  known.record("read_document", { source: "library", path: "water/technical-note-01-cleaning-and-disinfecting-wells.pdf" }, "source: library\npage 1\n1.1 | Cleaning and disinfecting wells");
  known.record("read_document", { source: "library", path: "water/example-org-household-water-2019.pdf" }, "source: library\npage 1\n1.1 | Safe water at home\n1.2 | A practical guide to storing and treating\n1.3 | household water\n1.4 | www.example.org");
  const sources = [{ id: "library", description: "Documents of the household" }];
  const flagged = (item) => checkCitations(`Answer.\n\nSources:\n- ${item}`, known, { sources });
  for (const real of [
    // "2025+" for "2025plus", with a page and a quoted section behind it.
    'Manual Example Car 2025+, page 270 (section: "Opening the doors")',
    // A plural for two documents.
    "offline library, Example TV X100 manuals",
    // "1" for "01", and a shortened title in quotation marks.
    'Technical Note 1 "Cleaning wells"',
    // The title printed on the first page, which the file name does not hold.
    "Safe water at home (www.example.org)",
    "Safe water at home: A practical guide to storing and treating household water",
  ]) assert.deepEqual(flagged(real), [], real);
  for (const madeUp of [
    'Technical Note 7 "Cleaning wells"',
    "Example TV X200 manuals",
    "Example Car 2024 manual",
    "Safe water for travellers (www.example.org)",
    "Safe water",
  ]) assert.deepEqual(flagged(madeUp), [madeUp], madeUp);
});

test("checkCitations accepts a printed title that a search result or a later page showed, and text that is not a path", () => {
  const known = createLedger();
  const results = (list) => JSON.stringify({ source: "offline", results: list.map(([path, title, excerpt]) => ({ title, excerpt, read: { source: "offline", path } })) });
  known.record("search_library", { source: "offline", query: "water" }, results([
    // The file names are abbreviations; the title stands in the text.
    ["handbook/en-exfh-2025-13.pdf", "en exfh 2025 13", "Example Field Handbook\nChapter 13: Topic\n151\nWhen the water is cloudy ..."],
    ["router/exr-ig-2.pdf", "exr ig 2", "Status LEDs ..."],
    ["water/technical-note-11-measuring-levels.pdf", "technical note 11 measuring levels", "The level should be between 0.2 and 0.5 mg/l"],
  ]));
  // A later page, with the title in its header, far beyond the beginning of the read.
  known.record("read_document", { source: "offline", path: "router/exr-ig-2.pdf", offset: 30 }, `source: offline\npath: router/exr-ig-2.pdf\npage 30\n${"30.1 | A long page about cabling. ".repeat(200)}\npage 31\n31.1 | Example Router Installation Guide 25\n31.2 | LEDs`);
  const sources = [{ id: "offline", description: "Manuals and handbooks" }];
  const flagged = (item) => checkCitations(`Answer.\n\nSources:\n- ${item}`, known, { sources });
  for (const real of [
    "Example Field Handbook*, Chapter 13: Topic, p. 151 (PDF page 1)",
    'Example Router Installation Guide*, pages 24 and 53 ("LEDs" and "Identifying Errors")',
    // "library" is what the source is, not a name; the quotation in brackets is from the text.
    'offline library, Technical Note 11, page 4 ("between 0.2 and 0.5 mg/l")',
    "the offline library",
  ]) assert.deepEqual(flagged(real), [], real);
  for (const madeUp of ["offline library, Technical Note 12, page 4", "Imaginary Field Handbook, Chapter 13", "Example Router Service Manual, page 3"]) assert.deepEqual(flagged(madeUp), [madeUp], madeUp);
  // A page title in italics between the source and a section name.
  known.record("search_library", { source: "wikibooks_nl_all", query: "brood" }, JSON.stringify({ source: "wikibooks_nl_all", results: [{ title: "Kookboek/Brood", snippet: "Brood bakken", read: { source: "wikibooks_nl_all", path: "/kiwix/content/wikibooks_nl_all_2026-01/Kookboek/Brood" } }] }));
  const withBooks = [...sources, { id: "wikibooks_nl_all", description: "Wikibooks (offline): cookbook and manuals" }];
  for (const real of ['Wikibooks cookbook, *Brood*, section "Ingredients"', 'Wikibooks cookbook, **Kookboek/Brood**, section "Ingredients"']) assert.deepEqual(checkCitations(`Answer.\n\nSources:\n- ${real}`, known, { sources: withBooks }), [], real);
  const cake = 'Wikibooks cookbook, *Taart*, section "Ingredients"';
  assert.deepEqual(checkCitations(`Answer.\n\nSources:\n- ${cake}`, known, { sources: withBooks }), [cake]);
  // A book in chapter files with short names, cited by the name of the folder that holds them.
  known.record("search_library", { source: "offline", query: "book" }, JSON.stringify({ source: "offline", results: [6, 7].map((chapter) => ({ title: `xx book 2024 0${chapter}`, excerpt: "Chapter text", read: { source: "offline", path: `books/printed-book-title-2024/xx_book_2024_0${chapter}.pdf` } })) }));
  for (const real of ['*Bron: "Printed Book Title 2024", pagina\'s 146-147.*', "Bron: Printed Book Title, p. 146"]) assert.deepEqual(checkCitations(`Answer.\n\n${real}`, known, { sources }), [], real);
  assert.deepEqual(checkCitations('Answer.\n\n*Bron: "Imaginary Book Title 2024", pagina\'s 146-147.*', known, { sources }), ['"Imaginary Book Title 2024", pagina\'s 146-147']);
  assert.deepEqual(checkCitations("Answer.\n\nBron: Books", known, { sources }), ["Books"], "a folder with a one-word name is not a title");
  // "3G/3.75G" is not a file; a path with a real extension still is.
  assert.deepEqual(checkCitations("The modem supports 3G/3.75G; see notes/unknown.md and backups/old.7z.", known, { sources }), ["notes/unknown.md", "backups/old.7z"]);
});

test("checkCitations leaves the answer's own list lines alone", () => {
  const known = createLedger();
  known.record("search_library", { source: "offline", query: "router" }, JSON.stringify({ source: "offline", results: [{ title: "exr ig 2", excerpt: "Status LEDs", read: { source: "offline", path: "router/exr-ig-2.pdf" } }] }));
  known.record("read_document", { source: "offline", path: "router/exr-ig-2.pdf", offset: 30 }, "source: offline\npath: router/exr-ig-2.pdf\npage 30\n30.1 | Open the address in a browser.");
  const check = (answer) => checkCitations(answer, known, { sources: [{ id: "offline", description: "Manuals and handbooks" }] });
  // A page as a bold label with a line quoted from it (the printed page number, not the one of the read).
  assert.deepEqual(check('Answer.\n\n**Source:** router/exr-ig-2.pdf\n\n- **Page 23:** "Open the address in a browser."\n- **Pagina 24:** „Voer het wachtwoord in."'), []);
  // A sentence that begins with "Sources" opens no sources block, and a label that introduces something names no source.
  assert.deepEqual(check("Answer.\n\nSources state the following:\n- three litres of water\n- Imaginary Handbook"), []);
  assert.deepEqual(check("Answer.\n\nSources:\n- **Recommendation per person per day:**\n- router/exr-ig-2.pdf"), []);
  // The end of a remark in brackets that held a semicolon.
  assert.deepEqual(check("Answer.\n\nSources: router/exr-ig-2.pdf, page 30 (192.168.1.1; this address is the default for routers in this series)"), []);
  // The sources line in its usual shapes still opens the block, and made-up items in it are named.
  for (const opening of ["Sources:", "**Sources:**", "## Sources", "**Bronnen**", "Bron -", "Sources –"]) {
    const answer = opening.endsWith("-") || opening.endsWith("–") ? `Answer.\n\n${opening} Imaginary Handbook` : `Answer.\n\n${opening}\n- Imaginary Handbook`;
    assert.deepEqual(check(answer), ["Imaginary Handbook"], opening);
  }
  assert.deepEqual(check("Answer.\n\nSources:\n- Page 99: Imaginary Handbook\n- Imaginary Handbook (see the note; it is the default)"), ["Page 99: Imaginary Handbook", "Imaginary Handbook (see the note; it is the default)"]);
});

test("checkCitations tells sources from the answer's bullets, quoted sentences, section references and shortened paths", () => {
  const known = createLedger();
  known.record("search_library", { source: "offline", query: "stove" }, JSON.stringify({ source: "offline", results: [
    { title: "stove manual", excerpt: "The flame should burn blue.", read: { source: "offline", path: "manuals/kitchen/appliances/stove-manual-2021.pdf" } },
    { title: "exr ig 2", excerpt: "Router Configuration", read: { source: "offline", path: "router/exr-ig-2.pdf" } },
  ] }));
  known.record("read_document", { source: "offline", path: "router/exr-ig-2.pdf", offset: 10 }, "source: offline\npath: router/exr-ig-2.pdf\npage 10\n10.1 | 3.2.2 Router Configuration");
  const check = (answer) => checkCitations(answer, known, { sources: [{ id: "offline", description: "Manuals and handbooks" }] });
  // A line that names its source itself: the list after it is the answer going on.
  assert.deepEqual(check("De vlam:\n\n- **Bron:** stove manual, pagina 12\n- **Blauw brandend** – de vlam krijgt genoeg lucht\n- **Geel brandend** – te weinig lucht"), []);
  assert.deepEqual(check("**Bron:** stove manual, pagina 2:\n- Minimum voor overleving: **7,5 liter p/p/d**\n- Minimum voor gezondheid en hygiëne: **20 liter p/p/d** (zelfde pagina, tabel 1)"), []);
  // ...but a made-up source on that line is still named, and so is a list under a line that only says "Sources:".
  assert.deepEqual(check("**Bron:** Imaginary Handbook, pagina 2:\n- Minimum: **7,5 liter**"), ["Imaginary Handbook, pagina 2"]);
  assert.deepEqual(check("Antwoord.\n\n**Bronnen:**\n- stove manual\n- Imaginary Handbook"), ["Imaginary Handbook"]);
  // A sentence in quotation marks is a line from a document, also in translation; a title in quotation marks is not.
  assert.deepEqual(check('Antwoord.\n\nBronnen:\n- stove manual\n- "De vlam hoort rustig en blauw te branden."\n- „De vlam brandt blauw." (p. 3)'), []);
  assert.deepEqual(check('Antwoord.\n\nBronnen:\n- "Imaginary Handbook of Stoves"'), ['"Imaginary Handbook of Stoves"']);
  // A section of a document that was read, with its heading and a printed page number.
  assert.deepEqual(check("Antwoord.\n\nBronnen:\n- Hoofdstuk 3.2.2 – Router Configuration (pagina 44)\n- Section 4"), []);
  assert.deepEqual(check("Antwoord.\n\nBronnen:\n- Chapter 3 of the Imaginary Handbook"), ["Chapter 3 of the Imaginary Handbook"]);
  // A path with the middle left out.
  assert.deepEqual(check("Antwoord.\n\nBron: manuals/.../stove-manual-2021.pdf en manuals/kitchen/…/stove-manual-2021.pdf en manuals/kitchen/...2021.pdf"), []);
  assert.deepEqual(check("Zie other/.../stove-manual-2021.pdf, manuals/.../other-manual-2021.pdf en router/....pdf"), ["other/.../stove-manual-2021.pdf", "manuals/.../other-manual-2021.pdf", "router/....pdf"]);
});

test("checkCitations: a line that describes and then lists, remarks, labels, and paths that a text showed", () => {
  const known = createLedger();
  known.record("search_library", { source: "offline", query: "tv" }, JSON.stringify({ source: "offline", results: [
    { title: "README", excerpt: "Books in this folder:\n- folder/documents/some-handbook.pdf (large)\n- folder/documents/other.pdf", read: { source: "offline", path: "folder/README.md" } },
    { title: "tv manual a", excerpt: "x", read: { source: "offline", path: "tv/tv-manual-a.pdf" } },
    { title: "Device", snippet: "x", read: { source: "wiki", path: "/kiwix/content/book_2026-01/Device" } },
  ] }));
  known.record("read_document", { source: "offline", path: "tv/tv-manual-a.pdf", offset: 20 }, "source: offline\npath: tv/tv-manual-a.pdf\npage 20\n20.1 | Router Configuration");
  const check = (answer, ledgerToUse = known) => checkCitations(answer, ledgerToUse, { sources: [{ id: "offline", description: "Manuals and handbooks" }] });
  // A sources line that describes and ends in a colon opens the list under it; the description is not judged.
  assert.deepEqual(check("Antwoord.\n\nSource: offline library, TV manuals:\n- tv/tv-manual-a.pdf, p. 20\n- tv/made-up.pdf, p. 3"), ["tv/made-up.pdf"]);
  // A line that names a known source and ends in a colon is followed by what that source says.
  assert.deepEqual(check("**Bron:** tv manual a, pagina 2:\n- Minimum: **7,5 liter**\n- Maximum: **20 liter** (zelfde pagina)"), []);
  // A document that a folder's list named, or that was too large to open, exists.
  const answer = "Het boek staat in de bibliotheek als folder/documents/some-handbook.pdf, maar het is te groot om te openen.";
  assert.deepEqual(check(answer), []);
  const refused = createLedger();
  refused.record("read_document", { source: "offline", path: "folder/documents/some-handbook.pdf" }, "read_document could not do this: This PDF is too large to read.");
  assert.deepEqual(check(answer, refused), []);
  refused.record("read_document", { source: "offline", path: "folder/documents/missing.pdf" }, "read_document could not do this: This document does not exist.");
  assert.deepEqual(check("Zie folder/documents/missing.pdf.", refused), ["folder/documents/missing.pdf"], "a read that was refused for another reason shows nothing");
  // Sentences about the sources, the source of the item before, a section with its kind as a label, a table.
  assert.deepEqual(check([
    "Antwoord.", "", "### Bron", "- tv manual a",
    "- Het bovenstaande is een vertaling",
    "- De exacte adressen en openingstijden staan er niet in",
    "- De pagina over storingen (p. 329) bevestigt dat de lamp knippert",
    "- Achtergrond/training: ibid., p. 260 (hoofdstuk 4)",
    "- **Section:** Chapter 3.2.2 – Router Configuration (page 10)",
    '- table 9.1, PDF p. 2 (lines 2.4–2.11), "Title of the table"',
  ].join("\n")), []);
  // A link with a slash at its end; an organisation or a site with a slash is not a file.
  assert.deepEqual(check("Zie /kiwix/content/book_2026-01/Device/ en kijk verder op Railway app/site.nl of 3G/4.5G."), []);
  // Made-up sources are still named, also with a remark in brackets that holds a verb.
  assert.deepEqual(check("Antwoord.\n\nBronnen:\n- Imaginary Handbook\n- other/made-up.pdf\n- Imaginary Guide (it is the default)\n- Site.gov/made-up.html"), ["other/made-up.pdf", "Site.gov/made-up.html", "Imaginary Handbook", "Imaginary Guide (it is the default)"]);
});

test("checkCitations knows a link with a quotation mark, an apostrophe or a comma in it", () => {
  const known = createLedger();
  const guide = "/kiwix/content/ifixit_nl_all_2025-12/Guide/iPhone%2BVervanging%2Bvan%2Bde%2Bkleefstrips%2Bbij%2B%22L-vormige%22%2Bbatterijen/117505";
  known.record("search_library", { source: "ifixit", query: "batterij" }, JSON.stringify({ source: "ifixit", results: [{ title: "iPhone Vervanging van de kleefstrips bij \"L-vormige\" batterijen", read: { source: "ifixit", path: guide } }] }));
  known.record("read_document", { source: "ifixit", path: guide }, "source: ifixit\nlines: 1-80 of 120\n1 | iPhone Vervanging van de kleefstrips");
  known.record("search_library", { source: "wikipedia", query: "Den Bosch" }, JSON.stringify({ source: "wikipedia", results: [
    { title: "'s-Hertogenbosch", read: { source: "wikipedia", path: "/kiwix/content/wikipedia_nl_all/'s-Hertogenbosch" } },
    { title: "Paris, Texas", read: { source: "wikipedia", path: "/kiwix/content/wikipedia_nl_all/Paris,_Texas_(film)" } },
  ] }));
  // The model writes the link as it reads: the quotation marks of the title in it.
  const written = '/kiwix/content/ifixit_nl_all_2025-12/Guide/iPhone+Vervanging+van+de+kleefstrips+bij+"L-vormige"+batterijen/117505';
  assert.deepEqual(checkCitations(`Volg de handleiding.\n\nBron: ${written}`, known), []);
  assert.deepEqual(checkCitations(`Zie ${written} voor de stappen.`, known), []);
  assert.deepEqual(checkCitations(`Bron: ${guide}`, known), [], "and as the search gave it");
  assert.deepEqual(checkCitations("Zie /kiwix/content/wikipedia_nl_all/'s-Hertogenbosch en /kiwix/content/wikipedia_nl_all/Paris,_Texas_(film).", known), []);
  // A link that only begins like a known one is still pointed out.
  assert.deepEqual(checkCitations('Bron: /kiwix/content/ifixit_nl_all_2025-12/Guide/iPhone+Vervanging+van+de+kleefstrips+bij+"andere"+batterijen/999', known), ["/kiwix/content/ifixit_nl_all_2025-12/Guide/iPhone+Vervanging+van+de+kleefstrips+bij+"]);
  assert.deepEqual(checkCitations("Zie /kiwix/content/wikipedia_nl_all/Paris,_France.", known), ["/kiwix/content/wikipedia_nl_all/Paris"]);
});

test("checkCitations: a question to the reader that closes the sources line is no source, and a web page goes by its site", () => {
  const ledger = createLedger();
  ledger.record("search_library", { source: "wikibooks", query: "bread" }, JSON.stringify({ results: [{ title: "Cookbook: Bread", excerpt: "Mix flour, water, yeast and salt.", read: { source: "wikibooks", path: "/kiwix/content/wikibooks/Cookbook:Bread" } }] }));
  ledger.record("read_document", { source: "wikibooks", path: "/kiwix/content/wikibooks/Cookbook:Bread" }, "lines: 7-41\nMix flour, water, yeast and salt.");
  ledger.record("search_library", { source: "web", query: "miner setup" }, JSON.stringify({ results: [{ title: "Setting up the miner", site: "www.example-shop.org", read: { source: "web", path: "https://www.example-shop.org/guides/setting-up" } }] }));
  ledger.record("read_document", { source: "web", path: "https://www.example-shop.org/guides/setting-up" }, "Setting up the miner\nConnect it to the network.");
  // As measured on the owner's library: the closing question was pointed out as a source.
  assert.deepEqual(checkCitations('Meng het deeg.\n\nBron: wikibooks, `/kiwix/content/wikibooks/Cookbook:Bread` (regels 7–41). Er staat in dezelfde bibliotheek ook een recept "Easy French Bread" met warme melk; wil je dat recept erbij?', ledger), []);
  assert.deepEqual(checkCitations("Sluit hem aan.\n\nBron: Example-shop-gids hierboven. Wil je dat ik ook de officiële documentatie erbij zoek?", ledger), []);
  assert.deepEqual(checkCitations("Connect it.\n\nSource: the Example Shop guide above. Shall I look for the official documentation too? Or is this enough?", ledger), []);
  assert.deepEqual(checkCitations("Connect it.\n\nSources: Shall I look it up?", ledger), []);
  // An offer closes the line just as a question does (measured: "die kan ik er zo uitlichten als je wil" was pointed out).
  assert.deepEqual(checkCitations("Meng het deeg.\n\nBron: wikibooks, `/kiwix/content/wikibooks/Cookbook:Bread` (regels 7–41). Er staan nog twee varianten in; die kan ik er zo uitlichten als je wil.", ledger), []);
  assert.deepEqual(checkCitations("Connect it.\n\nSource: the Example Shop guide above. I can look up the official manual too, if you like. Or shall I stop here?", ledger), []);
  assert.deepEqual(checkCitations("Sluit hem aan.\n\nBronnen:\n- Example-shop-gids\n- De rest zoek ik graag op, laat maar weten.", ledger), []);
  assert.deepEqual(checkCitations("Sluit hem aan.\n\nBron: Example-shop-gids hierboven. Wil je meer weten over de voeding, zeg het maar.", ledger), []);
  assert.deepEqual(checkCitations("Sluit hem aan.\n\nBron: Example-shop-gids hierboven. Staat het er niet in, dan zoek ik het voor je op.", ledger), []);
  assert.deepEqual(checkCitations("Connect it.\n\nSource: Imaginary Handbook. I can read more of it if you want.", ledger), ["Imaginary Handbook. I can read more of it if you want"]);
  // A title that only ends in such words is still a title.
  assert.deepEqual(checkCitations("Connect it.\n\nSource: Do What You Want", ledger), ["Do What You Want"]);
  // What stands before the question is still judged, and another site is still pointed out.
  assert.deepEqual(checkCitations("Connect it.\n\nSource: Imaginary Handbook. Shall I look for more?", ledger), ["Imaginary Handbook. Shall I look for more?"]);
  assert.deepEqual(checkCitations("Connect it.\n\nSource: the Other Shop guide above", ledger), ["the Other Shop guide above"]);
  const questions = `Sources: ${"Is it? ".repeat(60_000)}`;
  const started = Date.now();
  checkCitations(questions, ledger);
  // Very many offers, and one long sentence that is none: each sentence is looked at once.
  checkCitations(`Sources: ${"I can, if you like. ".repeat(30_000)}`, ledger);
  checkCitations(`Sources: Handbook ${"word ".repeat(100_000)}`, ledger);
  assert.ok(Date.now() - started < 1500);
});

test("the ledger knows the page that a redirect led to: an answer cites the page it was shown", () => {
  const ledger = createLedger();
  ledger.record("read_document", { source: "wikibooks", path: "/kiwix/content/wikibooks/Cookbook:Sourdough_Bread" }, 'source: wikibooks\npath: /kiwix/content/wikibooks/Cookbook:Bread\ntitle: Cookbook:Bread\nnote: the link leads on to this page, section "Sourdough Breads"; read on with this path\nlines: 40-44 of 90\n40: Sourdough Breads');
  assert.deepEqual([...ledger.read.values()].map((item) => item.path), ["/kiwix/content/wikibooks/Cookbook:Sourdough_Bread", "/kiwix/content/wikibooks/Cookbook:Bread"]);
  assert.deepEqual(checkCitations("Feed the starter (/kiwix/content/wikibooks/Cookbook:Bread, lines 40-44).\n\nSource: Cookbook:Bread", ledger), []);
  assert.deepEqual(checkCitations("Feed the starter (/kiwix/content/wikibooks/Cookbook:Cake).", ledger), ["/kiwix/content/wikibooks/Cookbook:Cake"]);
});

test("checkCitations is linear in the length of the answer", () => {
  const known = ledger();
  for (const hostile of ["a/".repeat(200_000), `${"x".repeat(400_000)}/`, `Sources: ${"; a".repeat(50_000)}`, "/".repeat(400_000), `x/${")".repeat(20_000)}`, `(${"(".repeat(200_000)}a/b.md`, `Sources: ${"word ".repeat(100_000)}`, `Sources: ${'"a '.repeat(100_000)}`, `Sources: ${"(pagina ".repeat(100_000)}`, `Sources: ${"p. 1, ".repeat(100_000)}`, `Sources: ${"a1".repeat(200_000)}`, `Sources: ${"*a ".repeat(100_000)}`, `Sources: x:\n${"- a b c d is e\n".repeat(30_000)}`, `${"a/b.c.d.e ".repeat(40_000)}`, `Sources:\n${"- ibid x\n".repeat(40_000)}`, `a/${"...".repeat(100_000)}b.md`, `${"a/...b.md ".repeat(40_000)}`, `Sources: ${'"a b c." ; '.repeat(40_000)}`, `Sources:\n${"- hoofdstuk 1 2 3\n".repeat(12_000)}`, `Sources: ${")".repeat(400_000)}`, `Sources: ${"p. 1: \"a\"; ".repeat(20_000)}`, `${"Sources x\n".repeat(50_000)}`, `Sources: ${"**".repeat(200_000)}`, `Sources: ${"0".repeat(400_000)}`, `Sources: ${"safe water at home ".repeat(50_000)}`, `Sources:\n${"- note: x\n".repeat(50_000)}`, "](".repeat(200_000), `Sources: ${".../".repeat(100_000)}a.pdf`, `Sources: ${"a: b - c (d, ".repeat(50_000)}`]) {
    const started = Date.now();
    checkCitations(hostile, known);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  }
});

test("checkCitations stays linear when very many different items are made up", () => {
  const known = ledger();
  // Eight times the items may take about eight times as long; a step that compares every item with every other
  // one takes sixty-four times as long. The ratio does not depend on how fast the machine is.
  const shapes = {
    items: (count) => `Sources: ${Array.from({ length: count }, (_, index) => `Book${index}x`).join("; ")}`,
    bullets: (count) => `Sources:\n${Array.from({ length: count }, (_, index) => `- Book${index}x`).join("\n")}`,
    paths: (count) => Array.from({ length: count }, (_, index) => `a/b${index}.md`).join(" "),
  };
  for (const [name, make] of Object.entries(shapes)) {
    const time = (count) => {
      const text = make(count);
      let best = Infinity;
      for (let run = 0; run < 2; run += 1) {
        const started = performance.now();
        assert.equal(checkCitations(text, known).length, count);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const small = Math.max(time(5000), 5);
    const large = time(40_000);
    assert.ok(large < small * 24, `${name}: 5000 took ${Math.round(small)} ms, 40000 took ${Math.round(large)} ms`);
  }
});

test("isEmptyAnswer: nothing, or a tool call written out", () => {
  assert.equal(isEmptyAnswer(""), true);
  assert.equal(isEmptyAnswer("  \n"), true);
  assert.equal(isEmptyAnswer('<tool_call>{"name": "search_library"}</tool_call>'), true);
  assert.equal(isEmptyAnswer('{"name": "search_library", "arguments": {}}'), true);
  assert.equal(isEmptyAnswer("Cool the burn for ten minutes."), false);
});

test("an error about a tool call Ollama could not read is told apart from other errors", () => {
  assert.equal(isUnreadableToolCall("Ollama answered 500: error parsing tool call: raw='<parameter=query>', err=expected element type <function> but have <parameter>"), true);
  assert.equal(isUnreadableToolCall("expected element type <function> but have <parameter>"), true);
  assert.equal(isUnreadableToolCall("XML syntax error on line 7: element <function> closed by </parameter>"), true);
  assert.equal(isUnreadableToolCall("Ollama answered 404: model \"nothing\" not found"), false);
  assert.equal(isUnreadableToolCall("Ollama answered 500: model requires more system memory"), false);
  assert.equal(isUnreadableToolCall(undefined), false);
});

test("the writing step: the model's one word, and an answer without its code", () => {
  for (const make of ["MAKE", "make", " Make.", "MAKE\n", "**MAKE**".replaceAll("*", "")]) assert.equal(saysMake(make), true, make);
  for (const ask of ["ASK", "", "maker", "I would make it.", "ASK. MAKE", undefined]) assert.equal(saysMake(ask), false, String(ask));
  assert.equal(outsideCode("Here it is:\n```html\n<p>Sources: Imaginary Guide</p>\n```\nSource: manuals/first-aid.md"), "Here it is:\n\n\nSource: manuals/first-aid.md");
  assert.equal(outsideCode("No code here."), "No code here.");
  assert.equal(outsideCode("Before\n```js\nconst a = 1;"), "Before\n", "code that was cut off is still code");
  assert.equal(outsideCode(undefined), "");
  const started = Date.now();
  outsideCode("```".repeat(300_000));
  outsideCode(`\`\`\`${"x".repeat(1_000_000)}`);
  saysMake("m".repeat(1_000_000));
  assert.ok(Date.now() - started < 1000);
  // The notes of the writing step are notes like the others: the model can tell them from the user.
  for (const name of ["sort", "gather", "write"]) assert.match(NOTES[name], /^\(Note from Arviro, not the user: .*\)$/);
});
