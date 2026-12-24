# Trusting routes and certificates

## What the indicator sends

The indicator talks to each server you configure: a status poll and a
metrics fetch, the server's event stream and model log stream, and an
optional unload request when you click "Unload model". If you stored an
API key for a server, the key is sent with those requests as a Bearer
token. Over HTTPS the key and the traffic are encrypted in transit; over
plain HTTP they are not.

## What plain HTTP exposes

On a plain-HTTP route, everything travels in the clear:

- your API key, to anyone who can watch or join the network path. The
  key is the server's only proof of who is calling: whoever holds it can
  use the AI server under your name;
- server, model and activity metadata: which model is loaded, whether it
  is busy, request counts and token counters;
- the log and metrics content the streams deliver;
- integrity: anyone on the path can also modify the traffic, so the
  indicator can be shown a false state.

The indicator only reads status, logs and metrics. It never sends your
prompts or generated text: those flow between your AI client and the
server, and this extension is not in that path.

## What "trust this route" means

Approving a host tells the indicator: I know this route is plain HTTP,
and I accept the exposure above for this host. It makes sense for routes
you control or trust, such as a LAN, a VPN or a tunnel you set up
yourself. For a host reached over the open internet, use HTTPS instead.

Approving adds the hostname to a trusted list you can review in Settings
and remove at any time ("Forget"); removing it blocks the route again.
Approval is per hostname, not per port, and covers any server entry using
that host. Approving does not remove the yellow "Unencrypted" badge: the
badge stays as the at-a-glance reminder that the route is plain HTTP.

## What the block does

When a server entry has an API key and its URL is plain HTTP to a host
that is not on the trusted list, the indicator blocks the route:

- it sends no traffic at all to that host: no polls, no metrics, no event
  stream, no log stream, no unload request;
- the panel icon turns red, the menu grays the server's name and says the
  route needs your approval, with an "Approve route" item to confirm;
- the block lifts when you approve the host, remove the API key, or point
  the entry at HTTPS or a loopback address.

The same gate covers the metrics proxy: when a server reports a proxy
host that is plain HTTP and untrusted, the indicator skips that fetch
instead of sending the key to it, and a proxy host whose certificate
fails verification is still blocked by the certificate gate. Approving
a server does authorize its reported proxy host, though: for a verified
HTTPS proxy, a keyed metrics request can follow the server's report to
a host you did not approve individually.

A server without an API key is not blocked: plain HTTP without a key
exposes status and logs but no secret. It keeps the yellow "Unencrypted"
badge. Loopback addresses (`localhost`, all of `127.0.0.0/8`, `::1`) are
exempt from the plaintext gate. HTTPS routes are covered by the
certificate gate below instead.

## Trusting an HTTPS certificate

An HTTPS route is encrypted, but encryption alone does not say who is on
the other end. The system trust store verifies a certificate against the
certificate authorities it knows; a server whose certificate is
self-signed or issued by a private CA (a homelab CA, a Tailscale
certificate) fails that verification even though the traffic is
end-to-end encrypted and the server is perfectly yours.

The indicator blocks a route whose certificate fails verification when
its host is not on the trusted hosts list:

- it sends no HTTP traffic to that host: no polls, no metrics, no event
  stream, no log stream, no unload request;
- the panel icon turns red, the menu grays the server's name and says
  the certificate is not trusted, with the reason (unknown CA, expired,
  hostname mismatch) and an "Approve route" item;
- Settings shows the same blocked state on the server row: a grayed
  title and an "Approve route" button opening the same certificate
  dialog, fed by the certificate state the indicator recorded;
- unlike the plaintext gate, this covers every HTTPS route, loopback and
  keyless entries included: an unverified chain is an unverified chain.

Approving a host means: I know this certificate is not verified by the
system trust store, and I endorse whatever certificate this host
presents. The connection stays encrypted; the residual risk is
impersonation, not eavesdropping: anyone on the route could answer as
the server, read the traffic including your API key, or alter it. That
makes sense for hosts you control or trust, such as a LAN, a VPN or a
Tailscale network.

Approval is per hostname and not pinned to the current certificate: a
rotated certificate for an approved host is still accepted, and Forget
blocks the route again. After approval:

- an unknown-CA-only certificate shows no badge: the endorsement is the
  state you chose;
- any other certificate problem (expired, hostname mismatch, not yet
  valid, revoked) keeps a yellow warning naming the problem, in the
  server's menu and its settings row, until the certificate is fixed;
- a certificate the system verifies shows nothing, as before.

Approved hosts live in one Settings list ("Trusted hosts") that both
gates read: approving a host for plain HTTP also covers its unverified
HTTPS certificate, and the other way around, because both approvals say
the same thing: I vouch for this host even though the system cannot
verify the route. Forget removes the host and blocks both routes again.
For an HTTPS host this session has already connected to with an
unverified certificate, traffic stops at once; a certificate the system
later trusts is picked up the next time you log in.

## What the extension never does

The extension never executes remote code. No code path consumes server
data as a command: the only commands it runs are the sharing scripts you
configure yourself in Settings, and the "Open Web UI" action, which hands
your server URL to the desktop's default handler.