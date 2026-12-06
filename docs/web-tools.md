# Web Search And Page Extraction

The built-in `web_search` and `browser_fetch` tools use TinyFish when a
TinyFish API key is configured. Their names, arguments, permissions, and
cancellation behavior stay the same.

Credentials are read from `TINYFISH_API_KEY` first, then the TinyFish CLI's
`~/.tinyfish/config.json` (`api_key`). An explicit environment key takes
precedence. The tools do not copy the key into iExA settings or transcripts.

Search calls TinySearch and returns ranked titles, complete URLs, source
domains, and snippets. `limit` controls the returned results; `recency_days`
is converted to the service's `recency_minutes` filter. An empty search is
a successful search with no matches.

Page reads call TinyFetch and return extracted Markdown, the final URL,
and the page title. `max_length` still bounds the returned page text.
Missing pages, extraction errors, invalid credentials, and cancellation
remain failed tool results.

The requests use fixed HTTPS TinyFish API endpoints. Public page
resolution and extraction happen at TinyFish, so local proxy DNS answers
in the `198.18.0.0/15` range do not prevent these tools from working.
The existing direct-fetch network policy remains in place for installations
without a TinyFish key. Configured TinyFish failures are returned directly.

These two built-in tools do not require an MCP server connection. MCP
servers added separately continue to use the MCP panel and client.
