# Ego Lite Browser

HTTP/HTTPS links opened from the native application use Ego Lite's installed
`ego-browser nodejs` TaskSpace/Page API. Mail links use the system mail handler.
Browser failures appear in the application; web links never silently fall back
to a different browser.

`browser_control` is the default browser tool. It supports navigation, semantic
snapshots, page lists, click/fill/press/select, evaluation, screenshots and page
cleanup without a CDP endpoint. Each workspace/conversation has its own stable
TaskSpace. End temporary browser work with `action=finish, keep=[]`; keep only
pages that the user needs to view or continue using.

Install Ego Lite and its official CLI before use. The native app resolves
`~/.local/bin/ego-browser` even when Finder's PATH omits it. An explicitly
configured `IEXA_EGO_BROWSER_PATH` overrides that executable. Existing
`desktop_control` calls with a custom loopback `cdpEndpoint` remain supported.
