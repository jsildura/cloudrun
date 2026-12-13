/**
 * Streamflix-only postMessage & ResizeObserver bridge for embedded amdlxd iframes.
 * Strictly validates parent origins to https://streamflix.stream and https://www.streamflix.stream.
 */
(function () {
    'use strict';

    const ALLOWED_PARENT_ORIGINS = new Set([
        'https://streamflix.stream',
        'https://www.streamflix.stream',
    ]);

    function detectEmbedded() {
        try {
            return window.self !== window.top;
        } catch {
            return true;
        }
    }

    const isEmbedded = detectEmbedded();

    let targetOrigin = null;
    try {
        if (document.referrer) {
            const refOrigin = new URL(document.referrer).origin;
            if (ALLOWED_PARENT_ORIGINS.has(refOrigin)) {
                targetOrigin = refOrigin;
            }
        }
    } catch {
        // Ignore invalid referrer
    }

    let resizeObserver = null;
    let resizeRaf = null;
    let lastHeight = 0;

    function measureHeight(targetEl) {
        const el = targetEl || document.querySelector('.app') || document.body;
        if (!el) return 0;
        return Math.ceil(Math.max(el.scrollHeight, document.documentElement.scrollHeight));
    }

    function emit(type, payload = {}) {
        if (!isEmbedded || !targetOrigin || !window.parent) return;
        try {
            window.parent.postMessage(
                {
                    source: 'amdlxd',
                    type,
                    payload,
                },
                targetOrigin
            );
        } catch (err) {
            console.warn('[EmbedBridge] Failed to postMessage:', err);
        }
    }

    function emitResize(targetEl) {
        const height = measureHeight(targetEl);
        if (height > 0 && height !== lastHeight) {
            lastHeight = height;
            emit('amdlxd:resize', { height });
        }
    }

    function startResizeObserver(targetEl) {
        if (!isEmbedded || typeof ResizeObserver === 'undefined') return;
        const el = targetEl || document.querySelector('.app') || document.body;
        if (!el) return;

        if (resizeObserver) {
            resizeObserver.disconnect();
        }
        resizeObserver = new ResizeObserver(() => {
            if (resizeRaf) cancelAnimationFrame(resizeRaf);
            resizeRaf = requestAnimationFrame(() => emitResize(el));
        });
        resizeObserver.observe(el);
        emitResize(el);
    }

    let messageListenerAttached = false;
    function registerHandlers(handlers = {}) {
        if (!isEmbedded || messageListenerAttached) return;
        messageListenerAttached = true;

        window.addEventListener('message', async (event) => {
            if (!ALLOWED_PARENT_ORIGINS.has(event.origin)) return;
            const msg = event.data;
            if (!msg || typeof msg !== 'object' || msg.source !== 'amdlxd') return;

            targetOrigin = event.origin;
            const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};

            try {
                switch (msg.type) {
                    case 'amdlxd:setUrl':
                        if (typeof handlers.setUrl === 'function') {
                            await handlers.setUrl(payload);
                        }
                        break;
                    case 'amdlxd:startDownload':
                        if (typeof handlers.startDownload === 'function') {
                            await handlers.startDownload(payload);
                        }
                        break;
                    case 'amdlxd:setConfig':
                        if (typeof handlers.setConfig === 'function') {
                            await handlers.setConfig(payload);
                        }
                        break;
                    case 'amdlxd:setToken':
                        if (typeof handlers.setToken === 'function') {
                            await handlers.setToken(payload);
                        }
                        break;
                    case 'amdlxd:ping': {
                        const state = typeof handlers.getState === 'function' ? handlers.getState() : {};
                        emit('amdlxd:pong', {
                            height: measureHeight(),
                            ...state,
                        });
                        break;
                    }
                    default:
                        break;
                }
            } catch (err) {
                emit('amdlxd:error', { message: err?.message || String(err) });
            }
        });
    }

    window.AmdlxdEmbed = {
        isEmbedded,
        allowedOrigins: Array.from(ALLOWED_PARENT_ORIGINS),
        emit,
        startResizeObserver,
        registerHandlers,
    };
})();
