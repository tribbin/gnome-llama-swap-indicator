// Ready-model metrics: the proxy /upstream route first, the direct
// backend port as a fallback unless the proxy host is blocked. Only a 2xx
// body is metrics; a 404 or 5xx body can parse as zero counters and read a
// running model as idle. The HTTP getter and the staleness check are
// injected, so the gjs harness can load this module and test the chain
// against stubs.
import { metricsInfo } from '../state/pollstate.js';

function is2xx(status) {
    return status >= 200 && status < 300;
}

export function fetchModelMetrics({ get, isStale, serverUrl, key, m,
                                    proxyBlocked, onDone }) {
    const metricsUrl = serverUrl + '/upstream/' +
        m.model.split('/').map(encodeURIComponent).join('/') + '/metrics';
    get(metricsUrl, key, (err, text, status) => {
        if (isStale())
            return;
        if (!err && is2xx(status) && typeof text === 'string') {
            m.metrics = metricsInfo(text);
            onDone();
            return;
        }
        if (proxyBlocked || status === 401 || status === 403) {
            // The fallback carries the same key: it would send it to an
            // untrusted plaintext host, or retry past an auth failure.
            m.metrics = null;
            onDone();
            return;
        }
        get(m.proxy + '/metrics', key, (err2, text2, status2) => {
            if (isStale())
                return;
            m.metrics = (!err2 && is2xx(status2) && typeof text2 === 'string')
                ? metricsInfo(text2) : null;
            onDone();
        });
    });
}
