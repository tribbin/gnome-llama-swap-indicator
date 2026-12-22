# Route gates

The path that crosses the shell and preferences. The poll, the unload, and both streams build every `Soup.Message` in `openRequest`. Only the poll classifies a failed handshake. A host whose unverified certificate this process already accepted is refused before a message is built once it leaves the trusted list, because a resumed session would not ask the certificate handler. The streams and the unload treat a rejected certificate as a failed connection. Preferences sends no HTTP. Menu rows, dialog copy, and the metrics fallback are local and are not drawn. `SECURITY-TRUST.md` is the user-facing account.

```mermaid
flowchart TD
  send["Poll, unload, event stream, log stream"] --> open["openRequest"]
  open -->|"keyed plain HTTP, host not trusted"| plain["No message. Plaintext block."]
  open -->|"unverified cert already accepted, host forgotten"| resume["No message. Certificate block."]
  open -->|"otherwise"| msg["Message. Handler uses the current URI."]
  msg --> poll["Poll reads /running"]
  poll -->|"a certificate was presented"| rec["Write tls-observations for that host"]
  poll -->|"the request failed"| cls["classifyTlsFailure"]
  cls -->|"configured host, not trusted"| tls["Certificate block"]
  cls -->|"some other host"| redir["Log that host. Server is down."]
  cls -->|"anything else"| down["Server is down"]
  plain -->|"key removed"| clear["Next poll clears the block"]
  resume --> until["Until approval. Next login handshakes again."]
  tls --> hold["Stays blocked until the panel rebuilds"]
  rec --> prefs["Preferences reads the record"]
  prefs -->|"host matches the entry URL"| row["Badge, or Approve route"]
  prefs -->|"other host, or no record"| quiet["No certificate state"]
  row -->|"Approve or Forget writes trusted-hosts"| rebuild["Panel rebuilds"]
```

Keyed plain HTTP. The blocked row, the approval dialog, then the Unencrypted badge once the host is trusted.

<table>
<tr>
<td><img src="img/prefs-blocked-row.png" alt="Settings with the Trixie server blocked: http://trixie:9000 and an Approve route button" style="max-width: 762px; width: 100%; height: auto;"></td>
<td><img src="img/prefs-blocked-approve-popup.png" alt="Approval dialog: Trust the route to trixie, for http://trixie:9000, warning that plain HTTP sends the API key unencrypted" style="max-width: 422px; width: 100%; height: auto;"></td>
<td><img src="img/prefs-trusted-row.png" alt="Settings after approval: the Trixie row still shows Unencrypted, and trixie is listed under Trusted hosts with Forget" style="max-width: 762px; width: 100%; height: auto;"></td>
</tr>
</table>

HTTPS whose certificate name does not match the host (`https://trixie:18443`, certificate for `127.0.0.1`). The blocked row, the approval dialog, then the Hostname mismatch warning that remains after approval.

<table>
<tr>
<td><img src="img/prefs-cert-blocked-row.png" alt="Settings with the Trixie server blocked: https://trixie:18443 and an Approve route button" style="max-width: 762px; width: 100%; height: auto;"></td>
<td><img src="img/prefs-cert-approve-popup.png" alt="Approval dialog: Trust the certificate for trixie. The certificate name is 127.0.0.1 and does not match the host." style="max-width: 422px; width: 100%; height: auto;"></td>
<td><img src="img/prefs-cert-trusted-row.png" alt="Settings after approval: the Trixie row shows a Hostname mismatch warning, and trixie is listed under Trusted hosts with Forget" style="max-width: 762px; width: 100%; height: auto;"></td>
</tr>
</table>
