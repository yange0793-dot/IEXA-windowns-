# MixRouter transport

Set `IEXA_MIXROUTER_URL=http://127.0.0.1:8787` before starting iExA to send
model inference requests through MixRouter's `/v1/passthrough` endpoint.
This requires a MixRouter build with passthrough support.

iExA continues to select the provider, API key, model, reasoning settings and
service tier. MixRouter compresses eligible inline images using its existing
image compression setting and forwards the response stream unchanged.
Passthrough does not select a different model, prune history, compact context
or retry upstream calls. iExA's existing retry behavior remains in control.
Profiles already pointing at the same MixRouter origin use their original path.

An unset variable keeps the existing direct transport. The relay address must
be a loopback HTTP origin. A configured but unavailable relay produces a
connection error; it does not silently bypass image compression.
