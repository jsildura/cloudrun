/**
 * Firebase Configuration — Initialize Firebase and export Firestore instance.
 * Config values are read from <meta> tags (injected at build time via build.sh).
 * Fallback values are used for local development.
 *
 * Requires: Firebase compat SDK loaded via CDN before this script.
 */

(function () {
    'use strict';

    const getMeta = (name) => {
        const el = document.querySelector(`meta[name="${name}"]`);
        return el?.content || '';
    };

    const firebaseConfig = {
        apiKey: getMeta('firebase-api-key') || 'AIzaSyAjqU-DdNzJEiWELLi88kEA-XOfhvBbIyI',
        authDomain: 'amdlxd-history-9553f.firebaseapp.com',
        projectId: getMeta('firebase-project-id') || 'amdlxd-history-9553f',
        storageBucket: 'amdlxd-history-9553f.firebasestorage.app',
        messagingSenderId: '873970347748',
        appId: getMeta('firebase-app-id') || '1:873970347748:web:a7efe8b2d7adf2be5a06f1',
        measurementId: 'G-LWQW1ZB1QW',
    };

    // Initialize Firebase (compat mode)
    if (typeof firebase === 'undefined') {
        console.warn('[Firebase] SDK not loaded — history features disabled');
        return;
    }

    try {
        firebase.initializeApp(firebaseConfig);
        window.db = firebase.firestore();
    } catch (e) {
        console.warn('[Firebase] Initialization skipped (storage may be restricted in iframe):', e);
        window.db = null;
        window.firebaseAuthReady = Promise.resolve(null);
        return;
    }

    let isEmbedded = false;
    try {
        isEmbedded = window.self !== window.top;
    } catch {
        isEmbedded = true;
    }

    // Anonymous auth — Firestore rules require an authenticated uid and scope
    // every download-history document to its owner. Sign in once at startup and
    // expose a promise that resolves once the current user is available.
    window.firebaseAuthReady = new Promise(async (resolve) => {
        let resolved = false;
        const doResolve = (val) => {
            if (!resolved) {
                resolved = true;
                resolve(val);
            }
        };

        // Safety timeout so downstream promises never hang indefinitely
        setTimeout(() => doResolve(null), 3000);

        try {
            const auth = firebase.auth();
            if (isEmbedded && firebase.auth.Auth?.Persistence?.NONE) {
                try {
                    await auth.setPersistence(firebase.auth.Auth.Persistence.NONE);
                } catch (persistErr) {
                    console.warn('[Firebase] Memory persistence note:', persistErr?.message || persistErr);
                }
            }
            auth.onAuthStateChanged((user) => {
                if (user) {
                    window.firebaseCurrentUser = user;
                    doResolve(user);
                } else {
                    auth.signInAnonymously().catch((err) => {
                        console.warn('[Firebase] Anonymous sign-in note (enable Anonymous Auth provider in Firebase Console):', err.code || err.message);
                        doResolve(null);
                    });
                }
            });
        } catch (e) {
            console.warn('[Firebase] Auth initialization skipped:', e);
            doResolve(null);
        }
    });
})();
