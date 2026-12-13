# Embedding `amdlxd` on `streamflix.stream`

`amdlxd` (`https://amdlxd.pages.dev`) is configured with CSP `frame-ancestors` and a strict `postMessage` bridge restricted exclusively to:
- `https://streamflix.stream`
- `https://www.streamflix.stream`

*(Controlled by [web/_headers](../web/_headers), [functions/_middleware.js](../functions/_middleware.js), [wrangler.jsonc](../wrangler.jsonc), and [web/js/embed-bridge.js](../web/js/embed-bridge.js).)*

---

## 1. Basic `<iframe>` Snippet

```html
<iframe
  id="amdlxd-frame"
  src="https://amdlxd.pages.dev/?embed=1&bg=transparent"
  style="width: 100%; min-height: 520px; border: 0; color-scheme: dark;"
  allow="clipboard-read; clipboard-write"
  allowfullscreen
></iframe>
```

If your parent page adds a `sandbox` attribute on the iframe, include these tokens so downloads, forms, auth, and modals keep working:
```html
sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"
```

---

## 2. Supported Query Parameters

| Parameter | Value | Effect |
| :--- | :--- | :--- |
| `embed` | `1` | Forces embed mode immediately (automatically detected when inside an iframe too) and skips the splash screen |
| `bg` | `transparent` | Makes the page background transparent so it blends into your Streamflix layout |
| `hideTitle` | `1` | Hides the `amdlxd` heading and subtitle |
| `hideHeader` | `1` | Hides the top badge/logo/settings icon bar (for minimal/programmatic embeds) |
| `compact` | `1` | Reduces outer container spacing |
| `url` | `<encoded Apple Music URL>` | Pre-fills the Apple Music URL input |
| `autoPreview` | `1` | Automatically clicks Preview on load when `url` is set and the user is authenticated |

---

## 3. Auto-Resize & Event Listener Snippet (`streamflix.stream`)

```html
<script>
  const frame = document.getElementById('amdlxd-frame');
  const AMDLXD_ORIGIN = 'https://amdlxd.pages.dev';

  window.addEventListener('message', (event) => {
    if (event.origin !== AMDLXD_ORIGIN) return;
    const msg = event.data;
    if (!msg || msg.source !== 'amdlxd') return;

    switch (msg.type) {
      case 'amdlxd:resize':
        if (msg.payload?.height) {
          frame.style.height = msg.payload.height + 'px';
        }
        break;
      case 'amdlxd:ready':
        console.log('amdlxd ready:', msg.payload);
        break;
      case 'amdlxd:downloadReady':
        console.log('File ready:', msg.payload.filename, msg.payload.downloadUrl);
        break;
      case 'amdlxd:jobUpdate':
        console.log('Progress:', msg.payload.stage, msg.payload.progress + '%');
        break;
      case 'amdlxd:error':
        console.warn('amdlxd error:', msg.payload.message);
        break;
    }
  });

  // Optional: send an Apple Music URL from Streamflix UI to the iframe
  function loadAppleMusicUrl(appleMusicUrl, autoPreview = true) {
    frame.contentWindow?.postMessage(
      { source: 'amdlxd', type: 'amdlxd:setUrl', payload: { url: appleMusicUrl, autoPreview } },
      AMDLXD_ORIGIN
    );
  }
</script>
```

### Inbound Commands (Streamflix → Iframe)

- `amdlxd:setUrl` — `{ url, autoPreview?: boolean }`
- `amdlxd:startDownload` — `{ url?: string }`
- `amdlxd:setConfig` — `{ song_codec?, music_video_remux_format?, music_video_video_quality?, ... }`
- `amdlxd:setToken` — `{ token }` *(useful when a visitor's browser blocks third-party `localStorage` inside iframes)*
- `amdlxd:ping` — returns `{ source: 'amdlxd', type: 'amdlxd:pong', payload: { height, authenticated, storefront, storageBlocked, focusedJobId } }`
