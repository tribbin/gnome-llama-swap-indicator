// Outbound requests for one llama-swap route. Every Soup message the
// indicator sends is built here, so a caller cannot attach the API key
// and skip the plaintext gate. The decision stays in trust.js.

import Soup from 'gi://Soup';
import { blockDecision } from './trust.js';

// The plaintext gate runs before the message exists, so a blocked route
// never reaches libsoup.
export function openRequest(method, url, key, trustedHosts) {
    if (blockDecision(url, Boolean(key), trustedHosts).blocked)
        return { blocked: true, message: null };
    const msg = Soup.Message.new(method, url);
    if (!msg)
        return { blocked: false, message: null };
    if (key)
        msg.get_request_headers().append('Authorization', 'Bearer ' + key);
    return { blocked: false, message: msg };
}
