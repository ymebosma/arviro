# Arviro

Arviro is a small [MCP](https://modelcontextprotocol.io) server that lets a local language model search and read your own offline library:

- **documents** in folders on disk (PDF, Markdown, text, HTML, CSV, JSON);
- **Kiwix ZIM files** such as an offline Wikipedia or Wikivoyage;
- **OpenStreetMap extracts**, for questions about places and what is near them.

Everything runs on your own computer. Arviro only reads; it cannot change your files, and the server does not use the internet. There are two exceptions, both yours to choose. One is `arviro library`, a command for you: `update` downloads new editions of ZIM files and map extracts, and `check` and `update` ask Ollama's library whether your models have a newer version. The other is the web as a source for a conversation, which is off unless you switch it on (see [The web, when a reader asks for it](#the-web-when-a-reader-asks-for-it)).

It is made for chat apps that speak MCP, such as [Open WebUI](https://openwebui.com) with a model served by [Ollama](https://ollama.com). It also has a chat page of its own, so that Ollama and Arviro are all you need.

## What the model gets

Three tools, all read-only:

| Tool | What it does |
| --- | --- |
| `search_library` | Searches one source and returns the best passages, each with ready-made arguments for reading on. |
| `read_document` | Returns part of a document (by page for a PDF, by line otherwise) or of an encyclopedia article. |
| `calculate` | Works out an arithmetic expression exactly (+ - * / ^, brackets, `%` for percent, `sqrt()`, `round()`), with a small parser of its own, or gives the date and time now in a time zone (`Asia/Tokyo`). Small models get doses per kilo and litres per person wrong when they work them out themselves. |

Some things are built in because small local models need them:

- **One source per search.** The model chooses a source; the tool description lists your sources with your own descriptions.
- **Search by meaning and by words.** Passages are found with SQLite full-text search and, when Ollama is available, with embeddings. A Dutch question finds an English manual. A word that only a few documents hold (a name, a model number, a rare noun) puts its best passage among the first results, also when the meaning of a short query points elsewhere; a word in the title or file name of only a few documents does the same for a document that would otherwise be missing. A value written as one word ("2000mAh") is also found by its unit, and the other way round. Inside one document, a word that most of its passages hold (the name of the device in the header of every page) is left out of the search by words.
- **The rest of a long document.** A search shows at most two passages of one document, so that a long manual does not fill the results. The answer is often on another page of it: for the first documents of the results the search therefore names up to four other places in the document that match (`also`), by the ranking of that document on its own, each with a line of text and ready-made arguments for reading. With the path of one document as `pathPrefix` the search is inside that document and shows as many of its passages as the limit allows.
- **An evidence check for "who is X?" questions.** A name only counts as confirmed when a source has exactly that title. An unknown name gives "not found", and a misspelled name in an encyclopedia gives "did you mean…", so the model has no reason to make something up.
- **Redirects inside a book.** A book made from a wiki holds its redirects as small pages that only point to another page, and its search returns them. A read follows such a page inside the books of the same source (three times at most), shows the page it leads to from the section it names, and says so.
- **Bounded answers.** Results are short, long documents are read in parts, and each part says how to continue.
- **Protection against loops.** A repeated identical call gets the earlier result back with a note to stop, and there is a call budget per minute.
- **Private and public sources.** Sources marked `private` are only served on `/mcp`; `/public/mcp` leaves them out. This lets you give housemates the library without your personal notes; see [Security](#security) for what that takes.

## Requirements

- Node.js 22.13 or newer.
- Optional, depending on what you want to search:
  - [Ollama](https://ollama.com) with an embedding model, for search by meaning (`ollama pull qwen3-embedding:0.6b`);
  - `pdftotext` from poppler, for PDF files;
  - `kiwix-serve` from [kiwix-tools](https://github.com/kiwix/kiwix-tools), for ZIM files;
  - `osmium` from [osmium-tool](https://osmcode.org/osmium-tool/), for map data.

The install script below takes care of these. By hand, on macOS with Homebrew: `brew install node poppler osmium-tool ollama`; on Debian or Ubuntu: `sudo apt install poppler-utils osmium-tool` with Node.js from [nodejs.org](https://nodejs.org). `arviro setup` downloads kiwix-tools for you on every platform.

## Install

One line, on macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/ymebosma/arviro/main/install.sh | bash
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/ymebosma/arviro/main/install.ps1 | iex
```

The script installs Node.js and the helper programs with the package manager (Homebrew, apt, dnf, pacman or winget), puts the code in `~/arviro`, lets Arviro download kiwix-tools, starts the server now and at every login, and opens the admin page at <http://127.0.0.1:8765/admin/>. Run the same line again later to update. Read [`install.sh`](install.sh) or [`install.ps1`](install.ps1) first if you want to know what it does; `--no-tools` and `--no-service` skip the package manager and the service.

The page shows what is installed and what is missing (with the command to install it, and a button where the page can do it itself), lets you add document folders, choose encyclopedias and maps from the catalogues in your language, download them, and build the search index. Nothing is downloaded until you choose it. The page writes `~/.config/arviro/config.json` for you; see [The admin page](#the-admin-page).

### By hand

Install [Node.js](https://nodejs.org) 22 or newer, then:

```bash
git clone https://github.com/ymebosma/arviro.git
cd arviro
npm install
node bin/arviro.js setup      # downloads kiwix-tools, pulls the embedding model when Ollama runs, and lists what is still missing
npm start                     # starts the server; the first time, the admin page opens in your browser
```

`node bin/arviro.js service install` makes it start at every login; see [Run it as a service](#run-it-as-a-service).

Instead of the admin page, you can copy `arviro.config.example.json` to `~/.config/arviro/config.json`, edit it so that it points at your own folders (see [Configuration](#configuration)), and run:

```bash
node bin/arviro.js doctor     # checks the configuration and the helper programs
node bin/arviro.js index      # builds the search index; run it again after adding documents
```

`node bin/arviro.js library update` downloads the ZIM files and map extracts listed in the configuration; see [Keeping the library up to date](#keeping-the-library-up-to-date).

`npm link` makes the `arviro` command available everywhere, so you can type `arviro serve`.

Try a search without any chat app:

```bash
node bin/arviro.js search library "how do I make water safe to drink?"
node bin/arviro.js read library manuals/water.md
```

## The admin page

`arviro serve` also serves a page for you, the owner, at `/admin/`. It is only reachable from the computer itself, unless `server.authToken` is set; then the page asks for that token. Set `server.admin` to `false` to switch it off.

- **Environment**: the checks of `arviro doctor`, with the command to install what is missing on your platform. The page itself can pull the embedding model and a chat model through Ollama and build the index. Without a chat model it suggests one for the computer's memory: `granite4.2:3b` below 16 GB, `granite4.2` from 16 GB, `qwen3.6` from 32 GB. These are models that call the library tools reliably in measurements by the Survival LLM project; `arviro eval` measures them on your own library.
- **Library**: your document folders (with a folder browser), the download list with what is on disk and how old it is, buttons to check for updates and to update, and a search in the Kiwix catalogue and Geofabrik's region list to add encyclopedias and maps. A few common choices are shown before you search: encyclopedias in your language, and practical know-how for when there is no internet (repair guides, medicine, water, food, power), most of which exists in English only. A search result with few pages for its size gets a line that says so: such a book is mostly files (PDF, video, e-books), and the assistant can search and read its pages only.
- **Chat**: a conversation with a model from Ollama that uses the library, so Arviro works without any other chat app. The model gets the same tools and the same system prompt (`examples/system-prompt.en.md`, with `chat.assistantName` filled in) a chat app would; each search and read is shown in the conversation, with its result. Choose a model that can call tools, such as `qwen3` or `llama3.1`. Around the model the chat does a few things for small local models: thinking is stopped after `chat.thinkBudget` tokens, the last round (`chat.maxRounds`) has no tools so the model has to answer, with a note to give only what a passage states and to say what it did not find, a turn that ends without an answer after its lookups is asked once more with what it found, a round that returns nothing at all, or a tool call that Ollama could not read, is asked once more, a round in which the model keeps writing the same short piece (at most 20 characters, 30 times in a row, not a table rule, a dotted line or code) is stopped at once instead of running on until its room is used up (what it wrote before stands, with a word on why it ends there; in the check round the first answer stands), after an answer that says something was not found the model gets a check round (`chat.check`), and a document or title the answer names that no search or read showed is pointed out. In the check round the model compares its answer with the question and the passages it found, may look things up once more and writes the final answer; numbers in its first answer that stand in no passage it got and not in the conversation are named in the request, to look up once more; the first answer is shown dimmed until then, and stands when the check gives none. With `chat.write` set to `"auto"`, a request to make something (a web page, a script, a drawing) gets a writing step: the model first looks up what it needs and then writes the result in a round of its own, without tools. The source check knows the ways a model names a real source in its own words, and leaves out a question or an offer that closes the sources line ("I can pick those out if you like"): the title with the source or a page behind it, the title in another spelling than the file name or as the document prints it in the text it was shown, a page of the document it read, the source by its description. A code block in an answer is left out of the source check: file names and labels inside code are the code's own. Under each answer the page lists the documents the model actually read. A chat app that only uses the MCP tools answers without these aids; a chat app that lists the assistant as a model gets them (see [The assistant as a model](#the-assistant-as-a-model)).
- **Connect**: the URLs a chat app needs, and the steps for Open WebUI. Tokens are named there only when you have set one.

### The chat page

`arviro serve` also serves the chat by itself, at `/chat/`: a page with the question box, the answers and nothing else, made for a phone as much as for a computer. It is for the people who use the library. They cannot change anything there: the configuration, the downloads and the jobs are on the admin page, which stays with the computer itself.

- The page answers from all sources; `/public/chat/` is the same page for the public sources only. They follow the rules of `/mcp` and `/public/mcp`: with `server.authToken` or `server.publicToken` set, the page asks for that token; without one it asks for nothing and shows nothing about tokens.
- The model is the one of `chat.model` (or the first chat model Ollama has), with the prompt and the aids of the Chat tab. With every question it is told the date and time on this computer (and `chat.home`, when set); a chat app on `/mcp` builds its own prompt and has the `calculate` tool for the time elsewhere. Thinking, lookups and notes are folded away under each answer. An answer's Markdown is shown as such: headings, lists, bold text, code and tables (a table that is wider than a phone scrolls sideways inside the answer, its words kept whole).
- **Sources**, beside the chat on a wide screen and behind a button above the question box on a phone, lists the sources of the page: documents, books and encyclopedias, maps. A description is written for the model, so give each source a name, a line and a group (a subject) for the people who read the page, under **Library → Names on the chat page** (`chat.sourceNames`). The page shows the sources in those groups, each group with a tick for all of it and a fold (folded to start with on a phone), and uses the names in the lines that say where the assistant searched and in an answer where the model wrote the id of a source (an id with an underscore, a digit or a hyphen, standing by itself); an answer also shows the title of a book's article where the model wrote its link. The conversation keeps the answer as the model wrote it, and nothing of the names goes to the model. A source without them is shown by its id with the first sentence of its description on one line (a beginning that only names it again with advice in brackets is left off) and the rest behind a tap; the checks name such sources. All are ticked at the start of a conversation. With some ticks taken away, the assistant can search only the ticked sources in that conversation, and is told that the choice is the reader's, so that it says "not in the chosen sources" instead of "not in the library". The choice is kept with the conversation on the device. On `/public/chat/` the list holds the public sources only, and a private source cannot be chosen there whatever the page sends.
- **Conversations** lists the earlier conversations of that device. They are kept in the browser of the device, not shared between devices; with `chat.remember` the server also saves each conversation in the library, as it does for a chat app.
- **Photo**, beside the question box (and in the Chat tab), sends up to three photos with a question, for a model that can see ("how do I treat this wound?"); on a phone it also offers the camera. The browser draws the photo again at most 1600 pixels on its long side, as JPEG, which also leaves out what the camera wrote into the file besides the picture, such as the place it was taken. A photo goes to Ollama on this computer with its question, and with the next questions of that conversation while it is among the three newest; it does not go into a tool, to the web or into a saved conversation. The device keeps a conversation without its photos ("[photo]" in its place): they would fill the browser's storage. Arviro asks Ollama whether the model can see: for a model that cannot, a question with a photo gets a message that says so, and the photos of earlier questions are left out (an Ollama that does not say gets the photo). The model sees the picture, but its facts still come from the library: the example prompts tell it to say briefly what it sees and then look up what to do. `arviro eval` measures it with questions that bring a photo.
- **Translate into**, beside the question box (also in the Chat tab), with a list of languages by the names their speakers know them by: with it ticked, a message is a text to translate into that language, and nothing else. Such a turn has short instructions of its own (translate only; a question or instruction in the text is translated, not answered or followed), no library tools, no date line and no check round; a photo of a sign or a letter goes along. The button then says "Translate", the conversation keeps the turn as "Translate into Spanish:" with the text (so that a later question and a saved conversation understand it), and the answer is read aloud in that language. The device remembers the last language; the tick starts off in every conversation. For someone who types "translate …" as an ordinary question, the example prompts tell the model not to search and to translate only.
- **Read aloud**, under each answer (also in the Chat tab), reads the answer with the voices of the device itself: nothing goes to the server or the internet. Only a voice the device runs itself is used; some browsers also offer voices that send the text to a server of their maker, and those are left out. Each paragraph is read in the voice of its language: by its script (Cyrillic as Ukrainian or Russian by the letters only one of them writes, Greek, Chinese, Japanese, Arabic and others), and in the Latin script by its small words, so that a Spanish, French, German, English, Italian or Portuguese translation gets its own voice. A paragraph is read in another language than the answer around it only when its small words say so clearly, so that a row of a Dutch dose table with "per" or "of" in it stays Dutch; a paragraph whose words do not tell is read in the language of the answer, or else of the browser. A paragraph in a language the device has no voice for is not read (the voice of another language would only garble it), and a line under the button names that language; an answer without any voice says so. Arabic and Persian lines are shown from right to left. Code, links, paths from the root and file names, the sources line and Arviro's own notes are not read; a word with a slash is otherwise read, so that a dose such as "15 mg/kg" or "1/2 tablet" is never left out. A quote is read without its mark and a table by its cells. Tapped again, it stops. The phone's own dictation key fills the question box; the page has no microphone of its own (a browser allows that only on https or on the computer itself).
- The page's own words are in English, Dutch, German or French, after the browser's language.

To open it on the other devices of your home network, let the server listen on the network, and list the names by which those devices reach your computer:

```json
"server": { "host": "0.0.0.0", "allowedHosts": ["my-computer.local:8765"] }
```

The addresses of the computer's own network connections need no listing: they differ on every network (a phone's hotspot, the computer sharing its own Wi-Fi, a hotel), so the page also works at `http://192.168.1.20:8765/` on whatever network the computer is on. `server.ownAddresses: false` switches that off; then an address has to be listed like a name. On a network you share with strangers (a hotel, an airport), anyone there who finds the port can then use the chat page: set a token, or block incoming connections in the computer's firewall while you are on it.

`0.0.0.0` means every network the computer is on, a VPN included. Then open `http://my-computer.local:8765/` on a phone: the address alone leads to the chat page there, and to the admin page on the computer itself. Opened at a name that is not in `server.allowedHosts`, the page is refused; while that list is still empty, the page opens there, cannot ask, and says which name to add. Mind what this opens: without a token, everyone on that network can search and read every source, through the page and through `/mcp` and `/v1` alike (see [Security](#security)). Ollama answers one question at a time, so a second question waits for the first. Set `server.chatPage` to `false` to switch the page off.

Changes are written to the configuration file (relative to `~` where possible) and take effect at once; only `server.*` settings need a restart. Jobs such as an index build run one at a time in the server, with their log on the page. The MCP endpoints do not change: `/admin/` is not a tool, and the model cannot reach it.

### The web, when a reader asks for it

The library is offline. If you want the assistant to be able to look on the internet as well, you can switch that on; a reader then decides per conversation.

- **Off unless you switch it on.** `web.search` is `false` by default. With it on, the chat page and the Chat tab get a switch, "Also search the internet", which is off at the start of every conversation. Only a conversation whose reader switched it on gets the web.
- **One more source, not another tool.** In such a conversation the model has the source `web` beside the sources of the library: `search_library` with source `web` searches the internet, and `read_document` reads a page that such a search returned. A web search gives the model titles and sites, not the search engine's excerpts: what a page says, it learns by reading the page. The model is told to search the library first and to say when something comes from the web.
- **The search service is SearXNG, and it comes with Arviro when you ask for it.** Arviro does not query a search engine itself. It uses [SearXNG](https://docs.searxng.org), a search service that runs on your own computer, needs no account or key, and asks the search engines for you.

  ```json
  "web": { "search": "searxng" }
  ```

  With that in the configuration, press **Install the web search service** on the Environment tab, or run `arviro setup`. Arviro fetches SearXNG (its source from GitHub, its Python packages from PyPI; about 160 MB) into the folder `searxng` under `dataDir`, writes its settings, and from then on starts it with the server and stops it with the server. It listens on port `web.port` (default 8768) of the computer itself, not on the network. It needs Python 3.10 to 3.13 on the computer, or [uv](https://docs.astral.sh/uv/), which fetches one. An update of Arviro can bring a newer SearXNG; the same button installs it.

  If you already run a SearXNG of your own, name it instead: `"web": { "search": "searxng", "url": "http://127.0.0.1:8888" }`. Its `settings.yml` must have `json` in `search.formats`.
- **What SearXNG is.** A program of its own, not written for Arviro. It gets its results by asking the public search engines the way a browser would; an engine may slow it down or refuse it for a while, and then a search finds less or nothing. Which engines it asks is in its `settings.yml` in that folder, which is yours to edit.
- **Without a connection** the web search fails after `web.timeoutSeconds` (default 8) and the model is told to answer from the library; for the next minute it fails at once, so nobody waits twice.
- **What goes out.** The questions the model searches the web with go to the search service on your computer and from there to the search engines it uses; the pages that are read are fetched from your computer, so their sites see your address. The page says so next to the switch.
- **What is kept in.** Only a link that a web search returned can be read, so a web page cannot make the model fetch an address of its choosing, and with it something from your library. A page is only fetched from an address on the public internet, never from your computer or your home network, also after a redirect. A page is read as text, up to 2 MB, within 12 seconds; a PDF or another file is refused.
- **Not for chat apps.** `/mcp` and `/v1` never have the web: a chat app has no such switch, and it can bring its own web search.
- With `chat.remember`, a conversation that used the web is saved like any other, so answers that rest on web pages can come back in a later search of the conversations.
- A web page is less reliable than your library, and a small model can be misled by what a page says. Measure what the switch does to your model with `arviro eval … --web`, which asks every question with the web switched on. Its table then also says how many questions went to the web, how many web searches and pages that took, and how many questions that the library cannot answer (`"expect": "not-found"`) were answered from the web; those are not counted as misses. In three such runs on one library with one model (46 questions), the model stayed in the library for 37 to 41 of the questions, and the facts and the time did not differ from a run without the web. One kind of answer went wrong: a figure for the owner's own car taken from a search engine's excerpt of a page for another market, in one run even after the model had read a page with the right figure. Telling the model to take figures only from pages it had read did not stop that, which is why a web search no longer shows excerpts. In two runs after that change the figure was right both times, no source was named that had not been read, and the time did not go up. One more thing those runs showed: when the note for the model named the user's car as an example, a question about a car went to the web although the library held the manual, so the note names no examples any more; that last change has not been measured yet.

## Use with Open WebUI

Open WebUI (0.6.31 or newer) connects to MCP servers over Streamable HTTP, which is what `arviro serve` offers.

1. Start Arviro: `arviro serve`.
2. In Open WebUI, as admin, open **Settings** and choose **Integrations** in the admin part. At **External Tool Servers** press **+** and fill in:
   - Type: **MCP (Streamable HTTP)**
   - URL: `http://127.0.0.1:8765/mcp`, or `http://127.0.0.1:8765/public/mcp` for the sources without your private ones
   - Auth: **None**, or **Bearer** with the token when you have set one
   - ID: `arviro`

   With **Access Control** you decide which users may use the connection. To give yourself all sources and others only the public ones, add two connections with different IDs.
3. In a chat, switch the tool on with the integrations button under the message box. To have it on by default, create a model under **Workspace → Models**: choose your Ollama model as base, paste a system prompt (see [`examples/`](examples/); replace `{{assistantName}}` by the name you give the assistant), and tick the Arviro tool server. Leave function calling on **Native**. A model per name, each with its own prompt and access per user or group, gives every user their own assistant on the same library.

Open WebUI puts the connection ID in front of the tool names, so with the ID `arviro` the model sees `arviro_search_library` and `arviro_read_document`. It calls its MCP support experimental; this setup was tested with Open WebUI 0.11.4.

Two things that matter for local models:

- Give the model enough context. Tool results are a few thousand tokens each; a context of 16k tokens or more works well.
- Open WebUI adds its own built-in tools in native mode. For a strictly offline assistant, switch those off for the model (Capabilities → Builtin Tools).

If Open WebUI runs in Docker, `127.0.0.1` is the container itself. Set `server.host` to `0.0.0.0`, add `host.docker.internal:8765` to `server.allowedHosts`, set `server.authToken` and `server.publicToken`, and use `http://host.docker.internal:8765/mcp` with Auth **Bearer**.

### The assistant as a model

With the MCP tools, the chat app talks to Ollama itself and the model answers on its own. Arviro can also offer the assistant of its Chat tab as a model, in the form of OpenAI's API. The chat app then sends the conversation to Arviro, and its users get what the Chat tab does around the model: the thinking budget, the extra tries, the check round and the source check, with the settings under `chat` in the configuration.

| | URL | API key |
|---|---|---|
| All sources | `http://127.0.0.1:8765/v1` | `server.authToken`, when set |
| Public sources only | `http://127.0.0.1:8765/public/v1` | `server.publicToken`, when set |

In Open WebUI, as admin: **Settings → Connections**, switch **OpenAI API** on and add a connection with one of these URLs. The model appears under the name of `chat.assistantName` (its ids are `arviro` and `arviro-public`); with **Access Control** on the model you decide who may use it. It needs no tool server and no system prompt in Open WebUI.

What to know:

- Arviro uses its own system prompt (`chat.systemPrompt`), its own tools and the model of `chat.model`. From the request it takes the texts of the user and the assistant, and the photos of the user's messages; a system prompt, tools, parameters and the model name the chat app sends are left out.
- A photo is taken as an `image_url` part with a `data:` URL (JPEG, PNG, WebP or GIF, at most 6 MB, the three newest of a conversation), as for the chat page. A link to a picture elsewhere is refused: Arviro does not fetch it.
- While a turn runs, the chat app receives the model's thinking, each lookup and Arviro's notes as reasoning, which Open WebUI shows folded. The answer arrives in one piece at the end, because a first answer may still be replaced by the check round, and what a chat app has shown cannot be taken back.
- The chat app keeps the answers of a conversation, not the lookups behind them. In a later turn the model looks things up again when it needs them, and a source that an earlier answer named already is not pointed out again by the source check.
- Open WebUI also asks the model of a conversation for a title, tags and follow-up questions. Give it another model for that, so that these requests do not go through the library: **Settings → Interface → Task Model**, with your Ollama model for both the local and the external one.
- Open WebUI's own web search works with this model when the model's **Function Calling** (under its advanced parameters) is `Legacy`: Open WebUI then searches itself and puts what it found in front of the user's message.
- The endpoints are `GET /v1/models` and `POST /v1/chat/completions`, with and without `stream`. Other chat apps that can use an OpenAI-compatible server should work; this was tested with Open WebUI 0.11.4.

### Remembering conversations

The chat forgets a conversation when it ends: what you told the assistant last week is not there today. With `chat.remember` Arviro saves every conversation as a document in a source you appoint and indexes it after each turn, so that the assistant can find it later like any other document.

```json
{
  "sources": {
    "conversations": { "path": "~/Library/Conversations", "description": "Earlier conversations with the assistant: what the user told it and what it answered.", "private": true }
  },
  "chat": { "remember": { "all": "conversations" } }
}
```

- `all` names the source for conversations held with all sources (the Chat tab and `/v1`), `public` the one for `/public/v1`. A scope without a source is not remembered. Use a source of its own for this, and make its folder yourself: Arviro does not create it, so that a disk that is not connected does not get a folder in its place.
- Who can find a conversation follows from the source it is saved in. Keep the source of `all` private: those conversations hold what your private sources said. You can point both scopes at one public source; then everyone who can use the public endpoints can find every conversation, yours included, and `arviro doctor` says so. A conversation that was saved with all sources stays in that source when a later turn of it comes in through the public endpoint.
- A conversation is one Markdown file, named after its date and first question, with the questions and answers in order. Thinking, lookups and photos are not saved (a question with a photo starts with "[photo]"), and of a very long message only the start and the end. A result from such a source is marked as a conversation, and the model is told that an earlier answer is not proof. A search during a conversation leaves out the document of that same conversation.
- After its system prompt the model is told that the conversation is saved and in which source a later conversation finds it. Without that, a model that is asked to remember something answers that it cannot.
- A chat app sends the whole conversation with each request and no name for it, so Arviro recognises a conversation by the answers it gave before. A turn that is asked again replaces the earlier try, and a conversation that goes another way from an earlier turn is saved beside the first. One case leaves two documents: a first answer that is asked again.
- Everything that goes through the chat is saved: also a chat the chat app calls temporary, and the requests a chat app makes by itself (a title, tags) when it has no other task model. To make the assistant forget a conversation, delete its file; it leaves the index with the next turn or the next `arviro index`. What Arviro needs to recognise a conversation is in the hidden folder `.conversations` of the source, which is never indexed or served.
- `arviro eval` saves nothing. A chat app that only uses the MCP tools talks to a model of its own; Arviro does not see those conversations.
- Measured on one library with one model, one run, so only a large difference would count: with a source of saved conversations the model found 98% of the facts of a list of 46 questions (92% and 100% in two earlier runs without it), chose the right source as often (93%), and searched the conversations for two of the questions, both about something the library does not hold. Asked to remember a fact, it said the conversation is kept; asked for it in a new conversation, it found it there; asked whether an earlier answer was right, it read the document again.

## Use with other MCP clients

Clients that start MCP servers themselves can use the stdio transport:

```json
{
  "mcpServers": {
    "arviro": {
      "command": "node",
      "args": ["/path/to/arviro/bin/arviro.js", "stdio"]
    }
  }
}
```

Add `"--public"` to the arguments to leave out private sources.

## Configuration

The configuration is one JSON file: `~/.config/arviro/config.json`, or the file named by `--config` or `$ARVIRO_CONFIG`. Paths may start with `~`; relative paths are relative to the configuration file.

```json
{
  "dataDir": "~/.local/share/arviro",
  "sources": {
    "library": {
      "path": "~/Library/Offline",
      "description": "Offline reference library: emergency plans, first aid, survival guides and technical manuals.",
      "expandQueries": true,
      "routes": [{ "prefix": "medical", "terms": ["first aid", "medical"] }]
    },
    "notes": { "path": "~/Notes", "description": "Personal notes.", "private": true }
  },
  "kiwix": { "zimDir": "~/Library/Offline/zim" },
  "maps": { "regions": { "lu": "~/Library/Offline/maps/luxembourg-latest.osm.pbf" } }
}
```

| Setting | Meaning |
| --- | --- |
| `dataDir` | Where the search index is kept. Default `~/.local/share/arviro`. |
| `sources.<id>.path` | A folder with documents. The id is what the model uses to choose the source. |
| `sources.<id>.description` | One sentence telling the model what is in the source. Worth writing well. |
| `sources.<id>.private` | `true` hides the source from `/public/mcp` and `arviro stdio --public`. |
| `sources.<id>.expandQueries` | `true` adds cross-language terms to a question (see `search.queryExpansions`). |
| `sources.<id>.routes` | Narrows a search to a folder when the question contains one of the terms. If that finds nothing, the whole source is searched. |
| `sources.<id>.exclude` | Extra folder or file names to leave out. `.git`, `node_modules`, `zim`, `pmtiles` and `vendor` are always left out, as is anything starting with a dot. What is left out is neither indexed nor readable. |
| `kiwix.zimDir` | A folder with `.zim` files. Each file becomes a source named after the first part of its file name: `wikipedia_nl_all_nopic_2026-04.zim` becomes `wikipedia`, and a book named after a website gets a hyphen for each dot (`nhs.uk_en_medicines_2026-09b.zim` becomes `nhs-uk`). When two files share that first part, each is named after its file name without the flavour instead (`wikipedia_nl_all` and `wikipedia_en_medicine`); `arviro doctor` and the Environment tab say so. Of several editions, the newest is used. The second part of the name (`nl`, `en`) is taken as the language: the model is told it, a search that finds nothing is told to try again in that language, and an English book gets the Dutch-to-English `search.queryExpansions` applied. |
| `kiwix.descriptions` | Descriptions per ZIM source, for example `{ "wikipedia": "Wikipedia (offline): general knowledge" }`. A key that names no source (an id that changed, a book that is gone) is reported by `arviro doctor`. |
| `kiwix.port` | Port for the kiwix-serve process that Arviro starts on 127.0.0.1. Default 8767. |
| `kiwix.private` | List of ZIM source ids to treat as private, for example `["wikipedia"]`. |
| `maps.regions` | OpenStreetMap extracts (`.osm.pbf`) by region name. Together they form the source `maps`. |
| `maps.description`, `maps.private` | Description of the map source for the model, and `true` to make it private. |
| `library.downloads` | What `arviro library update` keeps up to date: `{ "zim": "<name>" }` for a book from the Kiwix catalogue, `{ "map": "<region>", "url": "<extract>" }` for a region of `maps.regions`, `{ "file": "<path>", "source": "<id>", "url": "<url>" }` for a document from the web. See [Keeping the library up to date](#keeping-the-library-up-to-date). |
| `library.indexAfterUpdate` | Run the index after a download. Default `true`. |
| `library.keepAwake` | Ask the system not to go to sleep while `library update` is downloading (`caffeinate` on macOS, `systemd-inhibit` on Linux; nothing on Windows). Default `true`. The request ends with the update, also when Arviro is stopped. |
| `library.minFreeGb` | A download that would leave less than this many gigabytes free on its disk is not started. Default 5; `0` switches the check off. The edition that a new one replaces is deleted afterwards, so both have to fit for a moment. |
| `library.keepOldEditions` | Keep earlier editions of a ZIM file after a newer one is downloaded. Default `false`: they are deleted. |
| `library.kiwixCatalog` | The Kiwix catalogue to ask for the latest editions. Default `https://library.kiwix.org/catalog/v2`. |
| `library.geofabrikIndex` | Geofabrik's region list, used by the admin page. Default `https://download.geofabrik.de/index-v1-nogeom.json`. |
| `library.ollamaRegistry` | Where `library check` and `library update` ask whether there is a newer version of the models in Ollama. Default `https://registry.ollama.ai`; `false` switches the question off. |
| `embedding.provider` | `ollama` (default) or `none` for full-text search only. |
| `embedding.url`, `.model`, `.dimensions` | Default `http://127.0.0.1:11434`, `qwen3-embedding:0.6b`, 512. After changing the model or the dimensions, run `arviro index`: it rebuilds the index. Until then, search uses words only and says so. |
| `server.host`, `.port` | Default `127.0.0.1` and 8765. |
| `server.authToken` | Bearer token for `/mcp`, `/v1` and the chat page at `/chat/`: all sources. |
| `server.publicToken` | Bearer token for `/public/mcp`, `/public/v1` and the chat page at `/public/chat/`. The token of `/mcp` is accepted here too. |
| `server.allowedHosts`, `.allowedOrigins` | Extra `Host` and `Origin` header values to accept. A page (the chat page, the admin page) can only ask from an address that is listed in `allowedHosts`, with its port. |
| `server.admin` | `false` switches the admin page at `/admin/` off. Default `true`. |
| `server.chatPage` | `false` switches the chat page at `/chat/` and `/public/chat/` off. Default `true`. Who can open it follows from `server.host`. |
| `server.ownAddresses` | With the server listening beyond loopback, an address of one of the computer's own network connections (with the server's port) is accepted as `Host`, and as the `Origin` of its own pages, without being listed in `allowedHosts`. Default `true`; `false` accepts only what is listed. |
| `search.minSemanticScore` | How similar a passage must be when none of the question's words occur in it. Default 0.76, tuned for `qwen3-embedding`. |
| `search.passageChars` | The size of a passage of a document, in characters (300 to 4000). Default 1500. A smaller passage is ranked more on its own words and meaning and shows less around them. Another size cuts and embeds every document anew at the next `arviro index`. |
| `search.queryExpansions` | List of `[pattern, terms]`: when the pattern matches the question, the terms are added. The default list maps common Dutch emergency and medical words to English. |
| `read.maxChars` | Size of one part returned by `read_document`. Default 12000 characters. |
| `chat.model` | The model for the Chat tab; by default the first chat model Ollama has. |
| `chat.url` | Ollama for the chat, when it is not the one of `embedding.url`. |
| `chat.systemPrompt` | A file with the system prompt. Default `examples/system-prompt.en.md`; `examples/system-prompt.nl.md` is the Dutch one. |
| `chat.assistantName` | What the assistant calls itself; the prompt's `{{assistantName}}` is replaced by it. Default `the assistant`. Arviro is the name of the software, so give the assistant a name of its own here, or write your own prompt file. In Open WebUI, a name per user is a model preset per name (**Workspace → Models**, with its own system prompt and access per user or group). |
| `chat.sourceNames` | What the chat page calls each source, for its readers: `{ "<source id>": { "name": "Cooking questions", "about": "Cooking, baking and preserving", "group": "House and kitchen" } }`. A name of at most 60 characters, one line of at most 120, and the group it is listed under (at most 40); the groups, and the sources inside a group, stand in the order in which they occur here, and a source without a group is listed by its kind. Not sent to the model, which keeps the description of the source. The admin page fills it in under **Library → Names on the chat page**. |
| `chat.home` | The owner's home place, such as `"Zwolle"`. The chat tells the model with every question the date and time on this computer and, when this is set, that the user's home is there unless they say where they are; so "near home" and "how long until" have a starting point. Left out of a conversation that searches the web, where the model could put it in a search. Not set by default. |
| `chat.numCtx`, `.maxRounds` | Context size for the chat (default 16384) and how often the model may call tools in one turn (default 6). |
| `chat.numPredict`, `.timeoutSeconds` | How many tokens the model may generate per answer, thinking included (default 8192), and how long one answer may take (default 600 seconds). A model that keeps thinking blocks every other Ollama request, so a limit matters. |
| `chat.thinkBudget` | Tokens a model may think per round before the chat stops its thinking and asks it to search or answer. Default 4000; `0` means no limit. |
| `chat.check` | The check round on an answer: `"not-found"` (default) only after an answer that says something was not found, `"always"` after every answer the model looked something up for, `"off"` never. A single turn sometimes stops short of what the library holds. Measured on one library with one model: checking every answer raised the share of facts found from 88.5% to 93.8% in a first measurement and from 86.7% to 89.1% over six later runs (eleven questions better, three worse), for about 21 seconds more on an answer of 28 seconds. Checking only "not found" answers costs less, and its gain is not established yet. `arviro eval` shows the facts before and after the check on your own library. |
| `chat.checkThink`, `.checkThinkBudget` | Thinking in the check round: `false` switches it off there, a level name sets another level than `chat.think`, and the budget is in tokens. Unset, the check round follows `chat.think` and `chat.thinkBudget`. Without thinking the check costs almost no time, but in the measurement it gained less (ten questions better, six worse) and one final answer in eight opened with the model's account of its checking. A small budget is the worst of both: the thinking is cut and its time is lost. |
| `chat.write` | The writing step for a request to make something from the library (a web page, an animation, a script, a drawing): `"off"` (default) or `"auto"`. With `"auto"` every turn starts with a short round, without thinking, in which the model says in one word whether the user asks to make something. If so, the model is told to look up what it needs first and not to write yet; then it writes the result in one round without tools, with its own thinking setting and room. Why: a model that thinks at a high level drafts a whole page in its thinking and then has to write it again, and can run out of room before it answers. The check round is skipped when the result holds code (it would have the model write all of it again). Measured on one library with one model, six requests and one or two runs per setting, so only large differences count: the model's one word was right for 77 of 78 messages and took a third of a second; at the thinking level `high` the model did not draft in its thinking (it thought a hundred tokens or so and wrote the page), and the step saved no time (56 to 129 seconds per request over five runs, against 74 without it); at `xhigh` a request took 121 seconds with it and 167 without (one run each). So it is for a model or a level that thinks a page out first. Try it with `arviro eval` and requests of your own (`"expect": "make"`) before you switch it on. |
| `chat.remember` | Where the chat saves its conversations, so that a later conversation can find them: `{ "all": "<source>", "public": "<source>" }`, each the id of a document source. Unset (default), nothing is saved. See [Remembering conversations](#remembering-conversations). |
| `chat.writeThink`, `.writeThinkBudget`, `.writeNumPredict` | Thinking in the write round (`false`, `true` or a level name), its budget in tokens, and the tokens the write round may generate. Unset, the write round follows `chat.think`, `chat.thinkBudget` and `chat.numPredict`. |
| `chat.think` | `false` switches thinking off for models that can think (`qwen3` and the like); `true` switches it on; the name of a level (`"low"`, `"high"`, `"xhigh"`) is passed on as it is, for a model that has levels (`ollama show` lists them; another model answers with an error). Unset leaves it to the model; its thinking is shown dimmed in the chat. A higher level thinks longer, so it may need a higher `chat.thinkBudget` and `chat.numPredict`. With the library tools, thinking off is often the better setting for a small model: answers come faster, and a model that loops in its thinking runs out of room before it answers. |
| `web.search`, `.url`, `.port`, `.timeoutSeconds` | The web as a source for a conversation whose reader asks for it: `false` (default) or `"searxng"`. Without `web.url`, Arviro installs and runs SearXNG itself, on port `web.port` of this computer (default 8768); with `web.url` it uses your own SearXNG service at that address. A search may take `timeoutSeconds` (default 8). With it on, no source of your own can have the id `web`. See [The web, when a reader asks for it](#the-web-when-a-reader-asks-for-it). |
| `guard.windowMs`, `.maxCallsPerWindow`, `.maxCallsTotal` | Loop protection: at most 20 calls per 60 seconds for one connection, and 120 for all connections together. |
| `tools.pdftotext`, `.kiwixServe`, `.osmium` | Paths of the helper programs, when they are not found automatically. |

### Documents

Arviro indexes `.md`, `.txt`, `.html`, `.csv`, `.tsv` and `.json` files up to 8 MB, and `.pdf` files up to 64 MB.

A PDF can have a text copy that is used in its place, for indexing and for reading. That is useful for a scanned PDF, or when you have a better text version than `pdftotext` gives. The copy is `report.txt` next to `report.pdf`, or in a sibling folder named `text` (or `tekst`) when the PDF is in `documents` (or `documenten`). Results still point at the PDF and its page numbers, provided the copy has a form feed between pages, as `pdftotext` writes it.

When the folder of one source lies inside the folder of another, its documents belong to the inner source only. A private folder inside a public one therefore stays private.

### Updating

Run `arviro index` after adding or changing documents. It only processes what changed, and a running server picks up the new index by itself. `arviro index --full` rebuilds everything.

If a source folder cannot be read during a run, for example because a disk is not connected, its documents stay in the index.

### Keeping the library up to date

`arviro library` downloads ZIM files, map extracts and documents from the web, checks their checksums and tells you what is in the library and how old it is. It only touches what is listed under `library.downloads` in the configuration; this is the only part of Arviro that writes to the library, and it is a command for you, not a tool for the model.

```json
"library": {
  "downloads": [
    { "zim": "wikipedia_en_all_nopic" },
    { "zim": "wikivoyage_en_all_maxi" },
    { "map": "lu", "url": "https://download.geofabrik.de/europe/luxembourg-latest.osm.pbf" },
    { "file": "manuals/water-treatment.pdf", "source": "library", "url": "https://example.org/water-treatment.pdf", "note": "Example Org, CC BY 4.0" },
    { "file": "manuals/field-guide-{n}.pdf", "source": "library", "url": "https://example.org/field-guide/{n}.pdf", "range": [1, 12] }
  ]
}
```

The admin page fills this list for you: under **Library** it shows a few common choices for your language (the browser's language to start with), with the practical books that only exist in English next to them, and searches the Kiwix catalogue and Geofabrik's region list for the rest.

- A `zim` entry is the name of a book as the [Kiwix library](https://library.kiwix.org) lists it, without the edition date. Its latest edition is looked up in the Kiwix catalogue and saved in `kiwix.zimDir`; the SHA-256 checksum from the download's metalink file is checked. Earlier editions of the same book are deleted afterwards, unless `library.keepOldEditions` is `true`.
- A `map` entry names a region of `maps.regions` and the URL of its extract, for example from [Geofabrik](https://download.geofabrik.de). The file is saved at the region's path. The checksum is read from `<url>.md5`, as Geofabrik publishes it; set `"checksum"` to another URL (`.md5`, `.sha1` or `.sha256`) for other servers, or to `false` to download without a check.
- A `file` entry is a document a website publishes: a PDF, a manual, a guide. It is saved at `file` inside the document source `source` (which can be left out when there is only one) and indexed with it. When that place lies in a source nested inside `source`, the file belongs to the inner source: it is indexed and listed there, the checks suggest naming that source in the entry, and what was recorded about the file carries over when you do. Whether a newer version exists is told from the server's checksum file when `checksum` is a URL, else from the `ETag` or `Last-Modified` the server sends; without any of these, `--force` downloads it again. Set `checksum` to a hash (`"sha256:…"`, or a bare MD5, SHA-1 or SHA-256) to pin the version you have: the file is then current as long as it has that hash. A file whose checksum is known (pinned, or recorded at download) is hashed by `check` and `update` too, so a damaged or replaced copy is downloaded again by the weekly update. A website that tells nothing about versions (a help page without `ETag` or `Last-Modified`) gets `"refreshDays": 30`: the copy is then fetched again once it is older than that many days. A `note` keeps the source and the licence with the entry, so the list is your inventory. For a numbered series, put `{n}` in the path and the URL and give `"range": [first, last]`; the numbers are padded to the width of the last one (`01` to `12`), or to `pad` digits.

The commands:

```bash
arviro library status             # what is there, how big it is, how old it is, and when it was last verified
arviro library check              # asks the servers whether newer editions exist, also of the models in Ollama; downloads nothing
arviro library update             # downloads what is missing or newer, checks the checksums, then runs the index
arviro library update lu --force  # downloads one item again, even when it is up to date
arviro library verify             # recomputes the checksums of the files on disk
```

`status` also lists ZIM files and map regions that are not in `library.downloads`, so you see everything that is there. The admin page adds files from the web under **Library**; a numbered series is added in the configuration file. A download goes to a `.part` file next to its destination and is only put in place when it is complete and its checksum matches; an interrupted download continues where it stopped the next time. One download that fails does not stop the others, and what failed is tried once more when the rest is done, unless trying again cannot change it (a wrong checksum, a book that is not in the catalogue). While downloads run the computer is asked not to go to sleep, and a download that would fill the disk is not started (`library.keepAwake`, `library.minFreeGb`). A document without a checksum is the exception: it is fetched whole on every attempt and a failed attempt leaves nothing behind, because a web page can differ with every request and nothing would notice two versions glued together. What was downloaded, with its checksum, is kept in `library.json` in `dataDir`.

After a download, `update` runs `arviro index` (switch that off with `--no-index` or `library.indexAfterUpdate`). A running `arviro serve` picks up the new index by itself, but it lists ZIM files when it starts: restart it after a new ZIM edition has arrived.

`check` and `update` (without names) end with a list of the models in Ollama and whether Ollama's library has a newer version of each:

```
Models in Ollama:
qwen3.6:latest        chat model; NEWER at Ollama; get it with: ollama pull qwen3.6:latest; `arviro eval` shows whether its answers changed
qwen3-embedding:0.6b  embedding model; up to date
my-qwen:latest        not in Ollama's library; a model made here with `ollama create` changes only when it is made again from its base model
```

Arviro never pulls a model by itself: a newer chat model can answer differently, so measure it first (see [Measuring how well a model works](#measuring-how-well-a-model-works)), and the embeddings of a newer embedding model do not go together with the ones in the index, so run `arviro index --full` after pulling one. The question goes to Ollama's registry and names each model that the Ollama of the embeddings and of the chat has installed, as `ollama pull` would; a model from another server (`hf.co/...`) and a model that runs in Ollama's cloud are not asked about. `library.ollamaRegistry: false` switches it off.

`arviro service install` runs the update every Sunday at 04:00 (see below). Without the service, a cron line on Linux does the same:

```
0 4 * * 0  /usr/bin/node /path/to/arviro/bin/arviro.js library update >> ~/.local/share/arviro/library.log 2>&1
```

## Measuring how well a model works

Small local models differ a lot in how they use the library: one searches but never reads, another names a source it never opened, a third thinks until it runs out of room. `arviro eval` asks a list of questions to one or more models, through the same code as the Chat tab, and measures that:

```bash
arviro eval my-questions.json --model qwen3.6,granite4.2
```

The questions are yours, about your own library; [`examples/eval.example.json`](examples/eval.example.json) shows the format. Each question can name the `source` it belongs to, or a list of sources that are all right (`["wikibooks_en_all", "wikibooks_nl_all"]`; `"wikipedia"` also matches `wikipedia_nl_all`), the `facts` the answer should contain (each fact a list of wordings, in any language), or `"expect": "not-found"` for a question the library cannot answer, or `"expect": "make"` for a request to make something in code (a page, a script, a drawing), or `"expect": "translate"` for a request to translate a text the question gives (it needs no lookup: the line says SEARCHED FOR A TRANSLATION when the model searched all the same, and the table counts those apart from the questions for the library; put words of the right translation in `facts`); with `"translate": "es"` as well, the question is the text and it is asked the way the Translate choice asks it). A question can bring a photo, `"image": "photos/burn.jpg"` (a path relative to the questions file, or a list of up to three), sent as the chat page sends one. For each question you get one line; for each model a table with the share of facts found, how often it searched, searched the right source and read a document, how often it said so when the library had nothing, how often it asked back instead of answering (a full answer that ends with an offer does not count), how many sources it made up, how many answers hold a figure of its own (a number that stands in no search result, in no document it read and nowhere in the conversation: from its memory, worked out or rounded; the comparison is on the digits, so this is a count to compare runs with, not a verdict on one answer), for how many questions the lookups ran out before it answered (`chat.maxRounds`), how many searches it needed and how often it ran the same search twice, how often a round was asked again (it returned nothing, or a tool call Ollama could not read), and the seconds per answer; when a round was stopped because the model kept writing the same words, the line says REPEATING and the table counts it. A turn in which the model did nothing at all counts as not answered, and is left out of the shares for searching, the right source and reading. When the check round ran (`chat.check`), the table also shows how often, how often it changed the answer, how often its answer was set aside (empty, cut off, or far shorter than the first answer), and the share of facts before the check next to the share after it; the saved answers keep the first answer as `firstAnswer`, and a check answer that was set aside as `checkAnswer`. For a request to make something the line says NOT WHOLE when the answer does not hold exactly one code block, closed, with a page or drawing that runs to its closing tag; the table then shows how often the writing step ran (`chat.write`) and the share of such requests with a whole result. The facts are counted as for any answer. The line of a question says MANY SEARCHES from four searches on. Every answer, with the words of each search and the documents the model saw and read, is kept in a JSON-lines file under `dataDir/evals` (or `--save <folder>`), so you can compare after a change to the prompt or the settings.

`--places` measures the search on its own, without a model. A question can name the place of its answer, `"place": { "source": "library", "path": "manuals/generator.pdf", "page": 42 }` (the page of the file, as the search results give it; `"line"` for a document that is not a PDF; a list of places when several are right), and other wordings to try, `"words": ["fuel tank capacity"]`. For each such question and each wording, `arviro eval questions.json --places` says where the passage of that place comes: on the first screen of a search of the source as a model gets it, or among the other places of its document there; and in the source and inside its own document without the limit per document, with its place in each half of the search (by words, by meaning) among the candidates of that half. "-" means not found, or not among the candidates of that half. A table counts the questions: on the first screen, there or among the other places, among the first five and ten of the document, not found, and not among the candidates of a half. A `*` behind a place marks a passage that was promoted for a rare word. `--replay answers.jsonl` (the saved answers of an earlier run, several files with commas) asks the searches again that the model made then, of the index and the program as they are now, and says per question in how many answers a search showed the place and how many searches come back empty; for the answers with facts it sets shown and not shown against right and wrong, which tells a miss of the search from a miss of the model. The output holds places and counts only, nothing of a document's text, and is saved as JSON lines beside the answers. It takes seconds and the same index gives the same numbers, so it shows what a change to the index or the ranking does before any model is asked.

A model does not answer the same way twice, so a difference between two runs can be chance. `--runs 3` asks each model the questions three times: the table then shows the mean of the runs with the lowest and the highest run behind it, such as `96.5% (93-100)`, and each run gets its own file. Under the table stands what was measured (the check round, the thinking level and its budget), and each file keeps those settings in its first line. A change is real when it is larger than that range. Between runs, and between models, the model that just ran is unloaded, because Ollama can slow down when it serves one conversation after another for a long time; the first question of a run therefore includes loading the model.

## Run it as a service

```bash
arviro service install      # starts Arviro now and at every login, and runs the library update weekly
arviro service status
arviro service uninstall
```

Everything is per user and needs no administrator: on macOS two LaunchAgents in `~/Library/LaunchAgents` (log in `~/Library/Logs/arviro.log`), on Linux a systemd user service and timer in `~/.config/systemd/user` (log with `journalctl --user -u arviro`; `loginctl enable-linger` keeps it running when you are not logged in), on Windows a hidden launcher in the Startup folder and a scheduled task (log in `%LOCALAPPDATA%\Arviro\arviro.log`). The service uses the configuration file the command was given, so `--config` works here too.

## Security

- **Read-only.** `read_document` only returns documents that a source offers. Paths are resolved first, so a symbolic link cannot lead outside the source or into a hidden or excluded folder. No tool writes anything. The one thing the chat itself writes, and only when you set `chat.remember`, is its conversations, into the source you named.
- **Local by default.** The server listens on 127.0.0.1. Requests that carry a web page's `Origin` header or an unknown `Host` header are refused, so a website in your browser cannot query it. A server that listens on the network also accepts the bare addresses of the computer's own network connections as `Host` (`server.ownAddresses`): a website that reaches the server by a name it controls sends that name, never such an address. Mind that on a shared network (a hotel, a station) this lets anyone there who finds the port use the chat page by its address; without a token, that is every source. The server serves two pages itself, and each is accepted from its own origin only. The admin page is only served to connections from the computer itself (or with the token of `/mcp`). The chat page can only ask questions; it is served to whoever can reach the server, and its calls follow the rules of `/mcp` and `/public/mcp`.
- **The admin page changes the configuration.** Anyone who can open it can add folders to the library and start downloads. On a shared computer, set `server.authToken`; then the page needs that token too.
- **No login by default.** Without tokens, every program and every user on the computer can call the endpoints. Private sources are then kept from the public endpoints, but not from someone who calls `/mcp` or `/v1` directly. Set `server.authToken` when that matters, and always when the host is not 127.0.0.1.
- **Private and public.** To share only the public sources with other people, give their chat app the `/public/mcp` URL (or `/public/v1` for the assistant as a model) and keep the token of `/mcp` to yourself. In Open WebUI that means two connections, each with its own access control.
- **The assistant as a model uses your computer.** Whoever can call `/v1` or `/public/v1`, or open the chat page, can keep the chat model busy. They follow the same rules as the MCP endpoints: local by default, and a token when you set one.
- **On a home network without a token** (`server.host` on `0.0.0.0`), everyone who is on that network can search and read every source: guests too, and every program on their devices. That is a choice for a network you trust. `server.allowedHosts` then keeps a website in a browser on that network from reaching the server under a name of its own; list only the addresses of your own computer there.
- **A photo stays on the computer.** A photo with a question goes to Ollama, which runs on this computer, and to nothing else: not into a tool, not to the web (with the web switched on, only the model's search words go out), not into a saved conversation or the index.
- **The web, when switched on, is the one way out.** With `web.search` on, a reader of the chat page can let a conversation search the internet: its questions leave the computer, and web pages come in as untrusted text. Arviro reads only links a search returned and only from public addresses, but it cannot make a web page true. Leave it off if nothing may leave.
- **Documents are untrusted input.** The tool descriptions tell the model so, but a model can still be misled by text in a document. Do not connect Arviro to a model that can also take actions you would not want a document to trigger.
- **Error messages** to the model never contain file paths; details go to the server's log.

## Development

```bash
npm test
```

The tests build a small library in a temporary folder and use stand-ins for Ollama, kiwix-serve, osmium and pdftotext, so none of those need to be installed.

Layout: `bin/arviro.js` is the command line; `src/arviro.js` ties the sources together; `src/documents.js`, `src/kiwix.js` and `src/osm.js` search; `src/reader.js` reads files; `src/indexer.js` builds the index; `src/library.js` downloads and checks library content; `src/models.js` asks whether Ollama has newer versions of the models; `src/mcp.js` and `src/http.js` expose it over MCP; `src/admin.js`, `src/setup.js`, `src/catalogue.js`, `src/configfile.js`, `src/chat.js` and `src/ui/` are the admin page; `src/tools.js` fetches kiwix-tools and `src/service.js` installs the service; `src/citations.js` is the chat's source check and `src/answers.js` recognises a "not found" answer; `src/conversations.js` saves the conversations of `chat.remember`; `src/images.js` checks the photos of a question; `src/eval.js` is `arviro eval`; `install.sh` and `install.ps1` are the installers.

## Not there yet

- Map search only knows places and amenities that OpenStreetMap stores as a point. A hospital or shop drawn as a building outline is not found yet.
- Signed app bundles: the install scripts need git and a package manager. A client for phones.
- Pages to view articles and maps in a browser, so answers can link to them.
- A tool for the assistant's own notes and tasks.

## License

MIT; see [LICENSE](LICENSE).
