# Desktop Memory

IEXA keeps its transcripts, per-session recovery context and context compaction.
Managed memory adds durable facts shared by ordinary conversations. Natural chat
continues to use its separate notebook. This feature adds no Bot namespaces.

After a completed user turn is saved, its user messages and actual tool results
enter a persistent extraction queue. Assistant prose is not evidence. The selected
conversation's configured provider, model, effort and transport extract stable
facts, preferences and verified procedures. Every automatic fact must cite an
exact quote from the supplied user/tool evidence. Failed extraction stays pending
for retry, including after restart. Existing saved conversations are backfilled
at startup; recent turns take priority over the historical queue.

Before an answer, lexical retrieval uses words, Chinese character fragments,
paths and aliases. The same configured model also selects semantically related
facts from the active store. This is model semantic selection, not an embedding
service. There is no fixed recall count or recall byte budget. Normal provider
context capacity still applies. A semantic selection failure is recorded and
keyword results remain available; it is never reported as a successful semantic
recall. Memory calls are included in the ordinary token accounting.
Recalled notes are attached to a copy of the current model request. They do not
enter accumulated agent history or compaction summaries, so a later correction
or forgetting removes the old recalled snapshot from subsequent requests.
Both ordinary and natural-chat recall use a separate message at the request tail;
earlier messages and the persona prompt remain unchanged. Semantic selection puts
the shared fact catalog before the changing query. OpenAI-compatible requests use
stable cache keys, separated between chat, extraction and recall. Responses also
sends the same identity in the `session-id` header, matching Codex cache affinity.
Responses also replays the upstream `x-codex-turn-state` token during tool steps
and resumed work within one user turn. A new user turn gets fresh routing state;
the token is not persisted or shared between concurrent turns.

Background extraction has one worker per store. A failed extraction pauses its
automatic queue, including after restart; new chat turns do not silently retry
the failed billable request. Explicit memory sync retries the saved evidence.
The model request deadline is ten minutes instead of two, retaining the selected
model, effort and output limit. `automaticPaused` exposes this state in the memory
API. Memory usage is also recorded as `memory_provider_usage` in session traces,
with `extract` or `recall` separate from ordinary chat usage.

`managed-memory.json` stores stable IDs, revisions, aliases and source pointers.
Only active current revisions enter recall. Corrections require the current
revision, and old extraction evidence cannot overwrite a newer correction.
Each extracted batch commits atomically; a concurrent revision conflict leaves
the entire batch available for retry without partially applying earlier items.
Forgetting redacts facts and their recorded revision text and prevents automatic
recreation. Legacy daily Markdown is imported once; SOUL.md is excluded. Daily
compatibility logs do not restore corrected or forgotten facts.

The tools remain `memory_write` and `memory_get`. To correct a fact, use
`fact_id` and `expected_revision` from a recall result. To forget, call
`memory_write` with `operation=forget` and that same pair. Omit `limit` on
`memory_get` to return all keyword matches; an explicit limit remains supported.

The authenticated desktop API exposes:

- `GET /api/memory?sessionId=...`: active facts, pending jobs, last extraction,
  last recall IDs/mode and errors.
- `POST /api/memory/sync` with `{ "sessionId": "..." }`: persist and process
  the selected conversation's pending evidence.
- `DELETE /api/memory` with `{ "sessionId": "...", "id": "...",
  "expectedRevision": 1 }`: forget a fact.

Resetting or deleting a conversation first finishes pending extraction; an
extraction failure preserves the conversation. Background extraction and recall
do not alter the core personality prompts or rewrite the delivered answer.
