# MixRouter transport

Set `IEXA_MIXROUTER_URL=http://127.0.0.1:8787` before starting iExA to send
model inference requests through MixRouter's `/v1/passthrough` endpoint.
This requires a MixRouter build with passthrough support.

iExA continues to select the provider, API key, model, reasoning settings and
service tier. MixRouter applies its existing historical-image retention
settings, then compresses retained inline images and forwards the response
stream unchanged. With `keep_last_turns: 1`, the current and previous user
turns keep their images and older eligible images become text placeholders.
iExA's original conversation attachments remain unchanged.
Passthrough does not select a different model, compact text context or retry
upstream calls. iExA's existing retry behavior remains in control.
Profiles already pointing at the same MixRouter origin use their original path.

An unset variable keeps the existing direct transport. The relay address must
be a loopback HTTP origin. A configured but unavailable relay produces a
connection error; it does not silently bypass image compression.

## Hundred-round endpoints

Chatflow (`chatflowsai.com`) and Omniai (`omniai.cc`) profiles also compact
inside iExA before the next request reaches 99 native model-response rounds,
even when the token window still has room. The existing checkpoint generator
replaces completed older history with one bounded summary and retains at most
16 recent model rounds, the latest user request and complete tool transactions.
The saved chat transcript is unchanged. Later cycles replace the checkpoint.
The checkpoint call on these endpoints may wait up to ten minutes for the
selected reasoning level; user cancellation still aborts it immediately.

The selected provider, model, reasoning level, system prompt and tool definitions
stay in place. There is no alternate-model answer or verbatim JSON archive.
The stable prompt cache key and session ID survive; a real history replacement
clears only the current Responses turn-routing token. Subsequent tool steps
reuse the new token normally. A checkpoint changes the history prefix once;
requests between checkpoints retain the ordinary cache behavior.

Other endpoint hosts keep the existing token-triggered compaction policy.
