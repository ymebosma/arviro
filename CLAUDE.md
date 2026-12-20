# Arviro

An MCP server that lets a local language model search and read an offline library: document folders, Kiwix ZIM books and OpenStreetMap extracts. README.md describes what it does and how it is configured; this file is for working on the code.

## Commands

- `npm test` runs all tests (`node --test`). Run it before every commit.
- `node bin/arviro.js --help` lists the commands (`serve`, `stdio`, `index`, `search`, `read`, `status`, `doctor`, `setup`, `service`, `eval`, `library`).
- `node bin/arviro.js eval <questions.json> --model a,b [--runs n]` measures chat models on the owner's library (on the owner's computer; the tests use a fake Ollama).

The tests are self-contained: they build a small library in a temporary folder and use stand-ins for Ollama, kiwix-serve, osmium and pdftotext (see `test/helpers.js`), and a stand-in for the Kiwix catalogue and the download servers (`test/library.test.js`). Nothing needs to be installed besides Node.js and the npm dependencies, and no test uses the network.

## Layout

- `bin/arviro.js`: command line.
- `src/arviro.js`: the application; `search` and `read` across sources, with a scope (`all` or `public`).
- `src/config.js`: loads and validates the configuration; derives the sources (ZIM source ids: the first name part, or the series without its flavour when two series share that part; the second name part is the book's language).
- `src/documents.js`: hybrid search (SQLite FTS5 and embeddings) over indexed documents; at most two passages per document, with the other places of a document that match (`also`), and a search inside one document.
- `src/indexer.js`, `src/db.js`, `src/embeddings.js`, `src/copies.js`: building the index.
- `src/library.js`: the `library` command for the owner; downloads ZIM files, map extracts and documents from the web (`file` entries, inside a document source) from `library.downloads`, checks checksums, keeps `library.json` in `dataDir`. Not reachable by the model.
- `src/models.js`: whether Ollama's registry has a newer version of the models installed in Ollama, for `library check`, `library update` and the same jobs of the admin page. It only reports; nothing is pulled.
- `src/awake.js`: asks the system not to go to sleep while `library update` downloads (`caffeinate`, `systemd-inhibit`).
- `src/kiwix.js`: ZIM books through a kiwix-serve child process; a read follows a redirect that a book holds as a page, inside the books of the source.
- `src/osm.js`: map data, indexing and search.
- `src/reader.js`: bounded reading of files inside a source.
- `src/evidence.js`: the verdict for "who is X?" questions.
- `src/guard.js`: protection against repeated tool calls.
- `src/calculate.js`: the aids beyond the library: `calculate` (exact arithmetic by a small parser of its own, no code is run; the time in a time zone through `Intl`, offline), and the line with the date, the time and `chat.home` that `src/chat.js` puts behind every question (not in the system prompt, so Ollama keeps the conversation before it; the home place not in a conversation with the web on).
- `src/mcp.js`, `src/http.js`: the MCP tools (`search_library`, `read_document`, `calculate`), over stdio and stateless Streamable HTTP. `http.js` also serves the admin page and can swap in a new application after a configuration change.
- `src/completions.js`: the chat of `src/chat.js` as a model for other chat apps, in the form of OpenAI's chat completions (`/v1` for all sources, `/public/v1` for the public ones; `GET models`, `POST chat/completions`). The answer goes out once, when it is final; thinking, lookups and notes go out as reasoning.
- `src/chatpage.js`: the chat page for the people who use the library (`/chat/`, `/public/chat/`): its files and what it needs to start; the turn itself is `src/chat.js`, routed in `src/http.js`. The page is `src/ui/chat.html` and `src/ui/chat.js`; it keeps the list of earlier conversations in the browser of the device, and shows the sources of its scope, by the owner's names and groups for readers (`chat.sourceNames`, never sent to the model), of which the reader can choose some for a conversation (the tools of that turn then name those alone). `src/ui/chatview.js` shows a conversation and runs a turn, for this page and for the admin page's Chat tab.
- `src/searxng.js`: the web search service as a part of Arviro (`web.search` without `web.url`): installs SearXNG, a Python program of its own, under `dataDir/searxng` (the source of one fixed commit as an archive, its packages with pip in a virtual environment) and runs it as a child process on a loopback port, as `src/kiwix.js` runs kiwix-serve. The tests use stand-ins for Python, pip and the service.
- `src/web.js`: the web as a source (`web.search`), for a conversation whose reader switched it on: a search through SearXNG (Arviro's own, or the owner's at `web.url`), and reading a page that such a search returned, from a public address only. `src/arviro.js` adds the source `web` for a caller that asks for it (`{ web: true }`); only `src/chat.js` does, for the chat page and the Chat tab.
- `src/admin.js`: the admin page's JSON API and jobs (index, library update, model pull, kiwix-tools); `src/setup.js`: environment checks with platform advice (also `doctor` and `setup`); `src/tools.js`: downloads kiwix-tools into the user's bin folder; `src/service.js`: `service install` for launchd, systemd and the Windows Startup folder; `install.sh` and `install.ps1`: the one-line installers (package manager, clone, `setup`, `service install`); `src/catalogue.js`: curated entries, Kiwix catalogue search, Geofabrik regions; `src/configfile.js`: editing the owner's config file; `src/chat.js`: the Chat tab, Ollama's `/api/chat` with the MCP tools through an in-memory client, plus the aids for small models (thinking budget, a last round without tools, a second try with excerpts, one more try for a round that returns nothing or a tool call Ollama could not read, the check round of `chat.check`, the writing step of `chat.write` for a request to make something); `src/answers.js`: whether an answer says the library does not have something, for the check round and for `eval`; `src/citations.js`: the source check, which points out documents and titles an answer names that no search or read showed; `src/figures.js`: the figures of an answer that no search, no read and nothing said in the conversation holds, counted for `eval`; `src/conversations.js`: the conversations of `chat.remember`, saved as Markdown documents in a source the owner names and indexed after each turn (a conversation is recognised by the answers the assistant gave; its state is in the hidden folder `.conversations` of that source); `src/eval.js`: `arviro eval`, the same chat run over a list of questions (also requests to make something, `expect: "make"`) with scores per model, over several runs with `--runs`, and `--places`, where the passage with an answer comes in a search, without a model; `src/ui/`: the page (plain HTML, CSS and JS; nothing external, because the library is offline).
- `src/images.js`: the photos of a question (the chat page, the Chat tab, `/v1`, `eval`): base64 of a JPEG, PNG, WebP or GIF picture inside the request, never one fetched from an address; the three newest of a conversation go to Ollama with their messages (`src/chat.js`, after asking Ollama whether the model can see), never into a tool, to the web, or into a saved conversation (`src/conversations.js` keeps "[photo]" in front of the question). The page draws a photo again at most 1600 pixels as JPEG (`src/ui/chatview.js`) and keeps none on the device.
- `src/text.js`: text helpers and the two error classes.

## Rules

- Plain ESM JavaScript for Node.js 22.13 or newer, without a build step. The only runtime dependencies are `@modelcontextprotocol/sdk` and `zod`; add one only with a good reason.
- Arviro is read-only. Do not add a tool that changes files in a source. The `library` command and the admin page are the exception: they write ZIM files, map extracts and the configuration file for the owner, never through MCP. So is `chat.remember`: the chat saves its own conversations in the source the owner names, not through a tool, and never anywhere else.
- A conversation is saved in the source of its scope, and one that was saved through the `all` scope is never copied to the source of the `public` scope. Keep the test for that when you change `src/conversations.js`.
- The admin page is served to loopback connections only (or with `server.authToken`), accepts its own origin and no other, and its API takes JSON only. Keep it that way: it changes the configuration and starts downloads.
- Document content reaches a page in two places, both through the MCP tools like any chat app: the Chat tab of the admin page (scope `all`), and the chat page, `/chat/` for the `all` scope and `/public/chat/` for the `public` one. The chat page is served to whoever can reach the server and follows the rules of `/mcp` and `/public/mcp`: the same tokens, the same Host and Origin checks, JSON only. A Host is accepted when it is listed in `server.allowedHosts`, is loopback, or (with the server listening beyond loopback and `server.ownAddresses` on) is a bare address of this computer's own network connections with the server's port, looked up per request; never a name that is not listed. Keep it to the chat: no call of the chat page changes anything on the server, and nothing of the admin page's API answers under it. The owner asked for this page so that the devices of a home network can use the library without another chat app.
- The web is the one way out of the computer for content, and the owner asked for it as an option. Keep it in hand: off unless `web.search` is set; only for a conversation whose reader switched it on (the chat page, the Chat tab, `eval --web`), never on `/mcp` or `/v1`; only a link that a web search returned can be read; a page is fetched from a public address only, judged when the connection is made and again after every redirect (`isPublicAddress` in `src/web.js`). Arviro itself asks no search engine anything: the searching is SearXNG's, a program the owner chose, which Arviro installs and runs only when the owner asks. Keep the tests for these when you change `src/web.js`.
- Every path that comes from a caller goes through `resolveInside` in `src/reader.js`. What the index leaves out (hidden, excluded, nested sources) must not be readable either.
- Every function that returns content takes a scope. When you add a feature, add a test that the `public` scope does not show private sources.
- Code that runs on document content must be linear in the size of the input: no regular expression that can backtrack over an unbounded part of the text. `test/text.test.js` has timing tests for this; extend them when you add a pattern.
- Messages for the model are either a `UserInputError` (the caller's mistake, with advice) or a `ServiceError` (a problem on the server side, in safe words). Any other error is logged and replaced by a generic message. Never put file paths in a message for the model.
- The tool names, descriptions and result texts are the interface for small local models. Keep them short and change them only for a reason; a test with a real model runs on the owner's machine, not here, with `arviro eval`.
- When the index schema changes, raise `INDEX_VERSION` in `src/db.js`. When passages or embedding inputs change in a way that needs new embeddings, change `EMBEDDING_PROFILE`. When only what the full-text rows hold of a passage changes (`searchableText` in `src/text.js`), change `FULLTEXT_PROFILE`: the next build writes those rows again from the stored passages, without new embeddings.
- Keep README.md in step with the defaults in `src/config.js`.
- No personal data in the repository: no real names, home folders, addresses or tokens. Examples use neutral names and places.

## Not in this repository

The library content, the search index and the owner's configuration live on the owner's computer. Checks against real data, Ollama, Kiwix and Open WebUI are done there.

## Open work

- Map search only knows OpenStreetMap nodes. Amenities drawn as building outlines (ways) are missing; indexing them needs their centre point.
- A line longer than 1600 characters is cut when read, and the rest of that line cannot be reached.
- The chat has been tried with one thinking model (Qwen 3.6 through Ollama). Other models may stream differently; `src/chat.js` reads `message.thinking`, `message.content` and `message.tool_calls`.
- Pages to view articles and maps in a browser, so answers can link to them.
- A tool for the assistant's own notes and tasks.
- Titles of "did you mean" suggestions exist for Kiwix sources only.
- A ZIM book that is a collection of PDF files behind a list of titles (the zimgit libraries, some copies of websites) cannot be used: kiwix-serve's search finds nothing in it and a PDF inside a book is refused when read. Using them needs the PDFs taken out of the ZIM and indexed like documents.
- A ZIM book made from a website has the site's menu and footer on every page: a read starts with lines of navigation before the title, and a search snippet can be footer text. That is a weak first screen for a small model. Such a book can also hold the same page several times under language paths (Ready.gov, Appropedia), and those copies take places in the search results.
