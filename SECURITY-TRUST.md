# Trusting a plain-HTTP route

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
instead of sending the key to it.

A server without an API key is not blocked: plain HTTP without a key
exposes status and logs but no secret. It keeps the yellow "Unencrypted"
badge. Loopback addresses (`localhost`, all of `127.0.0.0/8`, `::1`) and
all HTTPS routes are never blocked.

## What the extension never does

The extension never executes remote code. No code path consumes server
data as a command: the only commands it runs are the sharing scripts you
configure yourself in Settings, and the "Open Web UI" action, which hands
your server URL to the desktop's default handler.