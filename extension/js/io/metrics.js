// Ready-model metrics: the proxy /upstream route first, the direct
// backend port as a fallback unless the proxy host is blocked. The HTTP
// getter and the staleness check are injected, so the gjs harness can
// load this module and test the chain against stubs.
import { metricsInfo } from '../state/pollstate.js';

export function fetchModelMetrics({ get, isStale, serverUrl, key, m,
                                    proxyBlocked, onDone }) {
    const metricsUrl = serverUrl + '/upstream/' +
        m.model.split('/').map(encodeURIComponent).join('/') + '/metrics';
    get(metricsUrl, key, (err, text) => {
        if (isStale())
            return;
        if (!err && typeof text === 'string') {
            m.metrics = metricsInfo(text);
            onDone();
            return;
        }
        if (proxyBlocked) {
            // The fallback would send the key to an untrusted
            // plaintext host: skip it, metrics stay null.
            m.metrics = null;
            onDone();
            return;
        }
        get(m.proxy + '/metrics', key, (err2, text2) => {
            if (isStale())
                return;
            m.metrics = (!err2 && typeof text2 === 'string')
                ? metricsInfo(text2) : null;
            onDone();
        });
    });
}
