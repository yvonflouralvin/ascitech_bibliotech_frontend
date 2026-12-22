'use client';

import { useEffect } from 'react';

import {
    closeReader,
    handlePageHide,
    handleVisibilityChange,
    heartbeat,
    openReader,
    startTracking,
    stopTracking,
    updateReader,
} from './tracker';

/** Periode du battement, onglet visible. */
const HEARTBEAT_MS = 30_000;

/**
 * Traceur du temps passe dans l'application. A monter une seule fois, sous
 * la garde d'authentification : il ne tourne que pour un utilisateur connecte.
 */
export const useActivityTracker = (enabled: boolean) => {
    useEffect(() => {
        if (!enabled) return;

        startTracking();
        // Premier envoi rapide : vide la file accumulee hors connexion.
        const first = setTimeout(heartbeat, 3_000);
        const timer = setInterval(heartbeat, HEARTBEAT_MS);

        document.addEventListener('visibilitychange', handleVisibilityChange);
        window.addEventListener('pagehide', handlePageHide);
        window.addEventListener('pageshow', handleVisibilityChange);
        window.addEventListener('online', heartbeat);

        return () => {
            clearTimeout(first);
            clearInterval(timer);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            window.removeEventListener('pagehide', handlePageHide);
            window.removeEventListener('pageshow', handleVisibilityChange);
            window.removeEventListener('online', heartbeat);
            stopTracking();
        };
    }, [enabled]);
};

/**
 * Session de lecture d'un livre, ouverte tant que le lecteur est monte.
 * `page` (livres pagines), `viewKey` (CFI d'un EPUB) et `progress` (0..1)
 * mettent a jour la position. `null` : aucun livre lisible, pas de session. Valeurs primitives uniquement : aucune identite
 * d'objet ne redeclenche l'effet.
 */
export const useReadingTracker = (
    bookId: string | null,
    page?: number,
    progress?: number,
    viewKey?: string,
) => {
    useEffect(() => {
        if (!bookId) return;
        openReader(bookId);
        return () => closeReader(bookId);
    }, [bookId]);

    useEffect(() => {
        if (!bookId) return;
        if (page === undefined && progress === undefined && viewKey === undefined) return;
        updateReader(bookId, { page, progress, viewKey });
    }, [bookId, page, progress, viewKey]);
};
