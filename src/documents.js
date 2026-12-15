// Hybrid search over indexed documents: SQLite full-text (BM25) fused with embedding similarity.
import { asciiLower, ftsQuery, ftsQueryOf, normalizeComparable, tokensFor } from "./text.js";

const LEXICAL_CANDIDATES = 80;
const SEMANTIC_CANDIDATES = 120;
const MAX_PASSAGES_PER_DOCUMENT = 2;
// A query word that only a few documents hold is strong evidence: at most this many documents, and at most this
// share of the documents searched (one document always counts).
const RARE_DOCUMENTS = 3;
const RARE_SHARE = 0.05;
// A word in the title or file name of that few documents names them, also when a handful of other documents
// mention it in their text (a folder's list, an inventory): at most this many documents in all.
const NAMED_DOCUMENTS = 10;
// At most this many passages are promoted for rare words and document names: they come before the passages that
// match by meaning alone.
const RARE_WORDS = 2;
// The other places of a document are named for this many documents of the results, each with a short excerpt
// around the first word of the query in it.
const OTHER_PLACES_DOCUMENTS = 3;
const OTHER_PLACE_CHARS = 160;
const OTHER_PLACE_LEAD = 40;
// Inside one document a query word that most of its passages hold tells no pages apart: the name of the device in
// the header of every page. Such a word is left out of the search by words, in a document of at least so many
// passages and when another word is left.
const COMMON_SHARE = 0.5;
const COMMON_MIN_PASSAGES = 8;

/** A short piece of `content` around the first of `terms` in it, cut at spaces; linear in the content. */
function excerptAround(content, terms) {
  const lowered = content.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lowered.indexOf(String(term).toLowerCase());
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  let start = Math.max(0, at - OTHER_PLACE_LEAD);
  if (start > 0) {
    const space = content.indexOf(" ", start);
    if (space >= 0 && space < at) start = space + 1;
  }
  let end = Math.min(content.length, start + OTHER_PLACE_CHARS);
  if (end < content.length) {
    const space = content.lastIndexOf(" ", end);
    if (space > start + OTHER_PLACE_CHARS / 2) end = space;
  }
  // One line: the piece is short, so splitting it at white space costs little.
  const piece = content.slice(start, end).split(/\s+/).filter(Boolean).join(" ");
  return `${start > 0 ? "... " : ""}${piece}${end < content.length ? " ..." : ""}`;
}

export function createDocumentSearch(db) {
  let cache = null;

  // All embeddings in one Float32Array, reloaded when another process has changed the index.
  // Runs inside the read transaction of the search that needs it.
  function vectors() {
    const version = db.prepare("PRAGMA data_version").get().data_version;
    if (cache?.version === version) return cache;
    const sources = new Map(db.prepare("SELECT id, corpus, path, content_path FROM sources").all().map((row) => [Number(row.id), row]));
    const count = Number(db.prepare("SELECT count(*) AS n FROM chunks").get().n);
    const first = db.prepare("SELECT embedding FROM chunks WHERE length(embedding) > 0 LIMIT 1").get();
    const dimensions = first ? first.embedding.byteLength / 4 : 0;
    const ids = new Int32Array(count);
    const sourceIds = new Int32Array(count);
    const norms = new Float32Array(count);
    const matrix = new Float32Array(count * dimensions);
    let index = 0;
    for (const row of db.prepare("SELECT id, source_id, embedding FROM chunks").iterate()) {
      if (index >= count) break;
      ids[index] = Number(row.id);
      sourceIds[index] = Number(row.source_id);
      const bytes = row.embedding;
      if (dimensions && bytes.byteLength === dimensions * 4) {
        const values = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        matrix.set(values, index * dimensions);
        let sum = 0;
        for (const value of values) sum += value * value;
        norms[index] = Math.sqrt(sum);
      }
      index += 1;
    }
    cache = { version, sources, count: index, dimensions, ids, sourceIds, norms, matrix };
    return cache;
  }

  function semanticCandidates(store, queryVector, isAllowed) {
    let queryNorm = 0;
    for (const value of queryVector) queryNorm += value * value;
    queryNorm = Math.sqrt(queryNorm) || 1;
    const allowedSource = new Map();
    const scored = [];
    for (let index = 0; index < store.count; index += 1) {
      if (!store.norms[index]) continue;
      const sourceId = store.sourceIds[index];
      let allowed = allowedSource.get(sourceId);
      if (allowed === undefined) {
        const source = store.sources.get(sourceId);
        allowed = Boolean(source && isAllowed(source));
        allowedSource.set(sourceId, allowed);
      }
      if (!allowed) continue;
      const offset = index * store.dimensions;
      let dot = 0;
      for (let d = 0; d < store.dimensions; d += 1) dot += queryVector[d] * store.matrix[offset + d];
      scored.push({ id: store.ids[index], similarity: dot / (queryNorm * store.norms[index]) });
    }
    return scored.sort((a, b) => b.similarity - a.similarity).slice(0, SEMANTIC_CANDIDATES);
  }

  /**
   * Passages that deserve a place whatever the embeddings say, rarest word first:
   * - `rare`: the best passage for each query word that only a few of the searched documents hold (a name, a model
   *   number, a rare noun). Such a word says which page.
   * - `named`: the best passage of the documents that carry a query word in their title or file name, when only a
   *   few do and not many more mention it. Such a word says which document, not which page, so it is used only
   *   when none of those documents is in the results (`sources` are their ids).
   * Counting stops just past the limits, so a common word costs little.
   */
  function rarePassages(queryTerms, filters, filterValues) {
    const where = filters.length ? ` AND ${filters.join(" AND ")}` : "";
    const matching = `FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.rowid JOIN sources s ON s.id=c.source_id WHERE chunks_fts MATCH ?${where}`;
    const total = Number(db.prepare(`SELECT count(*) AS n FROM sources s${filters.length ? ` WHERE ${filters.join(" AND ")}` : ""}`).get(...filterValues).n);
    const few = Math.min(RARE_DOCUMENTS, Math.max(1, Math.ceil(total * RARE_SHARE)));
    const documentsWith = db.prepare(`SELECT DISTINCT c.source_id AS id ${matching} LIMIT ?`);
    const bestPassage = db.prepare(`SELECT c.id, bm25(chunks_fts, 1.0, 2.5, 1.5) AS score ${matching} ORDER BY score LIMIT 1`);
    const rare = [];
    const named = [];
    for (const term of queryTerms) {
      const match = ftsQuery(term);
      if (!match) continue;
      const documents = documentsWith.all(match, ...filterValues, NAMED_DOCUMENTS + 1).length;
      if (documents >= 1 && documents <= few) rare.push({ documents, id: Number(bestPassage.get(match, ...filterValues).id) });
      else if (documents > few && documents <= NAMED_DOCUMENTS) {
        // Not rare in the text, but perhaps the name of a document: then that document's best passage for the word.
        const sources = documentsWith.all(`{title source_path} : ${match}`, ...filterValues, RARE_DOCUMENTS + 1).map((row) => Number(row.id));
        if (!sources.length || sources.length > few) continue;
        const passage = db.prepare(`SELECT c.id, bm25(chunks_fts, 1.0, 2.5, 1.5) AS score ${matching} AND c.source_id IN (${sources.map(() => "?").join(",")}) ORDER BY score LIMIT 1`).get(match, ...filterValues, ...sources);
        if (passage) named.push({ documents: sources.length, id: Number(passage.id), sources });
      }
    }
    const rarestFirst = (a, b) => a.documents - b.documents;
    return { rare: rare.sort(rarestFirst).slice(0, RARE_WORDS), named: named.sort(rarestFirst) };
  }

  /**
   * @param {object} options
   * @param {string} options.query          text used for matching and ranking
   * @param {number[]|null} options.queryVector  embedding of the query, or null for full-text search only
   * @param {string[]} options.corpora      source ids to search
   * @param {string|null} options.pathPrefix  only this folder (or this exact file)
   * @param {number|null} options.minSemanticScore  passages without a literal term match need at least this similarity
   * @param {string[]} options.excludePaths  documents (by path) to leave out
   * @param {boolean} options.explain  for a measure of the search (`arviro eval --places`): no limit per document,
   *   and with the results how many candidates each half gave and how many passages were searched
   * @param {number} options.otherPlaces  for the first documents of the results, name at most this many other
   *   places in the document that match (`also` of the document's first result: { page, lineStart, excerpt })
   * @returns {{ results: object[], embeddingMismatch: boolean }}  embeddingMismatch: the index holds no
   *   embeddings of the query vector's size, so only literal matches were used
   */
  function search({ query, queryVector = null, limit = 8, corpora = [], pathPrefix = null, minSemanticScore = null, excludePaths = [], otherPlaces = 0, explain = false }) {
    const queryTerms = tokensFor(query);
    const filters = [];
    const filterValues = [];
    if (corpora.length) {
      filters.push(`s.corpus IN (${corpora.map(() => "?").join(",")})`);
      filterValues.push(...corpora);
    }
    // A folder filter matches whole path segments: "manuals" covers "manuals/x" but not "manuals-old/x".
    const prefix = pathPrefix ? asciiLower(pathPrefix) : null;
    const folder = prefix ? `${prefix}/` : null;
    if (prefix) {
      const within = (column) => `(lower(${column}) = ? OR substr(lower(${column}), 1, ?) = ?)`;
      filters.push(`(${within("s.path")} OR ${within("s.content_path")})`);
      const values = [prefix, [...folder].length, folder];
      filterValues.push(...values, ...values);
    }
    if (excludePaths.length) {
      filters.push(`s.path NOT IN (${excludePaths.map(() => "?").join(",")})`);
      filterValues.push(...excludePaths);
    }
    const inFolder = (value) => {
      const lowered = asciiLower(value);
      return lowered === prefix || lowered.startsWith(folder);
    };
    const isAllowed = (source) => (!corpora.length || corpora.includes(source.corpus))
      && (!prefix || inFolder(source.path) || inFolder(source.content_path))
      && !excludePaths.includes(source.path);

    // One read transaction, so the cached embeddings and the rows fetched below belong to the same state of the index.
    db.exec("BEGIN");
    try {
      const store = vectors();
      const embeddingMismatch = Boolean(queryVector) && store.count > 0 && store.dimensions !== queryVector.length;
      const byMeaning = Boolean(queryVector) && !embeddingMismatch;
      const matching = (where) => `FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.rowid JOIN sources s ON s.id=c.source_id WHERE chunks_fts MATCH ?${where.length ? ` AND ${where.join(" AND ")}` : ""}`;

      /**
       * The search by words inside one document: the query without the words that most of the document's passages
       * hold. `where` and `values` are filters that leave that one document.
       */
      const matchInside = (where, values) => {
        const passages = Number(db.prepare(`SELECT count(*) AS n FROM chunks c JOIN sources s ON s.id=c.source_id${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`).get(...values).n);
        if (passages < COMMON_MIN_PASSAGES) return ftsQueryOf(queryTerms);
        const most = Math.floor(passages * COMMON_SHARE);
        const held = db.prepare(`SELECT count(*) AS n FROM (SELECT 1 ${matching(where)} LIMIT ?)`);
        const counts = queryTerms.map((term) => [term, Number(held.get(ftsQueryOf([term]), ...values, most + 1).n)]);
        // A word the document does not hold tells nothing either: with only such words left (a Dutch question to an
        // English manual) the search by words would find nothing at all. Without a word that tells, the whole query.
        const telling = counts.filter(([, count]) => count > 0 && count <= most).map(([term]) => term);
        const common = counts.filter(([, count]) => count > most).map(([term]) => term);
        return ftsQueryOf(telling.length ? queryTerms.filter((term) => !common.includes(term)) : queryTerms);
      };

      // The limit per document keeps one long document from filling the results. A search in one document only
      // (its path as the folder, or a source with a single document) has nothing to keep room for.
      const searched = Number(db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM sources s${filters.length ? ` WHERE ${filters.join(" AND ")}` : ""} LIMIT 2)`).get(...filterValues).n);
      const oneDocument = searched === 1;
      const match = oneDocument ? matchInside(filters, filterValues) : ftsQuery(query);
      const get = db.prepare("SELECT c.*, s.corpus, s.path, s.content_path, s.kind, s.title FROM chunks c JOIN sources s ON s.id=c.source_id WHERE c.id=?");

      /** The places of the passages that match, by words and by meaning, for these filters. */
      const ranksFor = (where, values, allowed, words = match) => {
        const lexical = words ? db.prepare(`SELECT c.id, bm25(chunks_fts, 1.0, 2.5, 1.5) AS score ${matching(where)} ORDER BY score LIMIT ${LEXICAL_CANDIDATES}`).all(words, ...values) : [];
        const semantic = byMeaning ? semanticCandidates(store, queryVector, allowed) : [];
        return {
          lexical: new Map(lexical.map((row, index) => [Number(row.id), index + 1])),
          semantic: new Map(semantic.map((row, index) => [row.id, { rank: index + 1, similarity: row.similarity }])),
        };
      };

      /**
       * The candidates, best first. Reciprocal rank fusion, slightly favouring meaning over literal matches. On its
       * own that puts the best literal-only passage behind fourteen meaning-only ones, and the embedding of a short
       * query is often confidently wrong; so a promoted passage counts as the best match by meaning too. It is a
       * literal hit by definition; with many other words in the query it can fall outside the list of literal candidates.
       */
      const fuse = (ranks, promoted = new Set()) => [...new Set([...ranks.lexical.keys(), ...ranks.semantic.keys(), ...promoted])].map((id) => {
        const lexicalRank = ranks.lexical.get(id) ?? (promoted.has(id) ? LEXICAL_CANDIDATES : null);
        const semanticRank = ranks.semantic.get(id);
        return {
          id,
          score: (lexicalRank ? 0.45 / (60 + lexicalRank) : 0) + (promoted.has(id) ? 0.55 / 61 : semanticRank ? 0.55 / (60 + semanticRank.rank) : 0),
          similarity: semanticRank?.similarity ?? null,
        };
      }).sort((a, b) => b.score - a.score);

      /** The passage of a candidate, or null when it may not be shown or matches too weakly. */
      const passageOf = (candidate) => {
        const row = get.get(candidate.id);
        if (!row || !isAllowed(row)) return null;
        const normalizedContent = normalizeComparable(`${row.title}\n${row.content}`);
        const matchedTerms = queryTerms.filter((term) => normalizedContent.includes(normalizeComparable(term)));
        const lexicalMatch = matchedTerms.length > 0;
        if (!lexicalMatch && minSemanticScore != null && (candidate.similarity == null || candidate.similarity < minSemanticScore)) return null;
        return { row, matchedTerms, lexicalMatch };
      };

      const ranks = ranksFor(filters, filterValues, isAllowed);
      const perDocumentLimit = oneDocument || explain ? limit : MAX_PASSAGES_PER_DOCUMENT;

      /** The results with these passages promoted, and the ids of the documents among them. */
      const assemble = (promoted) => {
        const results = [];
        const documents = new Set();
        const perDocument = new Map();
        for (const candidate of fuse(ranks, promoted)) {
          const passage = passageOf(candidate);
          if (!passage) continue;
          const { row, matchedTerms, lexicalMatch } = passage;
          const key = `${row.corpus}:${row.path}`;
          if ((perDocument.get(key) || 0) >= perDocumentLimit) continue;
          perDocument.set(key, (perDocument.get(key) || 0) + 1);
          documents.add(Number(row.source_id));
          results.push({
            id: Number(row.id),
            sourceId: Number(row.source_id),
            corpus: row.corpus,
            path: row.path,
            title: row.title,
            kind: row.kind,
            page: row.page,
            lines: row.line_start ? `${row.line_start}-${row.line_end}` : null,
            lineStart: row.line_start,
            lexicalMatch,
            matchedTerms: matchedTerms.slice(0, 5),
            semanticScore: candidate.similarity == null ? null : Number(candidate.similarity.toFixed(4)),
            // The place in each half of the search, among its candidates, and the size of the passage.
            lexicalRank: ranks.lexical.get(candidate.id) ?? null,
            semanticRank: ranks.semantic.get(candidate.id)?.rank ?? null,
            // Promoted for a rare word or a document's name, and which passage of its document it is.
            promoted: promoted.has(candidate.id),
            ordinal: row.ordinal,
            chars: row.content.length,
            excerpt: row.content.slice(0, 1200),
          });
          if (results.length >= limit) break;
        }
        return { results, documents };
      };

      // A word that few documents hold says which document and which page. Inside one document every word of
      // the query is such a word, so there the rule has nothing to say and nothing is promoted.
      const { rare, named } = oneDocument ? { rare: [], named: [] } : rarePassages(queryTerms, filters, filterValues);
      const promoted = new Set(rare.map((item) => item.id));
      let found = assemble(promoted);
      // A word that names a document gets a place only while that document is missing from the results.
      for (const candidate of named) {
        if (promoted.size >= RARE_WORDS) break;
        if (candidate.sources.some((id) => found.documents.has(id))) continue;
        promoted.add(candidate.id);
        found = assemble(promoted);
      }

      // The other places: where else the first documents of the results match, by the ranking of the document on
      // its own. The results show two passages of a long document, and the answer is often on another page of it;
      // the candidates of the whole source hold only a few passages of each document, so each one is ranked again.
      if (otherPlaces > 0) {
        const firstOf = new Map();
        for (const result of found.results) if (!firstOf.has(result.sourceId) && firstOf.size < OTHER_PLACES_DOCUMENTS) firstOf.set(result.sourceId, result);
        for (const [sourceId, first] of firstOf) {
          const shown = found.results.filter((result) => result.sourceId === sourceId);
          const shownIds = new Set(shown.map((result) => result.id));
          // A PDF has several passages per page, and a read gives the whole page: one place per page.
          const pages = new Set(shown.map((result) => result.page).filter(Boolean));
          const inside = [[...filters, "c.source_id = ?"], [...filterValues, sourceId]];
          // As a search inside that document would rank it.
          const within = ranksFor(...inside, (source) => Number(source.id) === sourceId && isAllowed(source), oneDocument ? match : matchInside(...inside));
          const places = [];
          for (const candidate of fuse(within)) {
            if (places.length >= otherPlaces) break;
            if (shownIds.has(candidate.id)) continue;
            const passage = passageOf(candidate);
            if (!passage || (passage.row.page && pages.has(passage.row.page))) continue;
            if (passage.row.page) pages.add(passage.row.page);
            places.push({ page: passage.row.page, lineStart: passage.row.line_start, excerpt: excerptAround(passage.row.content, passage.matchedTerms) });
          }
          if (places.length) first.also = places;
        }
      }
      const explained = explain ? {
        lexicalCandidates: ranks.lexical.size,
        semanticCandidates: ranks.semantic.size,
        passages: Number(db.prepare(`SELECT count(*) AS n FROM chunks c JOIN sources s ON s.id=c.source_id${filters.length ? ` WHERE ${filters.join(" AND ")}` : ""}`).get(...filterValues).n),
      } : null;
      return { results: found.results.map(({ id, sourceId, ...result }) => result), embeddingMismatch, ...(explained ? { explain: explained } : {}) };
    } finally {
      db.exec("COMMIT");
    }
  }

  return { search };
}
