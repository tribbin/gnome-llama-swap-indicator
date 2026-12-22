# Route gates

The path that crosses the shell and preferences. The poll, the unload, and both streams build every `Soup.Message` in `openRequest`. Only the poll classifies a failed handshake. A host whose unverified certificate this process already accepted is refused before a message is built once it leaves the trusted list, because a resumed session would not ask the certificate handler. The streams and the unload treat a rejected certificate as a failed connection. Preferences sends no HTTP. Menu rows, dialog copy, and the metrics fallback are local and are not drawn. `SECURITY-TRUST.md` is the user-facing account.

```mermaid
flowchart TD
  send["Poll, unload, event stream, log stream"] --> open["openRequest"]
  open -->|"keyed plain HTTP, host not trusted"| plain["No message. Plaintext block."]
  open -->|"otherwise"| msg["Message. Handler uses the current URI."]
  msg --> poll["Poll reads /running"]
  poll -->|"a certificate was presented"| rec["Write tls-observations for that host"]
  poll -->|"the request failed"| cls["classifyTlsFailure"]
  cls -->|"configured host, not trusted"| tls["Certificate block"]
  cls -->|"some other host"| redir["Log that host. Server is down."]
  cls -->|"anything else"| down["Server is down"]
  plain -->|"key removed"| clear["Next poll clears the block"]
  tls --> hold["Stays blocked until the panel rebuilds"]
  rec --> prefs["Preferences reads the record"]
  prefs -->|"host matches the entry URL"| row["Badge, or Approve route"]
  prefs -->|"other host, or no record"| quiet["No certificate state"]
  row -->|"Approve or Forget writes trusted-hosts"| rebuild["Panel rebuilds"]
```
