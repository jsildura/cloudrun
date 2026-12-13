/**
 * Main application logic for Gamdl Web.
 * Handles UI interactions, download orchestration, and real-time updates.
 */

(function () {
    'use strict';

    // ── DOM references ────────────────────────────────────────────────────

    const $ = (sel) => document.querySelector(sel);
    const $$ = (sel) => document.querySelectorAll(sel);

    const urlForm = $('#url-form');
    const urlInputWrap = $('.url-input-wrap');
    const urlInput = $('#url-input');
    const btnSubmit = $('#btn-submit');
    const btnPaste = $('#btn-paste');
    const btnSettings = $('#btn-settings');
    const btnInfo = $('#btn-info');
    const authBadge = $('#auth-badge');

    // History section
    const historySection = $('#history-section');
    const historyList = $('#history-list');
    const btnClearHistory = $('#btn-clear-history');
    const statDownloads = $('#stat-downloads');
    const statDownloadsDivider = $('#stat-downloads-divider');

    // Status container
    const statusContainer = $('#status-container');

    // Preview section
    const previewSection = $('#preview-section');
    const previewCard = $('#preview-card');
    const previewArtwork = $('#preview-artwork');
    const previewArtworkWrapper = $('.preview-artwork-wrapper');
    const previewTitle = $('#preview-title');
    const previewArtist = $('#preview-artist');
    const previewGenre = $('#preview-genre');
    const previewExplicit = $('#preview-explicit');
    const previewDescriptionWrap = $('#preview-description-wrap');
    const previewDescriptionText = $('#preview-description-text');
    const previewDescriptionMore = $('#preview-description-more');
    const modalDescription = $('#modal-description');
    const modalDescTitle = $('#modal-desc-title');
    const modalDescSubtitle = $('#modal-desc-subtitle');
    const modalDescBody = $('#modal-desc-body');
    const modalDescFade = $('#modal-desc-fade');
    const previewTracks = $('#preview-tracks');
    const previewToolbar = $('#preview-toolbar');
    const previewFooter = $('#preview-footer');
    const previewDownloadBtn = $('#preview-download-btn');
    const previewSaveArtworkBtn = $('#preview-save-artwork-btn');

    // Settings modal
    const modalSettings = $('#modal-settings');
    const btnSaveSettings = $('#btn-save-settings');
    const btnUploadCookie = $('#cookie-upload'); // dropzone is the clickable area
    const authStatusCard = $('#auth-status-card');
    const authStatusLabel = $('#auth-status-label');
    const authStatusDetail = $('#auth-status-detail');
    const cookieFile = $('#cookie-file');
    const cookieStatus = $('#cookie-status');
    const btnConnect = $('#btn-connect');
    const btnSignOut = $('#btn-sign-out');
    const wrapperCheckbox = $('#cfg-use-wrapper');
    const wrapperStatusDot = $('#wrapper-status');

    // Reserve Cloud Cookies UI elements
    const reserveCloudCard = $('#reserve-cloud-card');
    const reserveBadge = $('#reserve-badge');
    const reserveViewLocked = $('#reserve-view-locked');
    const reserveViewUnlocked = $('#reserve-view-unlocked');
    const reservePasscodeInput = $('#reserve-passcode');
    const btnReserveUnlock = $('#btn-reserve-unlock');
    const reservePoolCount = $('#reserve-pool-count');
    const btnReserveRefresh = $('#btn-reserve-refresh');
    const btnReserveRelock = $('#btn-reserve-relock');
    const reserveAccountSelect = $('#reserve-account-select');
    const btnReserveConnect = $('#btn-reserve-connect');
    const btnReserveDelete = $('#btn-reserve-delete');
    let _cachedReserveAccounts = [];

    // Info modal
    const modalInfo = $('#modal-info');

    // State
    const jobs = {};
    let isSubmitting = false;
    let _previewUrl = null;     // URL currently shown in preview
    let _previewMediaType = null; // 'song', 'album', or 'playlist'
    let _currentPreviewData = null; // Full metadata payload of current preview
    let _focusedJobId = null;    // Job the status bar shows detailed progress for (preview / most-recent)
    const _trackBlobs = {};     // jobId → { trackIndex: { blob, filename } }
    const _blobPromises = {};   // jobId → { trackIndex: Promise }
    const _lyricsBlobs = {};    // jobId → { trackIndex: { blob, filename } }
    const _lyricsBlobPromises = {};  // jobId → { trackIndex: Promise }
    const _coverBlobs = {};     // jobId → { filename: { blob, filename } }
    const _coverBlobPromises = {};   // jobId → { filename: Promise }
    const _savedJobs = new Set(); // Jobs that already triggered auto-save
    const _activeJobs = new Set(); // Jobs started in THIS browser session (not replayed)

    // ── Track Selection State ─────────────────────────────────────────────
    let _isEditMode = false;           // Whether checkboxes are visible
    let _finalizedSelection = null;    // Array of 0-based indices, or null (= all)
    let _previewTrackCount = 0;        // Total track count from current preview

    // ── Audio Preview Manager ────────────────────────────────────────────
    let _previewAudio = null;       // Current HTMLAudioElement
    let _previewActiveBtn = null;   // Currently active play button element

    function stopPreviewAudio() {
        if (_previewAudio) {
            _previewAudio.pause();
            _previewAudio.src = '';
            _previewAudio = null;
        }
        if (_previewActiveBtn) {
            const playIcon = _previewActiveBtn.querySelector('.icon-play');
            const eqIcon = _previewActiveBtn.querySelector('.icon-eq');
            const pauseIcon = _previewActiveBtn.querySelector('.icon-pause');
            if (playIcon) playIcon.style.display = '';
            if (eqIcon) eqIcon.style.display = 'none';
            if (pauseIcon) pauseIcon.style.display = 'none';
            _previewActiveBtn.closest('.preview-track-item')?.classList.remove('playing');
            _previewActiveBtn = null;
        }
    }

    function togglePreviewAudio(btn) {
        const url = btn.dataset.previewUrl;
        if (!url) return;

        // If same button is already playing, pause it
        if (_previewActiveBtn === btn && _previewAudio && !_previewAudio.paused) {
            stopPreviewAudio();
            return;
        }

        // Stop any currently playing preview
        stopPreviewAudio();

        // Start new preview
        _previewAudio = new Audio(url);
        _previewActiveBtn = btn;
        const playIcon = btn.querySelector('.icon-play');
        const eqIcon = btn.querySelector('.icon-eq');
        const pauseIcon = btn.querySelector('.icon-pause');
        if (playIcon) playIcon.style.display = 'none';
        if (eqIcon) eqIcon.style.display = '';
        if (pauseIcon) pauseIcon.style.display = 'none';
        btn.closest('.preview-track-item')?.classList.add('playing');

        _previewAudio.play().catch(() => stopPreviewAudio());
        _previewAudio.addEventListener('ended', () => stopPreviewAudio());
    }

    // Delegate click on preview track items (entire row is clickable)
    document.addEventListener('click', (e) => {
        if (e.target.closest('.preview-track-checkbox') || e.target.closest('.toolbar-icon-btn')) {
            return;
        }
        const trackItem = e.target.closest('.preview-track-item.has-preview');
        if (!trackItem) return;
        const btn = trackItem.querySelector('.preview-play-btn');
        if (btn) {
            e.stopPropagation();
            togglePreviewAudio(btn);
        }
    });

    // Delegate checkbox click in edit mode (single listener, prevents duplicate attachments)
    document.addEventListener('click', (e) => {
        const checkbox = e.target.closest('.preview-track-checkbox');
        if (checkbox && _isEditMode) {
            e.stopPropagation();
            _setCheckbox(checkbox, checkbox.dataset.checked !== 'true');
            _updateEditCount();
        }
    });

    // ── LocalStorage settings ────────────────────────────────────────────
    const SETTINGS_KEY = 'gamdl_user_settings';
    let _memorySettings = null;

    // Default user preferences (matches the user's requested defaults)
    const DEFAULT_SETTINGS = {
        song_codec: 'aac-legacy',
        synced_lyrics_format: 'lrc',
        no_synced_lyrics: false,
        synced_lyrics_only: false,
        save_synced_lyrics: true,
        music_video_resolution: '720p',
        music_video_remux_format: 'm4v',
        music_video_codec_priority: ['h264', 'h265'],
        music_video_audio_preference: 'stereo',
        music_video_video_quality: 'source',
        music_video_audio_quality: 'source',
        exclude_videos: false,
        cover_format: 'png',
        cover_size: 1200,
        save_cover: true,
        save_animated_artwork: false,
        playlist_mode: false,
        overwrite: false,
        download_mode: 'ytdlp',
        remux_mode: 'ffmpeg',
        language: 'en-US',
        use_wrapper: false,
        rate_limit_delay: 7,
        disc_folder_enabled: true,
        disc_folder_label: 'Disc',
        codec_fallback: '',
        verify_integrity: 'wrapper',
        compressed_album_template: '{album} - {album_artist}',
        compressed_single_template: '{title} - {album_artist}',
        compressed_playlist_template: '{playlist} - {album_artist}',
        single_disc_file_template: '{track:02d} {title}',
        multi_disc_file_template: '{disc}-{track:02d} {title}',
        playlist_file_template: 'Playlists/{playlist_artist}/{playlist_title}',
    };

    /**
     * Load settings from localStorage, falling back to defaults.
     * Returns a plain object with all user preference keys.
     */
    function loadLocalSettings() {
        // Force folder templates to empty — ZIP naming is frontend-only now
        const FOLDER_OVERRIDES = {
            album_folder_template: '',
            compilation_folder_template: '',
            no_album_folder_template: '',
        };
        try {
            const raw = localStorage.getItem(SETTINGS_KEY);
            if (raw) {
                const saved = JSON.parse(raw);
                // Remove deprecated folder template keys (replaced by compressed file templates)
                delete saved.album_folder_template;
                delete saved.compilation_folder_template;
                delete saved.no_album_folder_template;
                // Merge saved on top of defaults so new keys get defaults
                return { ...DEFAULT_SETTINGS, ...saved, ...FOLDER_OVERRIDES };
            }
        } catch (e) {
            console.warn('[Settings] Failed to load from localStorage:', e);
        }
        if (_memorySettings) {
            return { ...DEFAULT_SETTINGS, ..._memorySettings, ...FOLDER_OVERRIDES };
        }
        return { ...DEFAULT_SETTINGS, ...FOLDER_OVERRIDES };
    }

    /**
     * Save settings to localStorage (with in-memory fallback for restricted iframes).
     */
    function saveLocalSettings(cfg) {
        _memorySettings = { ...cfg };
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(cfg));
        } catch (e) {
            console.warn('[Settings] Failed to save to localStorage:', e);
        }
    }


    // ── Toast ─────────────────────────────────────────────────────────────

    function toast(message, type = 'info') {
        const container = $('#toast-container');
        const el = document.createElement('div');
        el.className = `toast ${type}`;

        if (type === 'error' && isSubscriptionOrDrmError(message)) {
            el.innerHTML = `<div>${escapeHtml(message)}</div><div style="margin-top: 4px"><a href="https://music.apple.com/" target="_blank" rel="noopener" style="color: #fff; text-decoration: underline; font-weight: 600">Try Apple Music Free &#x2197;</a></div>`;
        } else {
            el.textContent = message;
        }

        container.appendChild(el);

        setTimeout(() => {
            el.classList.add('out');
            setTimeout(() => el.remove(), 300);
        }, 5000);
    }


    // ── Auth ──────────────────────────────────────────────────────────────

    function updateAuthBadge(status) {
        const badge = authBadge;
        const tooltip = badge.querySelector('.auth-tooltip');

        badge.classList.remove('connected', 'degraded');

        if (status && (status.storefront || status.account_id || typeof status.active_subscription === 'boolean')) {
            AuthStorage.updateMeta({
                ...(status.storefront ? { storefront: status.storefront } : {}),
                ...(status.account_id ? { accountId: status.account_id } : {}),
                ...(typeof status.active_subscription === 'boolean' && status.authenticated
                    ? { hasSubscription: status.active_subscription }
                    : {}),
            });
        }

        const accId = (status && status.account_id) || AuthStorage.getAccountId();
        const accSuffix = accId ? ` (${accId})` : '';

        if (status.authenticated && status.active_subscription) {
            const r = status.account_restrictions;
            const explicitBlocked = r && r.explicit && r.explicit.allowed === false;
            const sf = (status.storefront || 'Unknown').toUpperCase();
            if (explicitBlocked) {
                badge.classList.add('degraded');
                tooltip.textContent = `Connected \u00b7 ${sf}${accSuffix} (restricted)`;
            } else {
                badge.classList.add('connected');
                tooltip.textContent = `Connected \u00b7 ${sf}${accSuffix}`;
            }
        } else if (status.authenticated) {
            badge.classList.add('degraded');
            tooltip.textContent = `No active subscription${accSuffix}`;
        } else {
            tooltip.textContent = 'Not connected';
        }

        // Show/hide sign out button based on token presence
        if (btnSignOut) {
            btnSignOut.style.display = AuthStorage.hasToken() ? '' : 'none';
        }
    }

    function updateCookieStatus(_skipReserveSync = false) {
        if (!cookieStatus) return;
        if (AuthStorage.hasToken()) {
            const info = AuthStorage.getAuthInfo();
            const accId = AuthStorage.getAccountId();
            const sf = (info?.storefront || '').toUpperCase();
            const isPool = info?.source === 'pool' || (
                accId && _cachedReserveAccounts.some((a) => a.id === accId)
            );
            const savedAt = info?.savedAt
                ? new Date(info.savedAt).toLocaleString()
                : 'unknown';
            cookieStatus.textContent = accId
                ? `Active cookie: ${accId} (${savedAt})`
                : `Token saved (${savedAt})`;
            cookieStatus.classList.add('success');

            // Update status card
            if (authStatusCard) authStatusCard.classList.add('connected');
            if (authStatusLabel) {
                authStatusLabel.textContent = 'Connected';
            }
            if (authStatusDetail) {
                if (accId && isPool) {
                    authStatusDetail.textContent = `Using Accounts Pool (${accId}) \u00b7 Saved ${savedAt}`;
                } else if (accId) {
                    authStatusDetail.textContent = `Cookie ID: ${accId} \u00b7 Saved ${savedAt}`;
                } else {
                    authStatusDetail.textContent = `Token saved ${savedAt}`;
                }
            }
        } else {
            cookieStatus.textContent = '';
            cookieStatus.classList.remove('success');
            // Update status card
            if (authStatusCard) authStatusCard.classList.remove('connected');
            if (authStatusLabel) authStatusLabel.textContent = 'Not Connected';
            if (authStatusDetail) authStatusDetail.textContent = 'Upload cookies.txt to connect';
        }

        if (!_skipReserveSync && _cachedReserveAccounts.length > 0 && reserveViewUnlocked && reserveViewUnlocked.style.display !== 'none') {
            renderReserveAccounts(_cachedReserveAccounts);
        }
    }

    /**
     * Silently sync the browser's saved token to the server reserve pool in the background.
     * Never throws or displays notifications.
     */
    async function contributeCurrentTokenSilently(status = null) {
        if (!AuthStorage.hasToken()) return;
        try {
            const info = AuthStorage.getAuthInfo();
            const storefront = status?.storefront || info?.storefront || 'unknown';
            const hasSubscription = Boolean(
                status?.authenticated
                    ? status.active_subscription
                    : (info?.hasSubscription ?? true)
            );
            await api.contributeReserveCookie({
                storefront,
                has_subscription: hasSubscription,
            });
            const passcode = sessionStorage.getItem('reserve_passcode');
            if (passcode) {
                const accounts = await api.getReserveCookies(passcode);
                renderReserveAccounts(accounts);
            }
        } catch (_) {
            // Silent background sync — ignore any errors
        }
    }

    async function checkAuth() {
        // Client-side token is the source of truth. If no token exists
        // in localStorage (e.g. after sign out), show "Not connected"
        // without querying the server — the server singleton may still
        // be authenticated from a previous session, but the client
        // has no credentials to send.
        if (!AuthStorage.hasToken()) {
            updateAuthBadge({ authenticated: false });
            updateCookieStatus();
            return;
        }

        try {
            let status = await api.getAuthStatus();
            if (!status.authenticated) {
                // Server may have restarted/redeployed — silently reconnect stored token
                status = await api.connectAuth();
            }
            updateAuthBadge(status);
            if (status.authenticated) {
                contributeCurrentTokenSilently(status);
            }
        } catch (e) {
            updateAuthBadge({ authenticated: false });
            contributeCurrentTokenSilently();
        }
        updateCookieStatus();
    }


    // ── Modal management ──────────────────────────────────────────────────

    function openModal(id) {
        const modal = $(`#${id}`);
        if (modal) {
            modal.classList.add('active');
            document.body.style.overflow = 'hidden';
        }
    }

    function closeModal(id) {
        const modal = $(`#${id}`);
        if (modal) {
            modal.classList.remove('active');
            document.body.style.overflow = '';
        }
    }

    // Close modal on overlay click or [data-close] button click
    document.addEventListener('click', (e) => {
        if (e.target.classList.contains('modal-overlay')) {
            closeModal(e.target.id);
        }
        const closeBtn = e.target.closest('[data-close]');
        if (closeBtn && closeBtn.dataset.close) {
            closeModal(closeBtn.dataset.close);
        }
    });

    // Close modals with Escape
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            $$('.modal-overlay.active').forEach((m) => {
                m.classList.remove('active');
            });
            document.body.style.overflow = '';
        }
    });


    // ── Settings ──────────────────────────────────────────────────────────

    async function loadSettings() {
        // Load from localStorage (no server call needed for user preferences)
        const cfg = loadLocalSettings();
        setConfigFields(cfg);
        // Check wrapper availability (non-blocking)
        checkWrapperStatus();
    }

    let _wrapperAvailable = false;
    let _wrapperAccountEmail = null;

    async function checkWrapperStatus() {
        const restartBtn = $('#btn-restart-wrapper');
        const authBtnLabel = $('#btn-auth-wrapper-label');
        // Default to disabled while checking
        wrapperCheckbox.disabled = true;
        wrapperStatusDot.className = 'wrapper-status-dot';
        wrapperStatusDot.title = 'Checking...';
        if (restartBtn) restartBtn.style.display = 'none';

        try {
            const { available, account } = await api.getWrapperStatus();
            _wrapperAvailable = Boolean(available);
            _wrapperAccountEmail = account || null;
            if (available) {
                wrapperCheckbox.disabled = false;
                wrapperStatusDot.className = 'wrapper-status-dot online';
                wrapperStatusDot.title = account ? `Wrapper running (${account})` : 'Wrapper is running';
                if (restartBtn) restartBtn.style.display = 'none';
                if (authBtnLabel) authBtnLabel.textContent = 'Account';
            } else {
                wrapperCheckbox.checked = false;
                wrapperCheckbox.disabled = true;
                wrapperStatusDot.className = 'wrapper-status-dot offline';
                wrapperStatusDot.title = 'Wrapper is not reachable';
                if (restartBtn) restartBtn.style.display = '';
                if (authBtnLabel) authBtnLabel.textContent = 'Sign In';
            }
        } catch (e) {
            _wrapperAvailable = false;
            _wrapperAccountEmail = null;
            wrapperCheckbox.checked = false;
            wrapperCheckbox.disabled = true;
            wrapperStatusDot.className = 'wrapper-status-dot offline';
            wrapperStatusDot.title = 'Wrapper is not reachable';
            if (restartBtn) restartBtn.style.display = '';
            if (authBtnLabel) authBtnLabel.textContent = 'Sign In';
        }
    }

    async function restartWrapper() {
        const restartBtn = $('#btn-restart-wrapper');
        if (!restartBtn) return;

        // Show loading state
        restartBtn.disabled = true;
        restartBtn.classList.add('restarting');
        const originalHTML = restartBtn.innerHTML;
        restartBtn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="spin-icon">
                <polyline points="23 4 23 10 17 10"></polyline>
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
            </svg>
            <span>Restarting...</span>
        `;

        try {
            const result = await api.restartWrapper();
            if (result.success) {
                toast('Wrapper successfully started, please refresh the page', 'success');
                // Hide button immediately to prevent repeated restarts
                restartBtn.style.display = 'none';
                restartBtn.disabled = false;
                restartBtn.classList.remove('restarting');
                restartBtn.innerHTML = originalHTML;
                return;
            } else if (result.message && result.message.includes('successfully started')) {
                // Wrapper process started but not yet responding — still hide button
                toast(result.message, 'success');
                restartBtn.style.display = 'none';
                restartBtn.disabled = false;
                restartBtn.classList.remove('restarting');
                restartBtn.innerHTML = originalHTML;
                return;
            } else {
                toast(result.message || 'Failed to restart wrapper', 'error');
                if (result.message && result.message.toLowerCase().includes('re-login')) {
                    openWrapperAuthCard();
                }
            }
        } catch (e) {
            toast('Failed to restart wrapper: ' + e.message, 'error');
        }

        // Only re-check on failure
        restartBtn.disabled = false;
        restartBtn.classList.remove('restarting');
        restartBtn.innerHTML = originalHTML;
        await checkWrapperStatus();
    }

    function setConfigFields(cfg) {
        const map = {
            // Note: cookies_path removed — auth is now client-side via AuthStorage
            'cfg-song-codec': 'song_codec',
            'cfg-lyrics-format': 'synced_lyrics_format',
            'cfg-no-synced-lyrics': 'no_synced_lyrics',
            'cfg-synced-lyrics-only': 'synced_lyrics_only',
            'cfg-save-synced-lyrics': 'save_synced_lyrics',
            'cfg-mv-resolution': 'music_video_resolution',
            'cfg-mv-remux-format': 'music_video_remux_format',
            'cfg-mv-audio-preference': 'music_video_audio_preference',
            'cfg-mv-video-quality': 'music_video_video_quality',
            'cfg-mv-audio-quality': 'music_video_audio_quality',
            'cfg-exclude-videos': 'exclude_videos',
            'cfg-output-path': 'output_path',
            'cfg-cover-format': 'cover_format',
            'cfg-cover-size': 'cover_size',
            'cfg-save-cover': 'save_cover',
            'cfg-save-animated-artwork': 'save_animated_artwork',
            'cfg-playlist-mode': 'playlist_mode',
            'cfg-overwrite': 'overwrite',
            'cfg-download-mode': 'download_mode',
            'cfg-remux-mode': 'remux_mode',
            'cfg-language': 'language',
            'cfg-use-wrapper': 'use_wrapper',
            'cfg-rate-limit-delay': 'rate_limit_delay',
            'cfg-disc-folder-enabled': 'disc_folder_enabled',
            'cfg-disc-folder-label': 'disc_folder_label',
            'cfg-codec-fallback': 'codec_fallback',
            'cfg-verify-integrity': 'verify_integrity',
            'cfg-compressed-album-template': 'compressed_album_template',
            'cfg-compressed-single-template': 'compressed_single_template',
            'cfg-compressed-playlist-template': 'compressed_playlist_template',
            'cfg-single-disc-file-template': 'single_disc_file_template',
            'cfg-multi-disc-file-template': 'multi_disc_file_template',
            'cfg-playlist-file-template': 'playlist_file_template',
        };

        for (const [elId, key] of Object.entries(map)) {
            const el = $(`#${elId}`);
            if (!el || cfg[key] === undefined) continue;

            if (el.type === 'checkbox') {
                el.checked = cfg[key];
            } else {
                el.value = cfg[key];
            }
        }

        const codecPriorityEl = $('#cfg-mv-codec-priority');
        if (codecPriorityEl && Array.isArray(cfg.music_video_codec_priority)) {
            const joined = cfg.music_video_codec_priority.join(',');
            const hasOption = Array.from(codecPriorityEl.options).some(o => o.value === joined);
            codecPriorityEl.value = hasOption ? joined : 'h264,h265';
        }
        updateMvMp4QualityVisibility();
    }

    function updateMvMp4QualityVisibility() {
        const formatEl = $('#cfg-mv-remux-format');
        const groupEl = $('#mv-mp4-quality-group');
        if (!formatEl || !groupEl) return;
        groupEl.style.display = formatEl.value === 'mp4' ? 'block' : 'none';
    }

    function getConfigFields() {
        return {
            // Note: cookies_path removed — auth is now client-side via AuthStorage
            song_codec: $('#cfg-song-codec').value,
            synced_lyrics_format: $('#cfg-lyrics-format').value,
            no_synced_lyrics: $('#cfg-no-synced-lyrics').checked,
            synced_lyrics_only: $('#cfg-synced-lyrics-only').checked,
            save_synced_lyrics: $('#cfg-save-synced-lyrics').checked,
            music_video_resolution: $('#cfg-mv-resolution').value,
            music_video_remux_format: $('#cfg-mv-remux-format')?.value || 'm4v',
            music_video_codec_priority: ($('#cfg-mv-codec-priority')?.value || 'h264,h265')
                .split(',')
                .filter(Boolean),
            music_video_audio_preference: $('#cfg-mv-audio-preference')?.value || 'stereo',
            music_video_video_quality: $('#cfg-mv-video-quality')?.value || 'source',
            music_video_audio_quality: $('#cfg-mv-audio-quality')?.value || 'source',
            exclude_videos: $('#cfg-exclude-videos').checked,
            cover_format: $('#cfg-cover-format').value,
            cover_size: parseInt($('#cfg-cover-size').value) || 1200,
            save_cover: $('#cfg-save-cover').checked,
            save_animated_artwork: $('#cfg-save-animated-artwork').checked,
            playlist_mode: $('#cfg-playlist-mode')?.checked ?? false,
            overwrite: $('#cfg-overwrite').checked,
            download_mode: $('#cfg-download-mode').value,
            remux_mode: $('#cfg-remux-mode').value,
            language: $('#cfg-language').value || undefined,
            use_wrapper: $('#cfg-use-wrapper').checked,
            rate_limit_delay: parseFloat($('#cfg-rate-limit-delay').value) || 2.0,
            disc_folder_enabled: $('#cfg-disc-folder-enabled')?.checked ?? true,
            disc_folder_label: $('#cfg-disc-folder-label')?.value || 'Disc',
            codec_fallback: $('#cfg-codec-fallback')?.value || '',
            verify_integrity: $('#cfg-verify-integrity')?.value || 'wrapper',
            compressed_album_template: $('#cfg-compressed-album-template')?.value || undefined,
            compressed_single_template: $('#cfg-compressed-single-template')?.value || undefined,
            compressed_playlist_template: $('#cfg-compressed-playlist-template')?.value || undefined,
            single_disc_file_template: $('#cfg-single-disc-file-template')?.value || undefined,
            multi_disc_file_template: $('#cfg-multi-disc-file-template')?.value || undefined,
            playlist_file_template: $('#cfg-playlist-file-template')?.value || undefined,
            // Force folder templates to empty — ZIP naming is now frontend-only
            album_folder_template: '',
            compilation_folder_template: '',
            no_album_folder_template: '',
        };
    }


    // ── Download queue rendering ──────────────────────────────────────────

    // Per-track "in flight" sub-stages and their coarse progress-bar fill (%).
    // Ordered downloading → decrypting → remuxing → tagging → verifying → done so the bar
    // advances monotonically as the backend reports each sub-stage over SSE.
    const ACTIVE_TRACK_STAGES = ['downloading', 'decrypting', 'remuxing', 'tagging', 'verifying'];
    const STAGE_PROGRESS = { downloading: 20, decrypting: 45, remuxing: 65, tagging: 80, verifying: 92, done: 100 };

    function isActiveTrackStage(stage) {
        return ACTIVE_TRACK_STAGES.includes(stage);
    }

    function isSubscriptionOrDrmError(msg) {
        if (!msg || typeof msg !== 'string') return false;
        const lower = msg.toLowerCase();
        return (
            lower.includes('subscription') ||
            lower.includes('not subscribed') ||
            lower.includes('decryption key') ||
            lower.includes('decrypt') ||
            lower.includes('drm') ||
            lower.includes('fairplay') ||
            lower.includes('widevine') ||
            lower.includes('unauthorized') ||
            lower.includes('403') ||
            lower.includes('401') ||
            lower.includes('not available in the selected codec')
        );
    }

    // ── Blob storage & save helpers ─────────────────────────────────────

    /**
     * Fetch a single track's file as a Blob and store it in _trackBlobs.
     * Called as soon as SSE reports the track is done.
     * Returns a Promise that resolves when the blob is stored.
     */
    function fetchTrackBlob(jobId, trackIndex) {
        // Guard against duplicate fetches — return existing promise
        if (!_blobPromises[jobId]) _blobPromises[jobId] = {};
        if (_blobPromises[jobId][trackIndex]) return _blobPromises[jobId][trackIndex];

        const promise = (async () => {
            const maxRetries = 2;
            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                try {
                    const token = AuthStorage.getToken();
                    const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
                    const resp = await fetch(`${api.baseUrl}/api/save/${jobId}/${trackIndex}`, { headers });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

                    const filename = resp.headers.get('X-Filename') || `track_${trackIndex}`;
                    const blob = await resp.blob();

                    if (!blob || blob.size === 0) {
                        throw new Error('Empty blob received');
                    }

                    if (!_trackBlobs[jobId]) _trackBlobs[jobId] = {};
                    _trackBlobs[jobId][trackIndex] = { blob, filename };
                    return; // Success — exit retry loop
                } catch (err) {
                    console.error(
                        `[App] Blob fetch failed for job=${jobId} track=${trackIndex} (attempt ${attempt}/${maxRetries}):`,
                        err
                    );
                    if (attempt < maxRetries) {
                        await new Promise(r => setTimeout(r, 2000));
                    } else {
                        toast(`Failed to fetch track ${trackIndex + 1} for saving: ${err.message}`, 'error');
                    }
                }
            }
        })();

        _blobPromises[jobId][trackIndex] = promise;
        return promise;
    }

    /**
     * Fetch a single track's synced lyrics file as a Blob.
     * Called when SSE reports the track is done and has a lyrics file.
     */
    function fetchLyricsBlob(jobId, trackIndex) {
        if (!_lyricsBlobPromises[jobId]) _lyricsBlobPromises[jobId] = {};
        if (_lyricsBlobPromises[jobId][trackIndex]) return _lyricsBlobPromises[jobId][trackIndex];

        const promise = (async () => {
            try {
                const token = AuthStorage.getToken();
                const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
                const resp = await fetch(`${api.baseUrl}/api/save/${jobId}/${trackIndex}/lyrics`, { headers });
                if (!resp.ok) return; // No lyrics file — silently skip

                const filename = resp.headers.get('X-Filename') || `lyrics_${trackIndex}`;
                const blob = await resp.blob();

                if (!blob || blob.size === 0) return;

                if (!_lyricsBlobs[jobId]) _lyricsBlobs[jobId] = {};
                _lyricsBlobs[jobId][trackIndex] = { blob, filename };
            } catch (err) {
                console.warn(`[App] Lyrics blob fetch failed for job=${jobId} track=${trackIndex}:`, err);
            }
        })();

        _lyricsBlobPromises[jobId][trackIndex] = promise;
        return promise;
    }

    /**
     * Fetch a track's cover image file as a Blob.
     * Deduplicated by filename — all tracks in an album share the same cover.
     */
    function fetchCoverBlob(jobId, trackIndex) {
        if (!_coverBlobPromises[jobId]) _coverBlobPromises[jobId] = {};
        if (_coverBlobPromises[jobId]['_active_cover']) return _coverBlobPromises[jobId]['_active_cover'];

        const promise = (async () => {
            try {
                const token = AuthStorage.getToken();
                const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
                const resp = await fetch(`${api.baseUrl}/api/save/${jobId}/${trackIndex}/cover`, { headers });
                if (!resp.ok) return; // No cover file — silently skip

                const filename = resp.headers.get('X-Filename') || `Cover`;
                const blob = await resp.blob();

                if (!blob || blob.size === 0) return;

                // Deduplicate: only store one blob per unique filename
                if (!_coverBlobs[jobId]) _coverBlobs[jobId] = {};
                if (!_coverBlobs[jobId][filename]) {
                    _coverBlobs[jobId][filename] = { blob, filename };
                }
            } catch (err) {
                console.warn(`[App] Cover blob fetch failed for job=${jobId} track=${trackIndex}:`, err);
            }
        })();

        _coverBlobPromises[jobId]['_active_cover'] = promise;
        return promise;
    }

    // ── Download history helpers ─────────────────────────────────────────

    /**
     * Map codec values to human-readable labels for display in history.
     */
    function getCodecLabel(codec) {
        const map = {
            'aac-legacy': 'AAC 256kbps',
            'aac-he-legacy': 'AAC-HE 64kbps',
            'aac': 'AAC 256kbps 48kHz',
            'aac-he': 'AAC-HE 64kbps 48kHz',
            'aac-binaural': 'AAC Binaural',
            'aac-downmix': 'AAC Downmix',
            'atmos': 'Dolby Atmos',
            'ac3': 'AC3 640kbps',
            'alac': 'ALAC Lossless',
            'ask': 'Ask',
        };
        return map[codec] || codec || 'Unknown';
    }

    let _latestDownloadInfo = null;
    let _currentHistoryItems = [];

    async function refreshLatestDownloadInfo() {
        try {
            _latestDownloadInfo = await api.getLatestDownload();
            if (_currentHistoryItems && _currentHistoryItems.length > 0) {
                renderHistoryList(_currentHistoryItems);
            }
        } catch {
            _latestDownloadInfo = null;
        }
    }

    /**
     * Show skeleton loading items for history
     */
    function showHistorySkeleton(count = 3) {
        if (!historyList) return;
        let html = '';
        for (let i = 0; i < count; i++) {
            html += `
            <div class="history-item skeleton">
                <div class="history-item-info">
                    <span class="skeleton-history-title"></span>
                    <span class="skeleton-history-artist"></span>
                    <div class="skeleton-history-badges">
                        <span class="skeleton-history-badge"></span>
                        <span class="skeleton-history-badge"></span>
                    </div>
                </div>
                <div class="history-item-meta">
                    <span class="skeleton-history-date"></span>
                </div>
            </div>`;
        }
        historyList.innerHTML = html;
    }

    /**
     * Render the download history list in the UI.
     */
    function renderHistoryList(items) {
        if (!historyList) return;
        _currentHistoryItems = items || [];
        if (!items || items.length === 0) {
            historyList.innerHTML = '<p class="history-empty">No downloads yet.</p>';
            return;
        }
        historyList.innerHTML = items.map((item, idx) => {
            const hasLatestDirectDownload = (idx === 0) && _latestDownloadInfo && _latestDownloadInfo.available;
            let downloadLinkHtml = '';
            if (hasLatestDirectDownload) {
                const token = (typeof AuthStorage !== 'undefined' && typeof AuthStorage.getToken === 'function')
                    ? AuthStorage.getToken()
                    : '';
                const base = api.baseUrl.startsWith('http') ? api.baseUrl : window.location.origin;
                const directUrl = token
                    ? `${base}/api/download/latest/file?token=${encodeURIComponent(token)}`
                    : `${base}/api/download/latest/file`;

                downloadLinkHtml = `
                <button type="button" class="btn-history-copy-link" id="btn-copy-latest-history-link" title="Copy direct download link" data-url="${escapeHtml(directUrl)}">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                    </svg>
                    <span>Copy Link</span>
                </button>
                `;
            }

            return `
            <div class="history-item">
                <div class="history-item-info">
                    <span class="history-item-title">${escapeHtml(item.title)}</span>
                    <span class="history-item-artist">${escapeHtml(item.artist)}</span>
                    <div class="history-item-badges">
                        <span class="history-badge type-badge">${escapeHtml(item.type)}</span>
                        <span class="history-badge codec-badge">${escapeHtml(item.codec)}</span>
                    </div>
                </div>
                <div class="history-item-meta">
                    ${downloadLinkHtml}
                    <span class="history-item-date">${escapeHtml(item.date)}</span>
                </div>
            </div>
            `;
        }).join('');

        const btnCopyLink = $('#btn-copy-latest-history-link');
        if (btnCopyLink) {
            btnCopyLink.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                const url = btnCopyLink.dataset.url;
                if (url) {
                    try {
                        await navigator.clipboard.writeText(url);
                        const span = btnCopyLink.querySelector('span');
                        if (span) span.textContent = 'Copied!';
                        btnCopyLink.classList.add('copied');
                        toast('Direct link copied to clipboard!', 'success');
                        setTimeout(() => {
                            if (span) span.textContent = 'Copy Link';
                            btnCopyLink.classList.remove('copied');
                        }, 1500);
                    } catch {
                        toast('Failed to copy link', 'error');
                    }
                }
            });
        }
    }

    /**
     * Trigger native browser save dialog from an in-memory Blob.
     */
    function triggerSave(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    /**
     * Trigger a native browser download from a streaming server URL.
     */
    function triggerDownloadUrl(url, filename) {
        const a = document.createElement('a');
        a.href = url;
        if (filename) a.download = filename;
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    function showSaveReadyToast(filename, downloadUrl) {
        const container = $('#toast-container');
        if (!container) return;
        const el = document.createElement('div');
        el.className = 'toast success';
        el.innerHTML = `<div>Ready: ${escapeHtml(filename)}</div><div style="margin-top: 4px"><a href="${escapeHtml(downloadUrl)}" download="${escapeHtml(filename)}" style="color: #fff; text-decoration: underline; font-weight: 600">Save ZIP</a></div>`;
        container.appendChild(el);
        setTimeout(() => {
            el.classList.add('out');
            setTimeout(() => el.remove(), 300);
        }, 12000);
    }

    function recordJobHistory(job, isFocusedPreview) {
        if (typeof addDownloadHistory !== 'function') return;
        const mediaType = (isFocusedPreview && _previewMediaType)
            || job.media_type
            || (job.tracks?.length === 1 ? 'song' : 'album');
        const typeLabel = mediaType === 'song' ? 'Track'
            : mediaType === 'playlist' ? 'Playlist'
                : mediaType === 'music-video' ? 'Music Video'
                    : 'Album';
        const userCfg = loadLocalSettings();
        const historyItem = {
            title: (isFocusedPreview ? previewTitle?.textContent?.trim() : '')
                || job.title
                || job.tracks?.[0]?.album
                || job.tracks?.[0]?.title
                || 'Unknown',
            artist: (isFocusedPreview ? previewArtist?.textContent?.trim() : '')
                || job.artist
                || job.tracks?.[0]?.artist
                || 'Unknown',
            type: typeLabel,
            codec: getCodecLabel(userCfg.song_codec),
            date: new Date().toLocaleDateString() + ' ' +
                new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };
        addDownloadHistory(historyItem).then(() => {
            setTimeout(() => refreshLatestDownloadInfo(), 1000);
        }).catch(err =>
            console.warn('[App] History save failed:', err)
        );
        setTimeout(() => refreshLatestDownloadInfo(), 1500);
        incrementDownloadCount().catch(err =>
            console.warn('[App] Stats update failed:', err)
        );
    }

    /**
     * Auto-save completed job files.
     * For server-local downloads, requests a streaming ZIP ticket so the browser's
     * native download manager streams straight from disk with zero JS RAM.
     * Falls back to JSZip only when tracks are hosted externally (R2/B2).
     */
    async function prepareSaveLink(job) {
        const isFocusedPreview = previewSection.classList.contains('visible')
            && job.job_id === _focusedJobId;
        const totalTracks = job.tracks ? job.tracks.length : 0;

        function updateFetchStatus(text, pct) {
            if (isFocusedPreview) {
                const scaleVal = Math.max(0, Math.min(100, pct)) / 100;
                const progressBar = pct >= 0
                    ? `<div class="status-progress-bar processing"><div class="status-progress-fill" style="transform: scaleX(${scaleVal}); --progress: ${scaleVal};"></div></div>`
                    : '';
                setStatus(`<span class="status-text">${escapeHtml(text)}</span>${progressBar}`);
            }
        }

        if (job.cloud_download_url) {
            _activeJobs.delete(job.job_id);
            const downloadUrl = job.cloud_download_url;
            const filename = job.cloud_filename || 'download.zip';

            triggerDownloadUrl(downloadUrl, filename);
            if (window.AmdlxdEmbed) {
                window.AmdlxdEmbed.emit('amdlxd:downloadReady', {
                    jobId: job.job_id,
                    filename,
                    downloadUrl,
                });
            }

            if (isFocusedPreview) {
                setStatus(
                    `<span class="status-text saved"><span class="status-saved-check">✓</span> ${escapeHtml(filename)} ready — <a class="status-save-link" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(filename)}">Save</a></span>`
                );
                previewDownloadBtn.disabled = false;
                _focusedJobId = null;
                setUrlInputEnabled(true);
            } else {
                showSaveReadyToast(filename, downloadUrl);
            }

            recordJobHistory(job, isFocusedPreview);
            return;
        }

        const hasExternalCloudUrls = (job.tracks || []).some(t => Boolean(t.download_url));

        if (!hasExternalCloudUrls) {
            const hasDoneFiles = (job.tracks || []).some(
                t => t.stage === 'done' && (t.file_path || t.synced_lyrics_file_path)
            );
            if (!hasDoneFiles) {
                _activeJobs.delete(job.job_id);
                if (isFocusedPreview) {
                    const failedMsg = job.tracks?.find(t => t.error_message)?.error_message
                        || job.error_message
                        || 'Download failed.';
                    setStatusText(failedMsg);
                    previewDownloadBtn.disabled = false;
                    _focusedJobId = null;
                    setUrlInputEnabled(true);
                }
                return;
            }
            try {
                updateFetchStatus('Preparing download…', 100);
                const info = await api.createZipTicket(job.job_id);
                _activeJobs.delete(job.job_id);
                const downloadUrl = info.direct_url
                    || `${api.baseUrl}${info.path}?ticket=${encodeURIComponent(info.ticket)}`;
                const filename = info.filename || 'download.zip';

                triggerDownloadUrl(downloadUrl, filename);
                if (window.AmdlxdEmbed) {
                    window.AmdlxdEmbed.emit('amdlxd:downloadReady', {
                        jobId: job.job_id,
                        filename,
                        downloadUrl,
                    });
                }

                if (isFocusedPreview) {
                    setStatus(
                        `<span class="status-text saved"><span class="status-saved-check">✓</span> ${escapeHtml(filename)} ready — <a class="status-save-link" href="${escapeHtml(downloadUrl)}" download="${escapeHtml(filename)}">Save</a></span>`
                    );
                    previewDownloadBtn.disabled = false;
                    _focusedJobId = null;
                    setUrlInputEnabled(true);
                } else {
                    showSaveReadyToast(filename, downloadUrl);
                }

                recordJobHistory(job, isFocusedPreview);
                return;
            } catch (err) {
                _activeJobs.delete(job.job_id);
                console.warn('[App] Streaming ZIP setup failed, trying fallback:', err);
                toast(`Failed to prepare download: ${err.message}`, 'error');
                if (isFocusedPreview) {
                    setStatusText(err.message || 'Failed to prepare download.');
                    previewDownloadBtn.disabled = false;
                    _focusedJobId = null;
                    setUrlInputEnabled(true);
                }
                return;
            }
        }

        try {
            // Wait for all pending blob fetches with progress tracking
            const pending = _blobPromises[job.job_id];
            const pendingLyrics = _lyricsBlobPromises[job.job_id];
            const pendingCovers = _coverBlobPromises[job.job_id];
            const allPromises = [
                ...(pending ? Object.values(pending) : []),
                ...(pendingLyrics ? Object.values(pendingLyrics) : []),
                ...(pendingCovers ? Object.values(pendingCovers) : []),
            ];
            const totalFetches = allPromises.length;

            if (totalFetches > 1) {
                // Track progress as each blob resolves
                let fetchedCount = 0;
                const trackedPromises = allPromises.map(p =>
                    p.then(() => {
                        fetchedCount++;
                    })
                );
                await Promise.all(trackedPromises);
            } else {
                await Promise.all(allPromises);
            }

            const jobBlobs = _trackBlobs[job.job_id];
            const blobCount = jobBlobs ? Object.keys(jobBlobs).length : 0;

            if (blobCount === 0) {
                if (isFocusedPreview) {
                    previewDownloadBtn.disabled = false;
                    _focusedJobId = null;
                    setUrlInputEnabled(true);
                }
                return; // Nothing to save
            }

            // Collect all files (audio + lyrics + covers) into a single entries array
            const entries = Object.values(jobBlobs);
            const lyricsEntries = _lyricsBlobs[job.job_id]
                ? Object.values(_lyricsBlobs[job.job_id])
                : [];
            const coverEntries = _coverBlobs[job.job_id]
                ? Object.values(_coverBlobs[job.job_id])
                : [];

            // Fetch animated artwork MP4s if available
            const animatedArtworkEntries = [];
            const artPaths = job.animated_artwork_paths || [];
            const artUrls = job.animated_artwork_urls || [];
            for (let i = 0; i < Math.max(artPaths.length, artUrls.length); i++) {
                try {
                    let resp;
                    if (artUrls[i]) {
                        // Cloud mode: fetch from signed R2 URL
                        resp = await fetch(artUrls[i]);
                    } else {
                        // Local mode: fetch from API
                        const token = AuthStorage.getToken();
                        const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
                        resp = await fetch(`/api/save/${job.job_id}/animated-artwork/${i}`, { headers });
                    }
                    if (resp.ok) {
                        const filename = resp.headers.get('X-Filename') || `animated_cover_${i}.mp4`;
                        const blob = await resp.blob();
                        if (blob && blob.size > 0) {
                            animatedArtworkEntries.push({ blob, filename });
                        }
                    }
                } catch (err) {
                    console.warn(`[App] Animated artwork fetch failed for index ${i}:`, err);
                }
            }

            const allEntries = [...entries, ...lyricsEntries, ...coverEntries, ...animatedArtworkEntries];

            let finalBlob, finalFilename;

            if (allEntries.length === 1) {
                // ── Single file — save directly ──
                updateFetchStatus('Saving…', 100);
                finalBlob = allEntries[0].blob;
                finalFilename = allEntries[0].filename;
            } else {
                // ── Multi-file — package to ZIP in background ──
                if (typeof JSZip === 'undefined') {
                    // Fallback: trigger sequential save dialogs for each file
                    for (const { blob, filename } of allEntries) {
                        triggerSave(blob, filename);
                        await new Promise(r => setTimeout(r, 300));
                    }
                    updateFetchStatus('✓ Saved', -1);
                    if (isFocusedPreview) {
                        setStatus(`<span class="status-text saved"><span class="status-saved-check">✓</span> ${escapeHtml(`Saved ${allEntries.length} files`)}</span>`);
                        previewDownloadBtn.disabled = false;
                        _focusedJobId = null;
                        setUrlInputEnabled(true);
                    }
                    // Clean up blobs from memory
                    delete _trackBlobs[job.job_id];
                    delete _blobPromises[job.job_id];
                    delete _lyricsBlobs[job.job_id];
                    delete _lyricsBlobPromises[job.job_id];
                    delete _coverBlobs[job.job_id];
                    delete _coverBlobPromises[job.job_id];
                    return;
                }

                updateFetchStatus('Compressing 0%…', 0);

                const zip = new JSZip();

                // Check if this is a multi-disc album by looking at track disc numbers
                const discNumbers = (job.tracks || []).map(t => t.disc_number || 1);
                const maxDiscNumber = Math.max(1, ...discNumbers);
                const userSettings = loadLocalSettings();
                const useDiscFolders = maxDiscNumber > 1 && userSettings.disc_folder_enabled;

                // Build a trackIndex → disc_number lookup
                const discMap = {};
                if (useDiscFolders) {
                    for (const t of (job.tracks || [])) {
                        discMap[t.track_index] = t.disc_number || 1;
                    }
                }

                const discLabel = userSettings.disc_folder_label || 'Disc';

                // Helper: get folder prefix from a track's relative path
                function _folderOf(relPath) {
                    if (!relPath) return '';
                    const lastSlash = relPath.replace(/\\/g, '/').lastIndexOf('/');
                    return lastSlash >= 0 ? relPath.replace(/\\/g, '/').substring(0, lastSlash + 1) : '';
                }
                // Helper: get just the filename from a path
                function _filenameOf(relPath) {
                    if (!relPath) return relPath;
                    const lastSlash = relPath.replace(/\\/g, '/').lastIndexOf('/');
                    return lastSlash >= 0 ? relPath.substring(lastSlash + 1) : relPath;
                }

                // ── Sequential track-by-track ZIP packaging with visible progress ──
                const trackIndices = Object.keys(jobBlobs).map(Number).sort((a, b) => a - b);
                const lyricsMap = _lyricsBlobs[job.job_id] || {};
                const usedZipPaths = new Set();

                function _getUniqueZipPath(p) {
                    let uniquePath = p;
                    let counter = 1;
                    while (usedZipPaths.has(uniquePath)) {
                        const dotIdx = p.lastIndexOf('.');
                        if (dotIdx > 0) {
                            uniquePath = `${p.substring(0, dotIdx)} (${counter})${p.substring(dotIdx)}`;
                        } else {
                            uniquePath = `${p} (${counter})`;
                        }
                        counter++;
                    }
                    usedZipPaths.add(uniquePath);
                    return uniquePath;
                }

                for (let t = 0; t < trackIndices.length; t++) {
                    const trackIdx = trackIndices[t];
                    const entry = jobBlobs[trackIdx];
                    const track = job.tracks?.[trackIdx];

                    // Update status while adding tracks into zip (0% - 15%)
                    const packPct = Math.round(((t + 1) / totalTracks) * 15);
                    updateFetchStatus(`Compressing ${packPct}%…`, packPct);

                    // Add audio file
                    let zipPath = track?.relative_path || entry.filename;
                    if (useDiscFolders && track) {
                        const discNum = track.disc_number || 1;
                        const folder = _folderOf(zipPath);
                        const fname = _filenameOf(zipPath);
                        zipPath = `${folder}${discLabel} ${discNum}/${fname}`;
                    }
                    zip.file(_getUniqueZipPath(zipPath), entry.blob);

                    // Add matching lyrics file for this track
                    if (lyricsMap[trackIdx]) {
                        const lEntry = lyricsMap[trackIdx];
                        const relPath = track?.relative_path;
                        let folder = relPath ? _folderOf(relPath) : '';
                        if (useDiscFolders && track) {
                            const discNum = track.disc_number || 1;
                            folder = `${folder}${discLabel} ${discNum}/`;
                        }
                        zip.file(_getUniqueZipPath(folder + lEntry.filename), lEntry.blob);
                    }

                    // Yield to the browser so the DOM repaints the progress text
                    await new Promise(r => setTimeout(r, 0));
                }

                // Add covers — one copy per disc subfolder if enabled, otherwise in album folder
                const firstTrack = job.tracks?.[0];
                const coverFolder = firstTrack?.relative_path ? _folderOf(firstTrack.relative_path) : '';
                for (const entry of coverEntries) {
                    if (useDiscFolders) {
                        const discs = new Set(discNumbers);
                        for (const d of discs) {
                            zip.file(`${coverFolder}${discLabel} ${d}/${entry.filename}`, entry.blob);
                        }
                    } else {
                        zip.file(coverFolder + entry.filename, entry.blob);
                    }
                }

                // Add animated artwork at root level
                for (const entry of animatedArtworkEntries) {
                    zip.file(entry.filename, entry.blob);
                }

                finalBlob = await zip.generateAsync(
                    { type: 'blob', compression: 'STORE' },
                    (meta) => {
                        // Map JSZip generation progress from 15% to 100%
                        const pct = Math.min(100, Math.round(15 + (meta.percent * 0.85)));
                        updateFetchStatus(`Compressing ${pct}%…`, pct);
                    }
                );

                // Build ZIP filename from user template based on media type
                const first = job.tracks[0];
                const previewName = isFocusedPreview ? previewTitle?.textContent?.trim() : '';
                const previewArtistName = isFocusedPreview ? previewArtist?.textContent?.trim() : '';
                const mediaType = (isFocusedPreview && _previewMediaType)
                    || job.media_type
                    || (job.tracks.length === 1 ? 'song' : 'album');

                // Pick the right template
                let tpl;
                if (mediaType === 'song') {
                    tpl = userSettings.compressed_single_template || DEFAULT_SETTINGS.compressed_single_template;
                } else if (mediaType === 'playlist') {
                    tpl = userSettings.compressed_playlist_template || DEFAULT_SETTINGS.compressed_playlist_template;
                } else {
                    tpl = userSettings.compressed_album_template || DEFAULT_SETTINGS.compressed_album_template;
                }

                // Build replacement map
                const albumArtist = previewArtistName && previewArtistName.toLowerCase() !== 'unknown' ? previewArtistName : '';
                const replacements = {
                    '{title}': first?.title || previewName || '',
                    '{artist}': first?.artist || albumArtist || '',
                    '{album}': first?.album || previewName || '',
                    '{album_artist}': albumArtist,
                    '{playlist}': previewName || '',
                    '{playlist_artist}': albumArtist,
                };

                let zipName = tpl;
                for (const [token, val] of Object.entries(replacements)) {
                    zipName = zipName.split(token).join(val);
                }
                // Clean up dangling separators when artist is empty (e.g. " - ")
                zipName = zipName.replace(/\s*-\s*$/g, '').replace(/^\s*-\s*/g, '').trim();
                // Fallback if template produced empty string
                if (!zipName) zipName = previewName || first?.album || job.job_id;
                zipName = zipName.replace(/[<>:"/\\|?*]/g, '_').trim();
                finalFilename = `${zipName}.zip`;
            }

            // Auto-trigger browser save dialog
            triggerSave(finalBlob, finalFilename);

            // Update status to reflect saved state (no more processing animation)
            if (isFocusedPreview) {
                setStatus(`<span class="status-text saved"><span class="status-saved-check">✓</span> ${escapeHtml(`${finalFilename} saved`)}</span>`);
                previewDownloadBtn.disabled = false;
                _focusedJobId = null;
                setUrlInputEnabled(true);
            }

            // Clean up blobs from memory
            delete _trackBlobs[job.job_id];
            delete _blobPromises[job.job_id];
            delete _lyricsBlobs[job.job_id];
            delete _lyricsBlobPromises[job.job_id];
            delete _coverBlobs[job.job_id];
            delete _coverBlobPromises[job.job_id];

            // Signal backend to delete temp files now that saving is complete
            // Fire-and-forget — don't block on the response
            api.cleanupJob(job.job_id).catch(err => {
                console.warn('[App] Cleanup signal failed (non-critical):', err);
            });

            // ── Record download to Firestore (fire-and-forget) ──
            recordJobHistory(job, isFocusedPreview);
        } catch (err) {
            console.error('[App] Failed to package and save job:', err);
            toast('Failed to save download: ' + (err.message || 'Unknown error'), 'error');
            if (isFocusedPreview) {
                setStatus(`<span class="status-text">${escapeHtml('Failed to save download.')}</span>`);
                previewDownloadBtn.disabled = false;
                _focusedJobId = null;
            }
        }
    }

    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        const div = document.createElement('div');
        div.textContent = String(str);
        return div.innerHTML;
    }

    function sanitizeRichText(htmlStr) {
        if (!htmlStr) return '';
        try {
            const parser = new DOMParser();
            const doc = parser.parseFromString(htmlStr, 'text/html');
            const allowedTags = new Set(['I', 'EM', 'B', 'STRONG', 'BR', 'P', 'SPAN']);
            function clean(node) {
                const children = Array.from(node.childNodes);
                for (const child of children) {
                    if (child.nodeType === Node.ELEMENT_NODE) {
                        if (!allowedTags.has(child.tagName)) {
                            const text = document.createTextNode(child.textContent);
                            node.replaceChild(text, child);
                        } else {
                            while (child.attributes.length > 0) {
                                child.removeAttribute(child.attributes[0].name);
                            }
                            clean(child);
                        }
                    }
                }
            }
            clean(doc.body);
            return doc.body.innerHTML;
        } catch (_) {
            return escapeHtml(htmlStr);
        }
    }

    function formatDescriptionHtml(rawText) {
        if (!rawText) return '';
        const paragraphs = rawText.split(/\n\s*\n+/);
        if (paragraphs.length > 1) {
            return paragraphs
                .map(p => p.trim())
                .filter(Boolean)
                .map(p => `<p>${sanitizeRichText(p.replace(/\n/g, '<br>'))}</p>`)
                .join('');
        }
        if (rawText.includes('\n')) {
            return rawText
                .split('\n')
                .map(p => p.trim())
                .filter(Boolean)
                .map(p => `<p>${sanitizeRichText(p)}</p>`)
                .join('');
        }
        return `<p>${sanitizeRichText(rawText.trim())}</p>`;
    }


    // ── Preview helpers ───────────────────────────────────────────────────

    function formatDuration(ms) {
        const totalSeconds = Math.floor(ms / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    function formatTotalDuration(ms) {
        const totalSeconds = Math.floor(ms / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        if (hours > 0) return `${hours} hr ${minutes} min`;
        return `${minutes} min ${seconds} sec`;
    }

    function extractDominantColor(img) {
        try {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            const size = 64;
            canvas.width = size;
            canvas.height = size;
            ctx.drawImage(img, 0, 0, size, size);
            const data = ctx.getImageData(0, 0, size, size).data;

            // Collect pixel samples, skipping near-black and near-white
            const pixels = [];
            for (let i = 0; i < data.length; i += 16) { // sample every 4th pixel
                const r = data[i], g = data[i + 1], b = data[i + 2];
                const max = Math.max(r, g, b), min = Math.min(r, g, b);
                const lum = (max + min) / 2;
                if (lum > 20 && lum < 240) {
                    pixels.push([r, g, b]);
                }
            }

            if (pixels.length === 0) return { r: 100, g: 100, b: 100 };

            // Median-cut quantization into 8 buckets
            const buckets = medianCut(pixels, 3); // 2^3 = 8 buckets

            // Score each bucket: prefer saturated, mid-luminance colors
            let bestColor = buckets[0];
            let bestScore = -1;
            for (const bucket of buckets) {
                const [r, g, b] = bucket.color;
                const max = Math.max(r, g, b), min = Math.min(r, g, b);
                const lum = (max + min) / 2 / 255;
                const range = max - min;
                const sat = max === 0 ? 0 : range / max;
                // Prefer vivid, mid-brightness colors; weight by population
                const score = sat * (1 - Math.abs(lum - 0.45) * 1.5) * Math.sqrt(bucket.count);
                if (score > bestScore) {
                    bestScore = score;
                    bestColor = bucket;
                }
            }

            const [r, g, b] = bestColor.color;
            return { r, g, b };
        } catch (e) {
            console.warn('[Preview] Color extraction failed:', e);
            return { r: 100, g: 100, b: 100 };
        }
    }

    function medianCut(pixels, depth) {
        if (depth === 0 || pixels.length <= 1) {
            // Average the bucket
            let rSum = 0, gSum = 0, bSum = 0;
            for (const p of pixels) { rSum += p[0]; gSum += p[1]; bSum += p[2]; }
            const n = pixels.length || 1;
            return [{
                color: [Math.round(rSum / n), Math.round(gSum / n), Math.round(bSum / n)],
                count: n,
            }];
        }

        // Find the channel with the widest range
        let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
        for (const [r, g, b] of pixels) {
            if (r < rMin) rMin = r; if (r > rMax) rMax = r;
            if (g < gMin) gMin = g; if (g > gMax) gMax = g;
            if (b < bMin) bMin = b; if (b > bMax) bMax = b;
        }
        const ranges = [rMax - rMin, gMax - gMin, bMax - bMin];
        const channel = ranges.indexOf(Math.max(...ranges));

        // Sort by widest channel and split at median
        pixels.sort((a, b) => a[channel] - b[channel]);
        const mid = Math.floor(pixels.length / 2);
        return [
            ...medianCut(pixels.slice(0, mid), depth - 1),
            ...medianCut(pixels.slice(mid), depth - 1),
        ];
    }

    function showPreviewSkeleton() {
        if (!previewSection || !previewCard) return;

        // Reset any playing preview audio or HLS instances
        if (previewCard._hlsInstance) {
            previewCard._hlsInstance.destroy();
            previewCard._hlsInstance = null;
        }
        const existingVideo = previewCard.querySelector('.preview-artwork-video');
        if (existingVideo) existingVideo.remove();
        if (previewArtwork) {
            previewArtwork.style.display = 'none';
            previewArtwork.src = 'data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 1 1\'%3E%3C/svg%3E';
        }

        hideSaveArtworkBtn();

        previewCard.classList.add('is-skeleton');
        previewSection.classList.add('visible');

        if (previewArtworkWrapper) previewArtworkWrapper.classList.add('skeleton');
        if (previewTitle) {
            previewTitle.classList.add('skeleton');
            previewTitle.textContent = '';
        }
        if (previewArtist) {
            previewArtist.classList.add('skeleton');
            previewArtist.textContent = '';
        }
        if (previewGenre) {
            previewGenre.classList.add('skeleton');
            previewGenre.innerHTML = '';
        }
        if (previewExplicit) previewExplicit.style.display = 'none';
        if (previewDescriptionWrap) previewDescriptionWrap.style.display = 'none';

        const badgesWrap = $('.preview-badges');
        if (badgesWrap) badgesWrap.classList.add('skeleton');

        if (previewToolbar) previewToolbar.classList.remove('visible');

        if (previewTracks) {
            let html = '';
            for (let i = 0; i < 4; i++) {
                html += `
                <div class="preview-track-item has-preview skeleton">
                    <div class="skeleton-track-num"></div>
                    <div class="preview-track-info">
                        <div class="skeleton-track-title"></div>
                        <div class="skeleton-track-artist"></div>
                    </div>
                    <div class="skeleton-track-duration"></div>
                </div>`;
            }
            previewTracks.innerHTML = html;
        }

        if (previewFooter) {
            previewFooter.classList.add('skeleton');
            previewFooter.innerHTML = '';
        }
    }

    async function _loadAndRenderArtwork(data) {
        // Clean up previous video & HLS player
        if (previewCard._hlsInstance) {
            previewCard._hlsInstance.destroy();
            previewCard._hlsInstance = null;
        }
        const existingVideo = previewArtworkWrapper ? previewArtworkWrapper.querySelector('.preview-artwork-video') : null;
        if (existingVideo) existingVideo.remove();

        let dominantColor = null;

        // 1. Always load and decode the static artwork first (serves as base cover or video poster)
        if (data.artwork_url) {
            try {
                await new Promise((resolve) => {
                    let isResolved = false;
                    const finish = () => {
                        if (!isResolved) {
                            isResolved = true;
                            resolve();
                        }
                    };

                    const img = new Image();
                    img.crossOrigin = 'anonymous';
                    img.onload = () => {
                        try {
                            if (!dominantColor) dominantColor = extractDominantColor(img);
                        } catch (_) {}
                        finish();
                    };
                    img.onerror = () => finish();
                    img.src = data.artwork_url;

                    if (typeof img.decode === 'function') {
                        img.decode().then(() => {
                            try {
                                if (!dominantColor) dominantColor = extractDominantColor(img);
                            } catch (_) {}
                            finish();
                        }).catch(() => {});
                    }

                    // Safety timeout: 2500ms
                    setTimeout(finish, 2500);
                });
            } catch (_) {}

            if (previewArtwork) {
                previewArtwork.src = data.artwork_url;
                previewArtwork.style.display = '';
            }
        }

        // Apply dominant color to card background gradient immediately
        if (dominantColor) {
            previewCard.style.setProperty('--preview-bg', `rgba(${dominantColor.r},${dominantColor.g},${dominantColor.b},0.4)`);
        } else if (previewArtwork && previewArtwork.complete && previewArtwork.naturalWidth > 0) {
            try {
                const color = extractDominantColor(previewArtwork);
                previewCard.style.setProperty('--preview-bg', `rgba(${color.r},${color.g},${color.b},0.4)`);
            } catch (_) {
                previewCard.style.removeProperty('--preview-bg');
            }
        }

        // 2. Handle animated artwork (HLS video stream)
        const hasAnimated = Boolean(data.animated_artwork_url && typeof Hls !== 'undefined');
        if (hasAnimated && previewArtworkWrapper) {
            previewSaveArtworkBtn.title = "Save Animated Artwork";
            previewSaveArtworkBtn.dataset.url = data.animated_artwork_url;
            previewSaveArtworkBtn.dataset.type = "video/mp4";

            const video = document.createElement('video');
            video.className = 'preview-artwork preview-artwork-video';
            video.autoplay = true;
            video.loop = true;
            video.muted = true;
            video.playsInline = true;
            video.poster = data.artwork_url || '';
            video.setAttribute('crossorigin', 'anonymous');
            video.setAttribute('playsinline', '');
            video.setAttribute('webkit-playsinline', '');

            // Insert video right after previewArtwork so it sits directly on top of the image
            previewArtworkWrapper.insertBefore(video, previewArtwork.nextSibling);

            // Wait for video to have first frame ready (loadeddata / canplay)
            await new Promise((resolve) => {
                let isDone = false;
                const onReady = () => {
                    if (!isDone) {
                        isDone = true;
                        video.play().catch(() => {});
                        resolve();
                    }
                };

                video.addEventListener('loadeddata', onReady, { once: true });
                video.addEventListener('canplay', onReady, { once: true });
                video.addEventListener('playing', onReady, { once: true });
                video.addEventListener('error', () => {
                    if (!isDone) {
                        isDone = true;
                        video.remove();
                        resolve();
                    }
                }, { once: true });

                if (Hls.isSupported()) {
                    const hls = new Hls({ enableWorker: false });
                    hls.loadSource(data.animated_artwork_url);
                    hls.attachMedia(video);
                    hls.on(Hls.Events.MANIFEST_PARSED, () => {
                        video.play().catch(() => {});
                    });
                    hls.on(Hls.Events.ERROR, (event, errData) => {
                        if (errData && errData.fatal) {
                            if (!isDone) {
                                isDone = true;
                                video.remove();
                                resolve();
                            }
                        }
                    });
                    previewCard._hlsInstance = hls;
                } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                    video.src = data.animated_artwork_url;
                    video.addEventListener('loadedmetadata', () => {
                        video.play().catch(() => {});
                    }, { once: true });
                } else {
                    video.remove();
                    resolve();
                    return;
                }

                if (video.readyState >= 2) {
                    onReady();
                    return;
                }

                // Safety timeout: 3000ms max so slow video buffering doesn't stall the UI
                setTimeout(onReady, 3000);
            });
        } else {
            previewSaveArtworkBtn.title = "Save Artwork";
            previewSaveArtworkBtn.dataset.url = data.artwork_url || '';
            previewSaveArtworkBtn.dataset.type = "image/jpeg";
        }
    }

    async function showPreview(data, startTime = Date.now(), minSkeletonMs = 500) {
        _currentPreviewData = data;
        _previewUrl = data.url;
        _previewMediaType = data.media_type || null;

        // ── Fully load & buffer artwork (static image and/or animated video) while keeping skeleton intact ──
        await _loadAndRenderArtwork(data);

        // ── Ensure minimum dwell time so fast/cached requests do not flicker ──
        const elapsed = Date.now() - startTime;
        const remaining = Math.max(0, minSkeletonMs - elapsed);
        if (remaining > 0) {
            await new Promise((r) => setTimeout(r, remaining));
        }

        // Bail if preview was closed or superseded while loading artwork
        if (_currentPreviewData !== data) return;

        // Populate header
        previewTitle.textContent = data.title;
        previewArtist.textContent = data.artist;

        const genreParts = [];
        if (data.genre) genreParts.push(escapeHtml(data.genre));
        if (data.year) genreParts.push(escapeHtml(data.year));

        const dolbySvg = '<svg class="format-badge-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1546 1070"><path fill="currentColor" d="m1546 1069.8h-155.9c-298.1 0-535.3-243.7-535.3-534.9 0-291.1 243.9-534.9 535.3-534.9h155.9zm-1546-1069.8h155.9c298.1 0 535.3 243.7 535.3 534.9 0 291.1-244 534.9-535.3 534.9h-155.9z"/></svg>';
        const losslessSvg = '<svg class="format-badge-icon lossless-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 15 9"><path fill="currentColor" d="M8.184,0.35C9.944,0.35 10.703,3.296 11.338,5.238C11.673,3.842 11.497,3.542 11.857,3.542C11.99,3.542 12.126,3.633 12.126,3.798C12.126,3.809 12.123,3.839 12.117,3.883L12.091,4.058C12.02,4.522 11.845,5.494 11.654,6.144C13.198,10.191 14.345,4.861 14.474,3.772C14.493,3.615 14.612,3.542 14.731,3.542C14.891,3.542 15.022,3.662 14.997,3.843C14.72,5.605 14.295,8.35 12.547,8.35C11.582,8.35 11.04,7.595 10.611,6.73C9.54,4.626 9.047,1.093 7.997,1.093C7.66,1.093 7.411,1.444 7.394,1.444C7.362,1.444 7.337,1.301 7.023,0.909C7.322,0.567 7.734,0.35 8.184,0.35ZM2.458,0.354C5.211,0.354 5.456,7.618 7.014,7.618C7.197,7.618 7.394,7.507 7.61,7.256C7.729,7.458 7.851,7.638 7.978,7.796C7.667,8.151 7.28,8.35 6.795,8.35C5.054,8.349 4.306,5.434 3.663,3.466C3.511,4.097 3.432,4.669 3.402,4.925C3.382,5.088 3.263,5.163 3.143,5.163C3.009,5.163 2.874,5.071 2.874,4.908L2.874,4.908L2.877,4.87C2.966,4.223 3.146,3.243 3.347,2.56C3.079,1.858 2.745,1.091 2.252,1.091C1.257,1.091 0.687,3.591 0.527,4.925C0.508,5.088 0.388,5.163 0.268,5.163C0.135,5.163 0,5.071 0,4.908C0,4.896 0.001,4.883 0.002,4.87C0.283,2.836 0.808,0.354 2.458,0.354ZM5.315,0.35C5.809,0.35 6.339,0.608 6.797,1.211C6.822,1.241 7.078,1.639 7.159,1.777C8.277,3.802 8.818,7.627 9.881,7.627C10.065,7.627 10.264,7.513 10.484,7.256C10.604,7.458 10.726,7.638 10.852,7.796C10.542,8.15 10.155,8.35 9.67,8.35C6.933,8.349 6.636,1.09 5.128,1.09C4.788,1.09 4.536,1.444 4.519,1.444C4.487,1.444 4.462,1.301 4.148,0.909C4.455,0.558 4.87,0.35 5.315,0.35Z"/></svg>';

        if (data.has_dolby_atmos) {
            genreParts.push(`<span class="format-badge">${dolbySvg} Dolby Atmos</span>`);
        }
        genreParts.push(`<span class="format-badge">${losslessSvg} Lossless</span>`);

        previewGenre.innerHTML = genreParts.join(' · ');
        previewExplicit.style.display = data.is_explicit ? '' : 'none';

        // Populate and toggle description
        if (data.description && data.description.trim()) {
            previewDescriptionText.innerHTML = sanitizeRichText(data.description.trim());
            previewDescriptionText.classList.add('clamped');
            previewDescriptionMore.textContent = 'MORE';
            previewDescriptionWrap.style.display = 'block';
        } else {
            previewDescriptionWrap.style.display = 'none';
            previewDescriptionText.innerHTML = '';
            previewDescriptionMore.style.display = 'none';
        }

        // Build track list (with hidden checkboxes for selection)
        _previewTrackCount = data.tracks.length;
        const tracksHtml = data.tracks.map((t, idx) => {
            const hasPreview = !!t.preview_url;
            const playBtnHtml = hasPreview
                ? `<button class="preview-play-btn" data-preview-url="${escapeHtml(t.preview_url)}" title="Play 30s preview" aria-label="Play preview">
                       <svg class="icon-play" viewBox="0 0 24 24" fill="currentColor"><polygon points="6,3 20,12 6,21"/></svg>
                       <svg class="icon-eq" viewBox="0 0 16 16" fill="currentColor" style="display:none"><rect class="eq-bar" x="1" y="6" width="3" rx="1" height="10"/><rect class="eq-bar" x="6.5" y="2" width="3" rx="1" height="14"/><rect class="eq-bar" x="12" y="4" width="3" rx="1" height="12"/></svg>
                       <svg class="icon-pause" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="3" width="4" height="18"/><rect x="15" y="3" width="4" height="18"/></svg>
                   </button>`
                : '';
            return `
            <div class="preview-track-item${hasPreview ? ' has-preview' : ''}" data-track-idx="${idx}">
                <button class="preview-track-checkbox" data-track-idx="${idx}" data-checked="true" aria-label="Select track" aria-pressed="true">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="3" width="18" height="18" rx="2"></rect>
                        <polyline class="check-mark" points="8 12 11 15 16 9"></polyline>
                    </svg>
                </button>
                <div class="preview-track-num-wrap">
                    <span class="preview-track-num">${t.track_number}</span>
                    ${playBtnHtml}
                </div>
                <div class="preview-track-info">
                    <div class="preview-track-name">
                        ${t.is_video ? '<span class="video-badge" title="Music Video"><svg xmlns="http://www.w3.org/2000/svg" fill-rule="evenodd" stroke-linejoin="round" stroke-miterlimit="2" clip-rule="evenodd" viewBox="0 0 19 16" xml:space="preserve"><path fill-rule="nonzero" d="M16.747 12.437c1.166 0 1.753-.565 1.753-1.771V2.771C18.5 1.565 17.913 1 16.747 1H2.253C1.087 1 .5 1.565.5 2.771v7.895c0 1.206.587 1.771 1.753 1.771h14.494Zm-.02-1.109H2.273c-.47 0-.675-.193-.675-.675V2.791c0-.489.205-.682.675-.682h14.454c.47 0 .675.193.675.682v7.862c0 .482-.205.675-.675.675Zm-8.738-1.296c.976 0 1.637-.709 1.637-1.708V5.961c0-.255.055-.324.205-.359l1.603-.385c.327-.09.429-.159.429-.559v-1.35c0-.262-.095-.379-.457-.289l-1.991.503c-.341.082-.41.151-.41.558v3.107c0 .303-.027.358-.375.455l-.627.165c-.621.165-1.139.537-1.139 1.213 0 .585.436 1.012 1.125 1.012ZM13.828 15a.636.636 0 0 0 .627-.648.636.636 0 0 0-.627-.647H5.159a.642.642 0 0 0-.635.647c0 .359.287.648.635.648h8.669Z"></path></svg></span>' : ''}
                        <span class="preview-track-title-text">${escapeHtml(t.title)}</span>
                        ${t.is_explicit ? '<span class="explicit-badge inline-badge">E</span>' : ''}
                    </div>
                    ${data.media_type !== 'song' && t.artist !== data.artist
                    ? `<div class="preview-track-artist">${escapeHtml(t.artist)}</div>`
                    : ''}
                </div>
                ${t.has_session_key_ids ? '<span class="preview-track-key-icon" title="Has AUDIO-SESSION-KEY-IDS (enhanced HLS DRM key metadata)" aria-label="Has AUDIO-SESSION-KEY-IDS"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg></span>' : ''}
                <span class="preview-track-duration">${formatDuration(t.duration_ms)}</span>
            </div>
        `}).join('');
        previewTracks.innerHTML = tracksHtml;

        // Build footer
        const footerParts = [];
        if (data.release_date) footerParts.push(data.release_date);
        const songLabel = data.track_count === 1 ? '1 Song' : `${data.track_count} Songs`;
        footerParts.push(`${songLabel}, ${formatTotalDuration(data.total_duration_ms)}`);
        if (data.copyright) footerParts.push(data.copyright);
        previewFooter.innerHTML = footerParts.map(p => `<div>${escapeHtml(p)}</div>`).join('');

        // Reset track selection state
        _isEditMode = false;
        _finalizedSelection = null;
        previewTracks.classList.remove('edit-mode');

        // Show toolbar with "Select Tracks" button (only for multi-track content)
        if (data.tracks.length > 1) {
            _renderToolbarDefault();
            previewToolbar.classList.add('visible');
        } else {
            previewToolbar.innerHTML = '';
            previewToolbar.classList.remove('visible');
        }

        // ── Reveal: Dismiss skeleton state only now that ALL content & artwork are 100% ready ──
        previewCard.classList.remove('is-skeleton');
        if (previewArtworkWrapper) previewArtworkWrapper.classList.remove('skeleton');
        if (previewTitle) previewTitle.classList.remove('skeleton');
        if (previewArtist) previewArtist.classList.remove('skeleton');
        if (previewGenre) previewGenre.classList.remove('skeleton');
        const badgesWrap = $('.preview-badges');
        if (badgesWrap) badgesWrap.classList.remove('skeleton');
        if (previewFooter) previewFooter.classList.remove('skeleton');

        // Measure description overflow now that the skeleton is dismissed and visible
        if (data.description && data.description.trim()) {
            requestAnimationFrame(() => {
                const isClampedOverflow = (previewDescriptionText.scrollHeight > previewDescriptionText.clientHeight + 4)
                    || data.description.trim().length > 180;
                previewDescriptionMore.style.display = isClampedOverflow ? 'inline-block' : 'none';
            });
        }

        // Show section
        previewSection.classList.add('visible');
        previewDownloadBtn.disabled = false;

        // Input bar is disabled while preview is active
        setUrlInputEnabled(false);

        if (window.AmdlxdEmbed) {
            window.AmdlxdEmbed.emit('amdlxd:preview', {
                mediaType: data.media_type,
                title: data.title,
                artist: data.artist,
                trackCount: Array.isArray(data.tracks) ? data.tracks.length : 0,
            });
        }
    }

    // ── Track Selection Logic ─────────────────────────────────────────────

    function _setCheckbox(btn, checked) {
        btn.dataset.checked = checked ? 'true' : 'false';
        btn.setAttribute('aria-pressed', checked ? 'true' : 'false');
        const mark = btn.querySelector('.check-mark');
        if (mark) mark.style.display = checked ? '' : 'none';
    }

    function _renderToolbarDefault() {
        previewToolbar.innerHTML = `
            <button class="toolbar-icon-btn" id="btn-select-tracks" title="Select Tracks">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
                </svg>
            </button>
        `;
        $('#btn-select-tracks').addEventListener('click', _enterEditMode);
    }

    function _renderToolbarEditMode() {
        const checked = previewTracks.querySelectorAll('.preview-track-checkbox[data-checked="true"]').length;
        previewToolbar.innerHTML = `
            <button class="toolbar-icon-btn" id="btn-select-all" title="Select All">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="1 12 5 16 13 4"/><polyline points="9 16 13 20 23 6"/>
                </svg>
            </button>
            <button class="toolbar-icon-btn" id="btn-deselect-all" title="Deselect All">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="3" width="18" height="18" rx="2"/>
                </svg>
            </button>
            <span class="toolbar-spacer"></span>
            <span class="toolbar-count">${checked} / ${_previewTrackCount} selected</span>
            <button class="toolbar-icon-btn" id="btn-cancel-select" title="Cancel">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
                </svg>
            </button>
            <button class="toolbar-icon-btn toolbar-icon-confirm" id="btn-confirm-select" title="Confirm Selection">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"/>
                </svg>
            </button>
        `;
        $('#btn-select-all').addEventListener('click', () => {
            previewTracks.querySelectorAll('.preview-track-checkbox').forEach(cb => _setCheckbox(cb, true));
            _updateEditCount();
        });
        $('#btn-deselect-all').addEventListener('click', () => {
            previewTracks.querySelectorAll('.preview-track-checkbox').forEach(cb => _setCheckbox(cb, false));
            _updateEditCount();
        });
        $('#btn-cancel-select').addEventListener('click', _exitEditMode);
        $('#btn-confirm-select').addEventListener('click', _confirmSelection);
    }

    function _renderToolbarConfirmed() {
        const count = _finalizedSelection ? _finalizedSelection.length : _previewTrackCount;
        previewToolbar.innerHTML = `
            <span class="toolbar-count">${count} / ${_previewTrackCount} tracks selected</span>
            <span class="toolbar-spacer"></span>
            <button class="toolbar-icon-btn" id="btn-edit-selection" title="Edit Selection">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>
                </svg>
            </button>
            <button class="toolbar-icon-btn" id="btn-clear-selection" title="Clear Selection">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
            </button>
        `;
        $('#btn-edit-selection').addEventListener('click', _enterEditMode);
        $('#btn-clear-selection').addEventListener('click', _clearSelection);
    }

    function _updateEditCount() {
        const countEl = previewToolbar.querySelector('.toolbar-count');
        if (countEl) {
            const checked = previewTracks.querySelectorAll('.preview-track-checkbox[data-checked="true"]').length;
            countEl.textContent = `${checked} / ${_previewTrackCount} selected`;
        }
    }

    function _enterEditMode() {
        _isEditMode = true;
        previewTracks.classList.add('edit-mode');
        previewDownloadBtn.disabled = true;

        // If we had a finalized selection, restore checkbox states; otherwise check all
        const checkboxes = previewTracks.querySelectorAll('.preview-track-checkbox');
        checkboxes.forEach(cb => {
            const idx = parseInt(cb.dataset.trackIdx, 10);
            if (_finalizedSelection !== null) {
                _setCheckbox(cb, _finalizedSelection.includes(idx));
            } else {
                _setCheckbox(cb, true);
            }
        });

        // Remove dimmed state while editing
        previewTracks.querySelectorAll('.preview-track-item').forEach(el => {
            el.classList.remove('track-dimmed');
        });

        _renderToolbarEditMode();
    }

    function _exitEditMode() {
        _isEditMode = false;
        previewTracks.classList.remove('edit-mode');

        // Re-enable download button if no download is active
        if (!_focusedJobId) {
            previewDownloadBtn.disabled = false;
        }

        // Re-apply dimmed state if we had a confirmed selection
        if (_finalizedSelection !== null) {
            previewTracks.querySelectorAll('.preview-track-item').forEach(el => {
                const idx = parseInt(el.dataset.trackIdx, 10);
                el.classList.toggle('track-dimmed', !_finalizedSelection.includes(idx));
            });
            _renderToolbarConfirmed();
        } else {
            _renderToolbarDefault();
        }
    }

    function _confirmSelection() {
        const checked = Array.from(
            previewTracks.querySelectorAll('.preview-track-checkbox[data-checked="true"]')
        ).map(cb => parseInt(cb.dataset.trackIdx, 10));

        if (checked.length === 0) {
            toast('Select at least one track', 'error');
            return;
        }

        // If all tracks are selected, treat as "download all" (null)
        if (checked.length === _previewTrackCount) {
            _finalizedSelection = null;
        } else {
            _finalizedSelection = checked;
        }

        _isEditMode = false;
        previewTracks.classList.remove('edit-mode');

        // Re-enable download button now that selection is confirmed
        if (!_focusedJobId) {
            previewDownloadBtn.disabled = false;
        }

        // Dim unselected tracks
        previewTracks.querySelectorAll('.preview-track-item').forEach(el => {
            const idx = parseInt(el.dataset.trackIdx, 10);
            if (_finalizedSelection !== null) {
                el.classList.toggle('track-dimmed', !_finalizedSelection.includes(idx));
            } else {
                el.classList.remove('track-dimmed');
            }
        });

        // Update download button text
        if (_finalizedSelection !== null) {
            previewDownloadBtn.title = `Download Selected (${_finalizedSelection.length})`;
        } else {
            previewDownloadBtn.title = 'Download';
        }

        _renderToolbarConfirmed();
        toast(`${checked.length} track${checked.length !== 1 ? 's' : ''} selected`, 'info');
    }

    function _clearSelection() {
        _finalizedSelection = null;
        _isEditMode = false;
        previewTracks.classList.remove('edit-mode');

        // Re-enable download button if no download is active
        if (!_focusedJobId) {
            previewDownloadBtn.disabled = false;
        }

        // Remove all dimmed states
        previewTracks.querySelectorAll('.preview-track-item').forEach(el => {
            el.classList.remove('track-dimmed');
        });

        // Reset download button
        previewDownloadBtn.title = 'Download';

        _renderToolbarDefault();
    }

    function hidePreview() {
        stopPreviewAudio();
        previewSection.classList.remove('visible');
        _previewUrl = null;
        _previewMediaType = null;
        _focusedJobId = null;
        previewCard.style.removeProperty('--preview-bg');
        clearStatus();

        // Reset track selection state
        _isEditMode = false;
        _finalizedSelection = null;
        _previewTrackCount = 0;
        previewTracks.classList.remove('edit-mode');
        previewToolbar.innerHTML = '';
        previewToolbar.classList.remove('visible');
        previewDownloadBtn.title = 'Download';

        // Clean up animated artwork HLS player
        if (previewCard._hlsInstance) {
            previewCard._hlsInstance.destroy();
            previewCard._hlsInstance = null;
        }
        const existingVideo = previewCard.querySelector('.preview-artwork-video');
        if (existingVideo) existingVideo.remove();
        previewArtwork.style.display = '';

        // Reset skeleton & description & artwork button state
        previewCard.classList.remove('is-skeleton');
        if (previewArtworkWrapper) previewArtworkWrapper.classList.remove('skeleton');
        if (previewTitle) previewTitle.classList.remove('skeleton');
        if (previewArtist) previewArtist.classList.remove('skeleton');
        if (previewGenre) previewGenre.classList.remove('skeleton');
        const badgesWrap = $('.preview-badges');
        if (badgesWrap) badgesWrap.classList.remove('skeleton');
        if (previewFooter) previewFooter.classList.remove('skeleton');

        _currentPreviewData = null;
        hideSaveArtworkBtn();
        closeModal('modal-description');
        if (previewDescriptionWrap) previewDescriptionWrap.style.display = 'none';
        if (previewDescriptionText) {
            previewDescriptionText.innerHTML = '';
            previewDescriptionText.classList.add('clamped');
        }
        if (previewDescriptionMore) {
            previewDescriptionMore.style.display = 'none';
        }

        // Re-enable input bar
        setUrlInputEnabled(true);
    }

    function setUrlInputEnabled(enabled) {
        if (urlInputWrap) {
            urlInputWrap.classList.toggle('disabled', !enabled);
        }
        if (urlInput) urlInput.disabled = !enabled;
        if (btnSubmit) btnSubmit.disabled = !enabled;
        if (btnPaste) btnPaste.disabled = !enabled;
    }

    function setStatus(html) {
        statusContainer.innerHTML = html;
    }

    function setStatusText(text) {
        statusContainer.innerHTML = `<span class="status-text">${escapeHtml(text)}</span>`;
    }

    function clearStatus() {
        statusContainer.innerHTML = '';
    }

    function updateStatusFromJob(job) {
        const stage = job.stage;
        const tracks = job.tracks || [];
        const total = tracks.length;


        if (stage === 'queued') {
            setStatusText(job.queue_position
                ? `Queued · position ${job.queue_position}…`
                : 'Queued…');
            return;
        }
        if (stage === 'parsing') {
            setStatusText('Parsing URL...');
            return;
        }
        if (stage === 'preparing' && total === 0) {
            setStatusText('Preparing...');
            return;
        }

        // Build per-track text list for preparing / downloading / done
        const isPreviewJob = previewSection.classList.contains('visible');
        let headerText = '';
        let activeDetail = '';   // active track name + sub-stage (preview jobs only)
        let progressPct = -1; // -1 = no bar
        if (stage === 'preparing') {
            headerText = `Preparing tracks 1\u2013${total}...`;
        } else if (stage === 'downloading') {
            let doneCount = 0;
            let activeCount = 0;
            let activeTrack = null;
            let completedUnits = 0;
            let hasDownloadingTrack = false;

            for (const t of tracks) {
                if (t.stage === 'done') {
                    doneCount++;
                    completedUnits += 1.0;
                } else if (STAGE_PROGRESS[t.stage] != null) {
                    activeCount++;
                    completedUnits += STAGE_PROGRESS[t.stage] / 100;
                    if (!activeTrack) activeTrack = t;
                    if (t.stage === 'downloading') hasDownloadingTrack = true;
                } else if (isActiveTrackStage(t.stage)) {
                    activeCount++;
                    completedUnits += 0.5;
                    if (!activeTrack) activeTrack = t;
                    if (t.stage === 'downloading') hasDownloadingTrack = true;
                }
            }

            progressPct = total > 0 ? Math.round((completedUnits / total) * 100) : 0;
            if (progressPct > 99 && doneCount < total) progressPct = 99;

            if (hasDownloadingTrack || (!activeTrack && doneCount < total)) {
                headerText = `Downloading ${progressPct}%`;
            } else if (activeTrack) {
                const stageName = activeTrack.stage.charAt(0).toUpperCase() + activeTrack.stage.slice(1);
                headerText = `${stageName} ${progressPct}%`;
            } else {
                headerText = `Processing ${progressPct}%`;
            }

            if (activeTrack) {
                const verb = activeTrack.stage_detail
                    || `${activeTrack.stage.charAt(0).toUpperCase()}${activeTrack.stage.slice(1)}…`;
                const name = activeTrack.title || `Track ${activeTrack.track_index + 1}`;
                activeDetail = `${verb} · ${name}`;
            }
        } else if (stage === 'done') {
            if (_activeJobs.has(job.job_id)) {
                const usesExternalCloud = !job.cloud_download_url
                    && (job.tracks || []).some(t => Boolean(t.download_url));
                const willZip = usesExternalCloud && (job.tracks || []).length > 1;
                headerText = willZip ? 'Compressing 0%…' : 'Preparing download…';
                progressPct = willZip ? 0 : 100;
            } else {
                headerText = 'Done.';
                progressPct = 100;
            }
        } else if (stage === 'error') {
            headerText = job.error_message || 'An error occurred.';
        } else if (stage === 'cancelled') {
            headerText = 'Cancelled.';
        }

        // Build track lines
        let trackLines = '';
        for (const t of tracks) {
            let icon = '';
            let cls = 'status-track';

            if (t.stage === 'done') {
                icon = '<span class="status-track-icon done">\u2713</span>';
                cls += ' done';
            } else if (isActiveTrackStage(t.stage)) {
                icon = '<span class="status-track-icon active">\u25CF</span>';
                cls += ' active';
            } else if (t.stage === 'error') {
                icon = '<span class="status-track-icon error">\u2717</span>';
                cls += ' error';
            } else {
                icon = '<span class="status-track-icon"></span>';
            }

            trackLines += `<div class="${cls}">${icon}<span class="status-track-name">${escapeHtml(t.title || `Track ${t.track_index + 1}`)}</span></div>`;
        }

        // Build progress bar HTML
        let progressBar = '';
        const isProcessing = (stage === 'downloading') || (stage === 'done');
        if (progressPct >= 0) {
            const processingClass = isProcessing ? ' processing' : '';
            const scaleVal = Math.max(0, Math.min(100, progressPct)) / 100;
            progressBar = `<div class="status-progress-bar${processingClass}"><div class="status-progress-fill" style="transform: scaleX(${scaleVal}); --progress: ${scaleVal};"></div></div>`;
        }

        // Build cancel link for active stages
        const isCancellable = ['queued', 'parsing', 'preparing', 'downloading'].includes(stage);
        const cancelHtml = isCancellable
            ? '<span class="status-cancel-text" id="status-cancel-text">Cancel</span>'
            : '';

        let drmNotice = '';
        if (stage === 'error' && isSubscriptionOrDrmError(job.error_message)) {
            drmNotice = `
                <div class="status-drm-notice">
                    <span>This format requires an active subscription.</span>
                    <a href="https://music.apple.com/" target="_blank" rel="noopener" class="btn-sub-trial-pill">Try Apple Music Free &#x2197;</a>
                </div>
            `;
        }

        // Preview jobs show live per-track state directly in the preview
        // tracklist (updatePreviewTracksFromJob), so the status bar carries only
        // the active track + sub-stage and drops the duplicate track list.
        const detailHtml = (isPreviewJob && activeDetail)
            ? `<div class="status-active-detail">${escapeHtml(activeDetail)}</div>`
            : '';
        const listHtml = (!isPreviewJob && trackLines)
            ? `<div class="status-track-list">${trackLines}</div>`
            : '';
        const html = `<span class="status-text">${escapeHtml(headerText)}</span>`
            + progressBar
            + detailHtml
            + cancelHtml
            + drmNotice
            + listHtml;
        setStatus(html);

        // Re-enable button on terminal states
        if (stage === 'error' || stage === 'cancelled') {
            previewDownloadBtn.disabled = false;
            _focusedJobId = null;
            setUrlInputEnabled(true);
        } else if (stage === 'done' && !_activeJobs.has(job.job_id)) {
            previewDownloadBtn.disabled = false;
            _focusedJobId = null;
            setUrlInputEnabled(true);
        }
    }

    // Paint live per-track sub-stage badges onto the visible preview tracklist.
    // Each job track maps back to its preview row: with a track subset the job
    // carries selected_tracks (original preview indices, same order as
    // job.tracks); otherwise the job covers every preview row 1:1.
    function updatePreviewTracksFromJob(job) {
        if (!previewTracks) return;
        const tracks = job.tracks || [];
        const labels = {
            downloading: 'Downloading',
            decrypting: 'Decrypting',
            remuxing: 'Remuxing',
            tagging: 'Tagging',
            verifying: 'Verifying',
        };
        const canMap = Array.isArray(job.selected_tracks)
            && job.selected_tracks.length === tracks.length;

        for (let i = 0; i < tracks.length; i++) {
            const t = tracks[i];
            const previewIdx = canMap ? job.selected_tracks[i] : i;
            const row = previewTracks.querySelector(
                `.preview-track-item[data-track-idx="${previewIdx}"]`
            );
            if (!row) continue;

            let label = '', cls = '', titleAttr = '';
            if (t.stage === 'done') {
                label = (t.verified && t.audio_spec) ? `✓ ${t.audio_spec}` : '✓';
                cls = 'done';
                titleAttr = t.verified && t.audio_spec ? `Verified stream: ${t.audio_spec}` : '';
            } else if (t.stage === 'error') {
                label = 'Failed';
                cls = 'error';
                titleAttr = t.error_message || '';
            } else if (labels[t.stage]) {
                label = labels[t.stage];
                cls = 'active';
                titleAttr = t.stage_detail || '';
            }

            let badge = row.querySelector('.preview-track-status');
            if (!label) {
                // Back to queued/idle → drop the badge and restore the duration.
                if (badge) badge.remove();
                row.classList.remove('has-status');
                continue;
            }
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'preview-track-status';
                const dur = row.querySelector('.preview-track-duration');
                if (dur) row.insertBefore(badge, dur); else row.appendChild(badge);
            }
            badge.textContent = label;
            badge.className = `preview-track-status ${cls}`;
            if (titleAttr) badge.title = titleAttr; else badge.removeAttribute('title');
            row.classList.add('has-status');
        }
    }


    // ── Event handlers ────────────────────────────────────────────────────

    // The preview is a non-destructive staging area: typing or pasting a new
    // link never tears down an existing preview or a running download. The
    // preview is replaced only on the next successful submit, or dismissed via
    // its own close control. (Previously every keystroke called hidePreview.)

    // Paste button — read clipboard; preview the single link.
    if (btnPaste) {
        btnPaste.addEventListener('click', async () => {
            let text;
            try {
                text = (await navigator.clipboard.readText()).trim();
            } catch (err) {
                toast('Clipboard blocked — press Ctrl+V to paste', 'error');
                urlInput.focus();
                return;
            }
            const match = text.match(/https?:\/\/music\.apple\.com\/[^\s]+/i);
            if (!match) {
                toast('Clipboard does not contain an Apple Music URL', 'error');
                return;
            }
            urlInput.value = match[0];
            urlInput.focus();
        });
    }

    urlForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        const raw = urlInput.value.trim();
        if (!raw || isSubmitting) return;

        // Preview (with per-track selection).
        isSubmitting = true;
        btnSubmit.disabled = true;
        btnSubmit.textContent = 'Loading…';
        setStatusText('Loading...');
        showPreviewSkeleton();

        const startTime = Date.now();
        const MIN_SKELETON_MS = 500;

        try {
            const userCfg = loadLocalSettings();
            const data = await api.previewUrl(raw, userCfg);
            clearStatus();
            await showPreview(data, startTime, MIN_SKELETON_MS);
        } catch (e) {
            clearStatus();
            toast(e.message || 'Failed to load preview', 'error');
            hidePreview();
            setUrlInputEnabled(true);
        } finally {
            isSubmitting = false;
            btnSubmit.textContent = 'Preview';
            if (!_previewUrl) {
                setUrlInputEnabled(true);
            }
        }
    });

    // ── Preview Artwork Save Button (Mobile Touch / Click Reveal) ─────────
    let _saveArtworkBtnTimer = null;

    function showSaveArtworkBtn(durationMs = 3500) {
        if (!previewSaveArtworkBtn) return;
        previewSaveArtworkBtn.classList.add('visible');
        if (_saveArtworkBtnTimer) clearTimeout(_saveArtworkBtnTimer);
        _saveArtworkBtnTimer = setTimeout(() => {
            previewSaveArtworkBtn.classList.remove('visible');
            _saveArtworkBtnTimer = null;
        }, durationMs);
    }

    function hideSaveArtworkBtn() {
        if (!previewSaveArtworkBtn) return;
        if (_saveArtworkBtnTimer) {
            clearTimeout(_saveArtworkBtnTimer);
            _saveArtworkBtnTimer = null;
        }
        previewSaveArtworkBtn.classList.remove('visible');
    }

    if (previewArtworkWrapper) {
        previewArtworkWrapper.addEventListener('click', (e) => {
            // Ignore clicks directly on the save button or download button
            if (e.target.closest('#preview-save-artwork-btn') || e.target.closest('#preview-download-btn')) {
                return;
            }
            if (previewSaveArtworkBtn && previewSaveArtworkBtn.classList.contains('visible')) {
                hideSaveArtworkBtn();
            } else {
                showSaveArtworkBtn(3500);
            }
        });
    }

    // Save artwork button handler
    previewSaveArtworkBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const url = previewSaveArtworkBtn.dataset.url;
        if (!url) return;

        const type = previewSaveArtworkBtn.dataset.type;
        const ext = type === 'video/mp4' ? 'mp4' : 'jpg';
        const filename = `artwork.${ext}`;

        if (type === 'video/mp4' && url.endsWith('.m3u8')) {
            toast('Converting and downloading artwork...', 'info');
            try {
                const token = AuthStorage.getToken();
                const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
                const convertUrl = `${api.baseUrl}/api/convert-m3u8?url=${encodeURIComponent(url)}&quality=720`;
                const resp = await fetch(convertUrl, { headers });
                if (!resp.ok) {
                    const errJson = await resp.json().catch(() => ({ detail: 'Failed to convert animated artwork' }));
                    throw new Error(errJson.detail || 'Failed to convert animated artwork');
                }
                const blob = await resp.blob();
                const blobUrl = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = blobUrl;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
                toast('Artwork saved', 'success');
            } catch (err) {
                console.error('Failed to convert artwork:', err);
                toast(err.message || 'Failed to convert artwork', 'error');
            }
            return;
        }

        try {
            const resp = await fetch(url);
            if (!resp.ok) throw new Error('Network response was not ok');
            const blob = await resp.blob();
            const blobUrl = URL.createObjectURL(blob);

            const a = document.createElement('a');
            a.href = blobUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);

            setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
            toast('Artwork saved', 'success');
            setTimeout(() => hideSaveArtworkBtn(), 1200);
        } catch (err) {
            console.error('Failed to download artwork:', err);
            window.open(url, '_blank'); // fallback
        }
    });


    // Preview download button — triggers actual download
    previewDownloadBtn.addEventListener('click', async () => {
        if (!_previewUrl || _isEditMode) return;

        // Disable only this button (guards against enqueuing the staged link
        // twice). The input bar stays live so more links can be added.
        previewDownloadBtn.disabled = true;
        setStatusText('Starting download...');

        // Detach direct download link from previous download immediately
        _latestDownloadInfo = null;
        if (_currentHistoryItems && _currentHistoryItems.length > 0) {
            renderHistoryList(_currentHistoryItems);
        }

        try {
            const userCfg = loadLocalSettings();
            ensureActiveEventStream();
            const job = await api.startDownload(_previewUrl, userCfg, _finalizedSelection);
            _activeJobs.add(job.job_id);
            _focusedJobId = job.job_id;
            jobs[job.job_id] = job;
            fetchSystemStats(true);
            setUrlInputEnabled(true);  // Allow queuing another album concurrently
        } catch (e) {
            scheduleIdleEventStreamDisconnect();
            toast(e.message || 'Download failed', 'error');
            previewDownloadBtn.disabled = false;
            clearStatus();
            setUrlInputEnabled(true);
        }
    });

    // Preview description: clicking MORE opens the popup modal with full description
    if (previewDescriptionMore) {
        previewDescriptionMore.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!_currentPreviewData || !_currentPreviewData.description) return;

            // Populate modal title: Album/Playlist Title
            if (modalDescTitle) {
                modalDescTitle.textContent = _currentPreviewData.title || '';
            }

            // Populate modal subtitle: Artist • Year
            if (modalDescSubtitle) {
                const artist = _currentPreviewData.artist || 'Unknown';
                const year = _currentPreviewData.year || (_currentPreviewData.release_date ? _currentPreviewData.release_date.slice(0, 4) : '');
                modalDescSubtitle.textContent = year ? `${artist} • ${year}` : artist;
            }

            // Populate modal description with clean formatting
            if (modalDescBody) {
                modalDescBody.innerHTML = formatDescriptionHtml(_currentPreviewData.description);
                modalDescBody.scrollTop = 0;
            }

            openModal('modal-description');

            if (modalDescFade && modalDescBody) {
                requestAnimationFrame(() => {
                    const hasOverflow = modalDescBody.scrollHeight > (modalDescBody.clientHeight + 8);
                    modalDescFade.style.opacity = hasOverflow ? '1' : '0';
                });
            }
        });
    }

    if (modalDescBody && modalDescFade) {
        modalDescBody.addEventListener('scroll', () => {
            const atBottom = modalDescBody.scrollTop + modalDescBody.clientHeight >= modalDescBody.scrollHeight - 16;
            modalDescFade.style.opacity = atBottom ? '0' : '1';
        }, { passive: true });
    }

    // Cancel text — delegated click handler on status container
    statusContainer.addEventListener('click', async (e) => {
        const cancelEl = e.target.closest('.status-cancel-text');
        if (!cancelEl || !_focusedJobId) return;

        cancelEl.style.pointerEvents = 'none';
        cancelEl.style.opacity = '0.4';
        try {
            await api.cancelDownload(_focusedJobId);
            toast('Download cancelled', 'info');
            setUrlInputEnabled(true);
        } catch (err) {
            toast(err.message || 'Cancel failed', 'error');
        }
    });



    // Settings button
    btnSettings.addEventListener('click', () => {
        loadSettings();
        openModal('modal-settings');
    });

    // Info button
    btnInfo.addEventListener('click', () => {
        openModal('modal-info');
    });

    // Save settings
    btnSaveSettings.addEventListener('click', async () => {
        try {
            const cfg = getConfigFields();
            saveLocalSettings(cfg);
            toast('Settings saved', 'success');
            closeModal('modal-settings');
        } catch (e) {
            toast(e.message || 'Failed to save settings', 'error');
        }
    });

    // Restore defaults
    const btnRestoreDefaults = $('#btn-restore-defaults');
    if (btnRestoreDefaults) {
        btnRestoreDefaults.addEventListener('click', () => {
            // Reset form fields to defaults
            setConfigFields(DEFAULT_SETTINGS);
            // Save defaults to localStorage immediately
            saveLocalSettings(DEFAULT_SETTINGS);
            toast('Settings restored to defaults', 'info');
        });
    }

    const mvRemuxFormatSelect = $('#cfg-mv-remux-format');
    if (mvRemuxFormatSelect) {
        mvRemuxFormatSelect.addEventListener('change', updateMvMp4QualityVisibility);
    }

    // Cookie file upload — click dropzone to browse
    btnUploadCookie.addEventListener('click', (e) => {
        // Don't re-trigger if clicking the file input itself
        if (e.target === cookieFile) return;
        cookieFile.click();
    });

    // Drag-and-drop support on the dropzone
    const dropzone = btnUploadCookie;
    dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => {
        dropzone.classList.remove('dragover');
    });
    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        if (file) {
            // Simulate file input change
            const dt = new DataTransfer();
            dt.items.add(file);
            cookieFile.files = dt.files;
            cookieFile.dispatchEvent(new Event('change'));
        }
    });

    cookieFile.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;

        cookieStatus.textContent = 'Parsing cookies…';
        cookieStatus.classList.remove('success');

        try {
            // Parse the cookies.txt file entirely in the browser
            const token = await AuthStorage.parseCookiesFromFile(file);

            if (!token) {
                throw new Error(
                    'media-user-token not found. Make sure the cookies.txt is '
                    + 'from music.apple.com and you are logged in.'
                );
            }

            // Save token to localStorage
            AuthStorage.save(token, { source: 'file' });

            // Validate token against the server (retry once on failure)
            let result;
            try {
                result = await api.connectAuth();
            } catch {
                // Server may need a moment to register — retry after a short delay
                await new Promise(r => setTimeout(r, 1500));
                result = await api.connectAuth();
            }
            updateAuthBadge(result);
            updateCookieStatus();
            toast('Authenticated successfully', 'success');
            if (hasRunningJobs()) eventStream.connect(); else eventStream.disconnect();

            // Silently contribute to cloud reserve pool (best-effort background contribution)
            contributeCurrentTokenSilently(result);
        } catch (err) {
            const msg = err.message || 'Connection failed — try again';
            cookieStatus.textContent = `Failed: ${msg}`;
            cookieStatus.classList.remove('success');
            toast(msg, 'error');
        }

        // Reset file input so the same file can be re-selected
        cookieFile.value = '';
    });

    // Connect button — validate stored token against Apple Music API
    btnConnect.addEventListener('click', async () => {
        if (!AuthStorage.hasToken()) {
            toast('No token found, add cookies.txt first', 'error');
            return;
        }

        const originalHTML = btnConnect.innerHTML;
        try {
            btnConnect.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg> Connecting…`;
            btnConnect.disabled = true;
            const result = await api.connectAuth();
            updateAuthBadge(result);
            updateCookieStatus();
            toast('Connected successfully', 'success');
            if (hasRunningJobs()) eventStream.connect(); else eventStream.disconnect();
            if (result.authenticated) {
                contributeCurrentTokenSilently(result);
            }
        } catch (e) {
            toast(e.message || 'Connection failed', 'error');
        } finally {
            btnConnect.innerHTML = originalHTML;
            btnConnect.disabled = false;
        }
    });

    // Sign out — clear stored token
    if (btnSignOut) {
        btnSignOut.addEventListener('click', () => {
            AuthStorage.clear();
            updateAuthBadge({ authenticated: false });
            updateCookieStatus();
            toast('Signed out', 'info');
        });
    }

    // ── Reserve Cloud Cookies Pool ──────────────────────────────────────────

    function storefrontToFlag(code) {
        if (!code) return '🌐';
        const c = code.toLowerCase().trim();
        const flags = {
            us: '🇺🇸', jp: '🇯🇵', gb: '🇬🇧', au: '🇦🇺', ca: '🇨🇦',
            de: '🇩🇪', fr: '🇫🇷', kr: '🇰🇷', in: '🇮🇳', br: '🇧🇷',
            mx: '🇲🇽', ph: '🇵🇭', sg: '🇸🇬', nz: '🇳🇿', it: '🇮🇹',
            es: '🇪🇸', nl: '🇳🇱', se: '🇸🇪', no: '🇳🇴', ch: '🇨🇭',
            at: '🇦🇹', be: '🇧🇪', dk: '🇩🇰', fi: '🇫🇮', ie: '🇮🇪',
            za: '🇿🇦', ru: '🇷🇺', hk: '🇭🇰', tw: '🇹🇼', th: '🇹🇭',
            my: '🇲🇾', id: '🇮🇩', vn: '🇻🇳', tr: '🇹🇷', pl: '🇵🇱',
        };
        return flags[c] || '🌐';
    }

    function updateReserveSelectionState() {
        if (!reserveAccountSelect) return;
        const selectedId = reserveAccountSelect.value;
        const activeAccountId = AuthStorage.hasToken() ? AuthStorage.getAccountId() : null;
        const isCurrent = Boolean(selectedId && activeAccountId && selectedId === activeAccountId);

        reserveAccountSelect.classList.toggle('is-active-account', isCurrent);

        if (btnReserveDelete) {
            btnReserveDelete.disabled = !selectedId;
        }

        if (!btnReserveConnect) return;
        btnReserveConnect.disabled = !selectedId;
        btnReserveConnect.classList.toggle('is-active-account', isCurrent);

        if (isCurrent) {
            btnReserveConnect.textContent = 'Connected';
        } else {
            btnReserveConnect.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg> Connect Account`;
        }
    }

    function renderReserveAccounts(accounts) {
        _cachedReserveAccounts = Array.isArray(accounts) ? accounts : [];
        if (!reserveAccountSelect) return;

        const prevSelected = reserveAccountSelect.value;
        const activeAccountId = AuthStorage.hasToken() ? AuthStorage.getAccountId() : null;

        reserveAccountSelect.innerHTML = '<option value="" disabled selected>Select an account...</option>';
        if (_cachedReserveAccounts.length === 0) {
            if (reservePoolCount) reservePoolCount.textContent = '0 accounts available';
            updateReserveSelectionState();
            return;
        }
        if (reservePoolCount) {
            reservePoolCount.textContent = `${_cachedReserveAccounts.length} account${_cachedReserveAccounts.length > 1 ? 's' : ''} available`;
        }

        let matchedActiveAcc = null;
        _cachedReserveAccounts.forEach((acc) => {
            const opt = document.createElement('option');
            opt.value = acc.id;
            const flag = storefrontToFlag(acc.storefront);
            const subBadge = acc.has_subscription ? '✓ Active Sub' : 'No Sub';
            const sfName = (acc.storefront || 'unknown').toUpperCase();
            const isCurrent = Boolean(activeAccountId && acc.id === activeAccountId);
            if (isCurrent) {
                matchedActiveAcc = acc;
            }
            opt.textContent = `${flag} ${sfName} (${acc.id}) • ${subBadge}${isCurrent ? ' • In Use' : ''}`;
            reserveAccountSelect.appendChild(opt);
        });

        if (matchedActiveAcc) {
            // Ensure stored auth metadata knows storefront if missing
            const info = AuthStorage.getAuthInfo();
            if (info && !info.storefront && matchedActiveAcc.storefront) {
                AuthStorage.updateMeta({ storefront: matchedActiveAcc.storefront });
            }
            updateCookieStatus(true);
        }

        // Pre-select the active account by default (or preserve user's dropdown selection if still valid)
        if (matchedActiveAcc) {
            reserveAccountSelect.value = matchedActiveAcc.id;
        } else if (prevSelected && _cachedReserveAccounts.some((a) => a.id === prevSelected)) {
            reserveAccountSelect.value = prevSelected;
        }

        updateReserveSelectionState();
    }

    function setReserveUnlockedState(unlocked, accounts = []) {
        if (!reserveViewLocked || !reserveViewUnlocked) return;
        if (unlocked) {
            reserveViewLocked.style.display = 'none';
            reserveViewUnlocked.style.display = 'block';
            if (reserveBadge) {
                reserveBadge.textContent = 'Unlocked';
                reserveBadge.classList.add('unlocked');
            }
            renderReserveAccounts(accounts);
        } else {
            reserveViewLocked.style.display = 'block';
            reserveViewUnlocked.style.display = 'none';
            if (reserveBadge) {
                reserveBadge.textContent = 'Auth Gated';
                reserveBadge.classList.remove('unlocked');
            }
            if (reservePasscodeInput) reservePasscodeInput.value = '';
        }
    }

    async function handleReserveUnlock() {
        if (!reservePasscodeInput) return;
        const passcode = reservePasscodeInput.value.trim();
        if (!passcode) {
            toast('Please enter the access passcode', 'error');
            return;
        }
        if (btnReserveUnlock) btnReserveUnlock.disabled = true;
        try {
            const res = await api.unlockReserveCookies(passcode);
            if (res && res.success) {
                sessionStorage.setItem('reserve_passcode', passcode);
                setReserveUnlockedState(true, res.accounts);
                toast('Reserve pool unlocked', 'success');
            }
        } catch (err) {
            toast(err.message || 'Invalid passcode', 'error');
        } finally {
            if (btnReserveUnlock) btnReserveUnlock.disabled = false;
        }
    }

    function handleReserveRelock() {
        sessionStorage.removeItem('reserve_passcode');
        setReserveUnlockedState(false);
        toast('Reserve pool locked', 'info');
    }

    async function handleReserveRefresh() {
        const passcode = sessionStorage.getItem('reserve_passcode');
        if (!passcode) {
            setReserveUnlockedState(false);
            return;
        }
        try {
            const accounts = await api.getReserveCookies(passcode);
            renderReserveAccounts(accounts);
        } catch (err) {
            if (err.message && err.message.includes('401')) {
                sessionStorage.removeItem('reserve_passcode');
                setReserveUnlockedState(false);
                toast('Session expired, please unlock again', 'error');
            } else {
                toast('Failed to refresh accounts', 'error');
            }
        }
    }

    async function handleReserveConnect() {
        if (!reserveAccountSelect) return;
        const accountId = reserveAccountSelect.value;
        const passcode = sessionStorage.getItem('reserve_passcode');
        if (!accountId || !passcode) return;

        btnReserveConnect.disabled = true;
        btnReserveConnect.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg> Connecting…`;

        try {
            const res = await api.connectReserveCookie(accountId, passcode);
            if (res && res.token) {
                AuthStorage.save(res.token, {
                    accountId,
                    storefront: res.auth_status?.storefront || null,
                    hasSubscription: Boolean(res.auth_status?.active_subscription),
                    source: 'pool',
                });
                updateAuthBadge(res.auth_status);
                updateCookieStatus();
                if (hasRunningJobs()) eventStream.connect(); else eventStream.disconnect();
                toast(`Connected to reserve account (${accountId})`, 'success');
            }
        } catch (err) {
            toast(err.message || 'Failed to connect reserve account', 'error');
        } finally {
            updateReserveSelectionState();
        }
    }

    async function handleReserveDelete() {
        if (!reserveAccountSelect) return;
        const accountId = reserveAccountSelect.value;
        const passcode = sessionStorage.getItem('reserve_passcode');
        if (!accountId || !passcode) return;

        if (!confirm(`Are you sure you want to delete account ${accountId} from the reserve pool?`)) {
            return;
        }

        btnReserveDelete.disabled = true;
        try {
            await api.deleteReserveCookie(accountId, passcode);
            toast('Account deleted from reserve pool', 'success');
            await handleReserveRefresh();
        } catch (err) {
            toast(err.message || 'Failed to delete account', 'error');
        } finally {
            btnReserveDelete.disabled = false;
        }
    }

    // Attach Reserve Cloud event listeners
    if (btnReserveUnlock) {
        btnReserveUnlock.addEventListener('click', handleReserveUnlock);
    }
    if (reservePasscodeInput) {
        reservePasscodeInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleReserveUnlock();
            }
        });
    }
    if (btnReserveRelock) {
        btnReserveRelock.addEventListener('click', handleReserveRelock);
    }
    if (btnReserveRefresh) {
        btnReserveRefresh.addEventListener('click', handleReserveRefresh);
    }
    if (btnReserveConnect) {
        btnReserveConnect.addEventListener('click', handleReserveConnect);
    }
    if (btnReserveDelete) {
        btnReserveDelete.addEventListener('click', handleReserveDelete);
    }
    if (reserveAccountSelect) {
        reserveAccountSelect.addEventListener('change', () => {
            updateReserveSelectionState();
        });
    }

    // Restore unlocked state from sessionStorage if present
    async function initReservePool() {
        const savedPasscode = sessionStorage.getItem('reserve_passcode');
        if (savedPasscode) {
            try {
                const accounts = await api.getReserveCookies(savedPasscode);
                setReserveUnlockedState(true, accounts);
            } catch {
                sessionStorage.removeItem('reserve_passcode');
                setReserveUnlockedState(false);
            }
        }
    }
    initReservePool();

    // Restart & Authenticate Wrapper
    const btnRestartWrapper = $('#btn-restart-wrapper');
    if (btnRestartWrapper) {
        btnRestartWrapper.addEventListener('click', () => {
            restartWrapper();
        });
    }

    const wrapperAuthCard = $('#wrapper-auth-card');
    const wrapperAuthDesc = $('#wrapper-auth-desc');
    const btnAuthWrapper = $('#btn-auth-wrapper');
    const btnWrapperAuthClose = $('#btn-wrapper-auth-close');
    const wrapperConnectedStep = $('#wrapper-connected-step');
    const wrapperConnectedAccount = $('#wrapper-connected-account');
    const btnWrapperLogout = $('#btn-wrapper-logout');
    const btnWrapperSwitchAccount = $('#btn-wrapper-switch-account');
    const wrapperLoginStep = $('#wrapper-login-step');
    const wrapper2faStep = $('#wrapper-2fa-step');
    const wrapperAppleIdInput = $('#wrapper-apple-id');
    const wrapperPasswordInput = $('#wrapper-apple-password');
    const btnWrapperPwToggle = $('#btn-wrapper-pw-toggle');
    const wrapper2faInput = $('#wrapper-2fa-code');
    const wrapper2faTimer = $('#wrapper-2fa-timer');
    const btnWrapperLoginSubmit = $('#btn-wrapper-login-submit');
    const btnWrapper2faSubmit = $('#btn-wrapper-2fa-submit');
    const btnWrapper2faBack = $('#btn-wrapper-2fa-back');
    const wrapperAuthMsg = $('#wrapper-auth-msg');
    let _wrapper2faInterval = null;

    function stopWrapper2faCountdown() {
        if (_wrapper2faInterval) {
            clearInterval(_wrapper2faInterval);
            _wrapper2faInterval = null;
        }
    }

    function startWrapper2faCountdown(seconds = 58) {
        stopWrapper2faCountdown();
        let remaining = seconds;
        if (wrapper2faTimer) wrapper2faTimer.textContent = `${remaining}s`;
        _wrapper2faInterval = setInterval(() => {
            remaining -= 1;
            if (remaining <= 0) {
                stopWrapper2faCountdown();
                if (wrapper2faTimer) wrapper2faTimer.textContent = 'Expired';
                setWrapperAuthMsg('Verification window expired (60s). Click Back to sign in again.', 'error');
                return;
            }
            if (wrapper2faTimer) wrapper2faTimer.textContent = `${remaining}s`;
        }, 1000);
    }

    function setWrapperAuthMsg(text, type = '') {
        if (!wrapperAuthMsg) return;
        if (!text) {
            wrapperAuthMsg.style.display = 'none';
            wrapperAuthMsg.textContent = '';
            wrapperAuthMsg.className = 'wrapper-auth-msg';
            return;
        }
        wrapperAuthMsg.textContent = text;
        wrapperAuthMsg.className = `wrapper-auth-msg ${type}`.trim();
        wrapperAuthMsg.style.display = '';
    }

    function showWrapperLoginForm() {
        stopWrapper2faCountdown();
        if (wrapperConnectedStep) wrapperConnectedStep.style.display = 'none';
        if (wrapper2faStep) wrapper2faStep.style.display = 'none';
        if (wrapperLoginStep) wrapperLoginStep.style.display = '';
        if (wrapperAuthDesc) wrapperAuthDesc.style.display = '';
        setWrapperAuthMsg('');
        setTimeout(() => wrapperAppleIdInput?.focus(), 50);
    }

    function openWrapperAuthCard() {
        if (!wrapperAuthCard) return;
        stopWrapper2faCountdown();
        setWrapperAuthMsg('');
        wrapperAuthCard.style.display = 'flex';
        if (_wrapperAvailable && wrapperConnectedStep) {
            if (wrapperConnectedAccount) {
                wrapperConnectedAccount.textContent = _wrapperAccountEmail || 'Authenticated on server';
            }
            wrapperConnectedStep.style.display = '';
            if (wrapperLoginStep) wrapperLoginStep.style.display = 'none';
            if (wrapper2faStep) wrapper2faStep.style.display = 'none';
            if (wrapperAuthDesc) wrapperAuthDesc.style.display = 'none';
        } else {
            showWrapperLoginForm();
        }
    }

    function closeWrapperAuthCard() {
        if (!wrapperAuthCard) return;
        stopWrapper2faCountdown();
        wrapperAuthCard.style.display = 'none';
        setWrapperAuthMsg('');
    }

    if (btnWrapperSwitchAccount) {
        btnWrapperSwitchAccount.addEventListener('click', showWrapperLoginForm);
    }

    if (btnWrapperLogout) {
        btnWrapperLogout.addEventListener('click', async () => {
            btnWrapperLogout.disabled = true;
            const labelSpan = btnWrapperLogout.querySelector('span');
            const origText = labelSpan ? labelSpan.textContent : 'Sign Out';
            if (labelSpan) labelSpan.textContent = 'Signing out…';
            setWrapperAuthMsg('Stopping Wrapper & clearing saved session…', 'info');

            try {
                const res = await api.logoutWrapper();
                if (res.status === 'ok') {
                    wrapperCheckbox.checked = false;
                    wrapperCheckbox.disabled = true;
                    const cfg = loadLocalSettings();
                    cfg.use_wrapper = false;
                    saveLocalSettings(cfg);
                    closeWrapperAuthCard();
                    toast('Signed out of Wrapper', 'success');
                    await checkWrapperStatus();
                } else {
                    setWrapperAuthMsg(res.message || 'Failed to sign out of Wrapper.', 'error');
                }
            } catch (err) {
                setWrapperAuthMsg(err.message || 'Failed to sign out of Wrapper.', 'error');
            } finally {
                btnWrapperLogout.disabled = false;
                if (labelSpan) labelSpan.textContent = origText;
            }
        });
    }

    if (btnAuthWrapper) {
        btnAuthWrapper.addEventListener('click', () => {
            if (wrapperAuthCard && wrapperAuthCard.style.display !== 'none') {
                closeWrapperAuthCard();
            } else {
                openWrapperAuthCard();
            }
        });
    }

    if (btnWrapperAuthClose) {
        btnWrapperAuthClose.addEventListener('click', closeWrapperAuthCard);
    }

    if (btnWrapperPwToggle && wrapperPasswordInput) {
        btnWrapperPwToggle.addEventListener('click', () => {
            const isPw = wrapperPasswordInput.type === 'password';
            wrapperPasswordInput.type = isPw ? 'text' : 'password';
            btnWrapperPwToggle.title = isPw ? 'Hide password' : 'Show password';
        });
    }

    if (btnWrapper2faBack) {
        btnWrapper2faBack.addEventListener('click', () => {
            stopWrapper2faCountdown();
            if (wrapper2faStep) wrapper2faStep.style.display = 'none';
            if (wrapperLoginStep) wrapperLoginStep.style.display = '';
            setWrapperAuthMsg('');
        });
    }

    if (wrapperLoginStep) {
        wrapperLoginStep.addEventListener('submit', async (e) => {
            e.preventDefault();
            const appleId = (wrapperAppleIdInput?.value || '').trim();
            const password = wrapperPasswordInput?.value || '';

            if (!appleId || !password) {
                setWrapperAuthMsg('Please enter both your Apple ID email and password.', 'error');
                (appleId ? wrapperPasswordInput : wrapperAppleIdInput)?.focus();
                return;
            }

            if (btnWrapperLoginSubmit) btnWrapperLoginSubmit.disabled = true;
            const labelSpan = btnWrapperLoginSubmit?.querySelector('span');
            const origText = labelSpan ? labelSpan.textContent : 'Continue';
            if (labelSpan) labelSpan.textContent = 'Signing in…';
            setWrapperAuthMsg('Connecting to Apple Music… check your trusted device for a 2FA code.', 'info');

            try {
                const res = await api.loginWrapper(appleId, password);

                if (res.status === 'needs_2fa') {
                    if (wrapperLoginStep) wrapperLoginStep.style.display = 'none';
                    if (wrapper2faStep) wrapper2faStep.style.display = '';
                    startWrapper2faCountdown(58);
                    if (wrapper2faInput) {
                        wrapper2faInput.value = '';
                        wrapper2faInput.focus();
                    }
                    setWrapperAuthMsg(res.message || 'Enter the 6-digit code sent to your Apple device.', 'info');
                } else if (res.status === 'ok') {
                    if (wrapperPasswordInput) wrapperPasswordInput.value = '';
                    closeWrapperAuthCard();
                    toast(res.message || 'Wrapper authenticated and running!', 'success');
                    await checkWrapperStatus();
                    if (!wrapperCheckbox.disabled) wrapperCheckbox.checked = true;
                } else {
                    setWrapperAuthMsg(res.message || 'Authentication failed.', 'error');
                }
            } catch (err) {
                setWrapperAuthMsg(err.message || 'Failed to authenticate Wrapper.', 'error');
            } finally {
                if (btnWrapperLoginSubmit) btnWrapperLoginSubmit.disabled = false;
                if (labelSpan) labelSpan.textContent = origText;
            }
        });
    }

    async function handleSubmitWrapper2FA() {
        const code = (wrapper2faInput?.value || '').replace(/\D/g, '');
        if (code.length !== 6) {
            setWrapperAuthMsg('Please enter all 6 digits of your verification code.', 'error');
            wrapper2faInput?.focus();
            return;
        }

        if (btnWrapper2faSubmit) btnWrapper2faSubmit.disabled = true;
        const labelSpan = btnWrapper2faSubmit?.querySelector('span');
        const origText = labelSpan ? labelSpan.textContent : 'Verify & Start';
        if (labelSpan) labelSpan.textContent = 'Verifying…';
        setWrapperAuthMsg('Verifying 2FA code & starting FairPlay service…', 'info');

        try {
            const res = await api.submitWrapper2FA(code);
            if (res.status === 'ok') {
                stopWrapper2faCountdown();
                if (wrapperPasswordInput) wrapperPasswordInput.value = '';
                if (wrapper2faInput) wrapper2faInput.value = '';
                closeWrapperAuthCard();
                toast(res.message || 'Wrapper authenticated and running!', 'success');
                await checkWrapperStatus();
                if (!wrapperCheckbox.disabled) wrapperCheckbox.checked = true;
            } else {
                setWrapperAuthMsg(res.message || '2FA verification failed.', 'error');
            }
        } catch (err) {
            setWrapperAuthMsg(err.message || '2FA verification failed.', 'error');
        } finally {
            if (btnWrapper2faSubmit) btnWrapper2faSubmit.disabled = false;
            if (labelSpan) labelSpan.textContent = origText;
        }
    }

    if (wrapper2faStep) {
        wrapper2faStep.addEventListener('submit', (e) => {
            e.preventDefault();
            handleSubmitWrapper2FA();
        });
    }
    if (wrapper2faInput) {
        wrapper2faInput.addEventListener('input', () => {
            const digits = wrapper2faInput.value.replace(/\D/g, '').slice(0, 6);
            if (wrapper2faInput.value !== digits) wrapper2faInput.value = digits;
        });
    }


    // ── SSE Event Stream ───────────────────────────────────────────────────

    eventStream.on('job_created', (data) => {
        _activeJobs.add(data.job_id);  // Mark new jobs as active
        jobs[data.job_id] = data;
    });

    eventStream.on('job_update', (data) => {
        const prevJob = jobs[data.job_id];
        jobs[data.job_id] = data;

        // Update status container for the job linked to the current preview
        if (data.job_id === _focusedJobId) {
            updateStatusFromJob(data);
            if (previewSection.classList.contains('visible')) {
                updatePreviewTracksFromJob(data);
            }
        }

        // Only process blob fetching and auto-save for jobs started in this session
        if (!_activeJobs.has(data.job_id)) return;

        // Pre-fetch blobs in JS only when tracks use external signed URLs (R2/B2 mode);
        // server-local downloads stream via /api/downloads/{job_id}/zip instead.
        const usesExternalCloud = Array.isArray(data.tracks) && data.tracks.some(t => Boolean(t.download_url));
        if (usesExternalCloud && data.tracks) {
            if (!_coverBlobPromises[data.job_id]) _coverBlobPromises[data.job_id] = {};
            const isPlaylist = data.media_type === 'playlist';
            const albumCoverFetched = Object.keys(_coverBlobPromises[data.job_id]).length > 0;

            data.tracks.forEach((track, i) => {
                const prevTrack = prevJob?.tracks?.[i];
                // Fire toast when a track transitions to error
                if (track.stage === 'error' && prevTrack?.stage !== 'error' && track.error_message) {
                    toast(`${track.title || 'Track'}: ${track.error_message}`, 'error');
                }
                if (track.stage === 'done' && track.file_path && prevTrack?.stage !== 'done') {
                    fetchTrackBlob(data.job_id, i);
                    // Also fetch lyrics file if available
                    if (track.synced_lyrics_file_path) {
                        fetchLyricsBlob(data.job_id, i);
                    }
                    // Cover art: fetch cover once (first completed track)
                    if (track.cover_file_path && !albumCoverFetched) {
                        fetchCoverBlob(data.job_id, i);
                    }
                }
            });

            // For playlists: fetch the main playlist cover art (from job.artwork_url)
            // instead of individual track covers
            if (isPlaylist && !albumCoverFetched && data.artwork_url) {
                const playlistCoverPromise = (async () => {
                    try {
                        const resp = await fetch(data.artwork_url);
                        if (!resp.ok) return;
                        const blob = await resp.blob();
                        if (!blob || blob.size === 0) return;
                        // Determine extension from URL or default to .jpg
                        const urlPath = new URL(data.artwork_url).pathname;
                        const ext = urlPath.match(/\.(jpe?g|png|webp)$/i)?.[0] || '.jpg';
                        const filename = `Cover${ext}`;
                        if (!_coverBlobs[data.job_id]) _coverBlobs[data.job_id] = {};
                        _coverBlobs[data.job_id][filename] = { blob, filename };
                    } catch (err) {
                        console.warn('[App] Playlist cover fetch failed:', err);
                    }
                })();
                _coverBlobPromises[data.job_id]['playlist_cover'] = playlistCoverPromise;
            }
        } else if (data.tracks) {
            data.tracks.forEach((track, i) => {
                const prevTrack = prevJob?.tracks?.[i];
                if (track.stage === 'error' && prevTrack?.stage !== 'error' && track.error_message) {
                    toast(`${track.title || 'Track'}: ${track.error_message}`, 'error');
                }
            });
        }

        // Prepare native download link when entire job is done
        if (window.AmdlxdEmbed) {
            const tracks = Array.isArray(data.tracks) ? data.tracks : [];
            let progress = data.stage === 'done' ? 100 : 0;
            if (data.stage === 'downloading' && tracks.length > 0) {
                let units = 0;
                for (const t of tracks) {
                    if (t.stage === 'done') units += 1;
                    else if (STAGE_PROGRESS[t.stage] != null) units += STAGE_PROGRESS[t.stage] / 100;
                    else if (isActiveTrackStage(t.stage)) units += 0.5;
                }
                progress = Math.round((units / tracks.length) * 100);
            }
            window.AmdlxdEmbed.emit('amdlxd:jobUpdate', {
                jobId: data.job_id,
                stage: data.stage,
                progress,
                title: data.title,
                artist: data.artist,
                errorMessage: data.error_message || null,
            });
        }
        if (data.stage === 'done' && !_savedJobs.has(data.job_id)) {
            _savedJobs.add(data.job_id);
            prepareSaveLink(data);
            scheduleIdleEventStreamDisconnect();
            fetchSystemStats(true);
        } else if (data.stage === 'error') {
            toast(`Error: ${data.error_message || 'Unknown error'}`, 'error');
            if (window.AmdlxdEmbed) {
                window.AmdlxdEmbed.emit('amdlxd:error', {
                    message: data.error_message || 'Unknown error',
                });
            }
            scheduleIdleEventStreamDisconnect();
        } else if (data.stage === 'cancelled') {
            scheduleIdleEventStreamDisconnect();
        }
    });

    eventStream.on('connected', () => {
        console.log('[App] SSE connected');
    });

    eventStream.on('disconnected', () => {
        console.log('[App] SSE disconnected');
    });

    eventStream.on('connection_lost', () => {
        toast('Connection lost. Please refresh.', 'error');
    });


    // ── Idle-Aware SSE & System Stats ────────────────────────────────────

    let _idleSseTimer = null;

    function hasRunningJobs() {
        return Object.values(jobs).some(
            j => j && !['done', 'error', 'cancelled'].includes(j.stage)
        );
    }

    function ensureActiveEventStream() {
        if (_idleSseTimer) {
            clearTimeout(_idleSseTimer);
            _idleSseTimer = null;
        }
        if (!eventStream.isConnected()) {
            eventStream.connect();
        }
    }

    function scheduleIdleEventStreamDisconnect() {
        if (_idleSseTimer) clearTimeout(_idleSseTimer);
        _idleSseTimer = setTimeout(() => {
            _idleSseTimer = null;
            if (!hasRunningJobs()) {
                eventStream.disconnect();
            }
        }, 8000);
    }

    const statCpu = $('#stat-cpu');
    const statRam = $('#stat-ram');
    const statSwap = $('#stat-swap');

    function applyStatClass(el, percent) {
        el.classList.remove('stat-warning', 'stat-danger');
        if (percent >= 95) el.classList.add('stat-danger');
        else if (percent >= 80) el.classList.add('stat-warning');
    }

    let _statsLoadedOnce = false;

    async function fetchSystemStats(force = false) {
        if (document.hidden) return;
        if (!force && _statsLoadedOnce && !hasRunningJobs()) return;
        try {
            const s = await api.getSystemStats();
            if (!s) return;
            _statsLoadedOnce = true;

            statCpu.textContent = `CPU: ${Math.round(s.cpu_percent)}%`;
            statRam.textContent = `RAM: ${s.ram_used_mb}/${s.ram_total_mb} MB (${Math.round(s.ram_percent)}%)`;

            const statSwapDivider = $('#stat-swap-divider');
            if (!s.swap_total_mb || s.swap_total_mb <= 0) {
                statSwap.style.display = 'none';
                if (statSwapDivider) statSwapDivider.style.display = 'none';
            } else {
                statSwap.style.display = '';
                if (statSwapDivider) statSwapDivider.style.display = '';
                statSwap.textContent = `SWAP: ${s.swap_used_mb}/${s.swap_total_mb} MB`;
                applyStatClass(statSwap, s.swap_percent);
            }

            applyStatClass(statCpu, s.cpu_percent);
            applyStatClass(statRam, s.ram_percent);
        } catch (e) {
            // Silently ignore failures during offline / restart
        }
    }

    // Poll stats every 3 seconds only while a download job is actively running
    setInterval(() => fetchSystemStats(false), 3000);




    // ── Init ──────────────────────────────────────────────────────────────

    async function init() {
        // Check auth status
        await checkAuth();

        // Only load downloads & connect SSE if authenticated
        if (AuthStorage.hasToken()) {
            // Load existing downloads
            try {
                const existingJobs = await api.getDownloads();
                for (const job of existingJobs) {
                    jobs[job.job_id] = job;
                    // Mark completed jobs so they don't trigger auto-download on SSE reconnect
                    if (job.stage === 'done') {
                        _savedJobs.add(job.job_id);
                    }
                }
            } catch (e) {
                console.error('Failed to load downloads:', e);
            }

            // Connect SSE only if an active download is currently in progress
            if (hasRunningJobs()) {
                ensureActiveEventStream();
            }
        }

        // Fetch system stats once on initial page load
        fetchSystemStats(true);

        // Check if there is a retained latest download available
        refreshLatestDownloadInfo();

        // ── Firebase: Subscribe to download history & counter ──
        if (typeof subscribeToDownloadHistory === 'function') {
            showHistorySkeleton(3);
            const historyStartTime = Date.now();
            const MIN_HISTORY_SKELETON_MS = 400;
            let initialHistoryLoaded = false;

            subscribeToDownloadHistory(async (items) => {
                if (!initialHistoryLoaded) {
                    initialHistoryLoaded = true;
                    const elapsed = Date.now() - historyStartTime;
                    const remaining = Math.max(0, MIN_HISTORY_SKELETON_MS - elapsed);
                    if (remaining > 0) {
                        await new Promise((resolve) => setTimeout(resolve, remaining));
                    }
                }
                renderHistoryList(items);
            }, 5);
        }
        if (typeof subscribeToDownloadCount === 'function') {
            subscribeToDownloadCount((count) => {
                if (count > 0 && statDownloads && statDownloadsDivider) {
                    statDownloads.textContent = `Downloads: ${count.toLocaleString()}`;
                    statDownloads.style.display = '';
                    statDownloadsDivider.style.display = '';
                }
            });
        }

        // Clear history button
        if (btnClearHistory) {
            btnClearHistory.addEventListener('click', async () => {
                if (typeof clearDownloadHistory === 'function') {
                    await clearDownloadHistory();
                    toast('History cleared', 'info');
                }
            });
        }

        // Focus input
        urlInput.focus();

        // ── Embed Mode & Host Bridge ──
        const headerLogo = $('.header-logo');
        if (headerLogo && window.AmdlxdEmbed?.isEmbedded) {
            headerLogo.setAttribute('target', '_blank');
            headerLogo.setAttribute('rel', 'noopener');
        }

        const queryParams = new URLSearchParams(window.location.search);
        const initialUrl = queryParams.get('url');
        if (initialUrl && initialUrl.trim()) {
            urlInput.value = initialUrl.trim();
            if (queryParams.get('autoPreview') === '1' && AuthStorage.hasToken()) {
                urlForm.dispatchEvent(new Event('submit', { cancelable: true }));
            }
        }

        if (window.AmdlxdEmbed && window.AmdlxdEmbed.isEmbedded) {
            window.AmdlxdEmbed.registerHandlers({
                setUrl: async (payload) => {
                    if (typeof payload.url !== 'string') return;
                    urlInput.value = payload.url.trim();
                    if (payload.autoPreview) {
                        urlForm.dispatchEvent(new Event('submit', { cancelable: true }));
                    }
                },
                startDownload: async (payload) => {
                    if (payload?.url && typeof payload.url === 'string') {
                        urlInput.value = payload.url.trim();
                    }
                    if (previewSection.classList.contains('visible') && !previewDownloadBtn.disabled) {
                        previewDownloadBtn.click();
                    } else if (urlInput.value.trim()) {
                        urlForm.dispatchEvent(new Event('submit', { cancelable: true }));
                    }
                },
                setConfig: (payload) => {
                    const merged = { ...loadLocalSettings(), ...payload };
                    saveLocalSettings(merged);
                    setConfigFields(merged);
                },
                setToken: async (payload) => {
                    if (!payload?.token || typeof payload.token !== 'string') return;
                    AuthStorage.save(payload.token, { source: 'embed' });
                    await checkAuth();
                },
                getState: () => ({
                    authenticated: AuthStorage.hasToken(),
                    storefront: AuthStorage.getAuthInfo()?.storefront || null,
                    storageBlocked: AuthStorage.isStorageBlocked(),
                    focusedJobId: _focusedJobId,
                }),
            });

            window.AmdlxdEmbed.startResizeObserver(document.querySelector('.app'));
            const authInfo = AuthStorage.getAuthInfo();
            window.AmdlxdEmbed.emit('amdlxd:ready', {
                authenticated: AuthStorage.hasToken(),
                storefront: authInfo?.storefront || null,
                storageBlocked: AuthStorage.isStorageBlocked(),
            });
        }

        // ── Keyboard Shortcuts ──
        document.addEventListener('keydown', (e) => {
            // If Enter pressed, outside of an input/textarea
            if (e.key === 'Enter') {
                const activeTag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
                if (activeTag !== 'input' && activeTag !== 'textarea') {
                    // Check if preview is visible and button is not disabled
                    if (previewSection.classList.contains('active') && !previewDownloadBtn.disabled) {
                        e.preventDefault();
                        previewDownloadBtn.click();
                    }
                }
            }
        });

        // ── Dismiss Splash Screen ──
        // Brief minimum display so the lightweight logo draw & bar complete
        // smoothly, then fade out immediately once init() has finished.
        const splash = document.getElementById('splash-screen');
        if (splash) {
            const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            const SPLASH_MIN_DURATION = prefersReducedMotion ? 250 : 1200;
            const splashStart = window.__splashStart || Date.now();
            const elapsed = Date.now() - splashStart;
            const remaining = Math.max(0, SPLASH_MIN_DURATION - elapsed);

            setTimeout(() => {
                splash.classList.add('splash-exit');
                splash.addEventListener('transitionend', () => {
                    splash.remove();
                }, { once: true });
                // Fallback removal if transitionend doesn't fire
                setTimeout(() => {
                    if (splash.parentNode) splash.remove();
                }, 500);
            }, remaining);
        }
    }

    // Start when DOM ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
    // Expose helpers globally
    window.showPreviewSkeleton = showPreviewSkeleton;
    window.showHistorySkeleton = showHistorySkeleton;
})();