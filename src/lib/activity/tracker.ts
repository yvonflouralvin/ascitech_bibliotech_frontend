/**
 * Traceur d'activite : temps passe dans l'application et temps de lecture
 * par livre, envoyes a `/apps/activity/` pour le tableau de bord de
 * l'etablissement.
 *
 * Module singleton, sans etat React : les composants appellent des fonctions
 * stables, ce qui evite tout objet recree a chaque rendu dans les dependances
 * d'effet. Toutes les erreurs sont avalees — le traceur ne doit jamais casser
 * ni ralentir l'interface.
 *
 * Une session n'existe que tant que l'onglet est visible : masquer l'onglet
 * la clot et la met en file (localStorage) ; le retour en ouvre une nouvelle,
 * avec un nouvel identifiant. Le serveur est idempotent par identifiant et
 * les valeurs n'y reculent jamais : renvoyer une session est sans risque.
 */
import api, { ACCESS_COOKIE, API_ROOT } from '@/lib/network/api';
import cookies from '@/lib/shared/cookies';

type SessionKind = 'app' | 'reading';

/** Session telle qu'envoyee au serveur. */
interface ActivityPayload {
    id: string;
    kind: SessionKind;
    book: string | null;
    started_at: string;
    ended_at: string;
    active_seconds: number;
    pages_viewed?: number;
    last_page?: number;
    progress?: number;
    platform: 'web';
    client: 'web-next';
    live: boolean;
}

/** Session ouverte, en memoire. */
interface OpenSession {
    id: string;
    kind: SessionKind;
    book: string | null;
    user: string;
    startedAt: number;
    endedAt: number;
    /** Temps actif cumule, en millisecondes. */
    activeMs: number;
    /** Dernier instant comptabilise dans `activeMs`. */
    lastTick: number;
    /** Pages (numero) ou positions EPUB (CFI) distinctes vues dans la session. */
    pages: Set<number | string>;
    lastPage?: number;
    progress?: number;
}

/** Entree de la file persistante : une session close, rattachee a son utilisateur. */
interface QueueEntry {
    user: string;
    session: ActivityPayload;
}

interface ReaderState {
    book: string;
    /** Position courante sans numero de page (CFI d'un EPUB). */
    viewKey?: string;
    lastPage?: number;
    progress?: number;
}

const QUEUE_KEY = 'bibliotech-activity-queue';
const MAX_QUEUE = 500;
const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;
const MAX_BATCH = 200;
/** fetch keepalive plafonne le corps a 64 Ko : lots plus petits a la fermeture. */
const MAX_KEEPALIVE_BATCH = 100;
/**
 * Ecart maximal comptabilise entre deux mesures. Au-dela (machine en veille,
 * onglet gele sans evenement de visibilite), le temps n'est pas compte.
 */
const MAX_TICK_GAP_MS = 45_000;
/** Une session de moins d'une seconde n'apporte rien au tableau de bord. */
const MIN_ACTIVE_MS = 1_000;

let appSession: OpenSession | null = null;
let readingSession: OpenSession | null = null;
/** Lecteur ouvert : permet de rouvrir une session de lecture au retour sur l'onglet. */
let reader: ReaderState | null = null;
let enabled = false;
let sending = false;

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined';

const isVisible = () => isBrowser() && document.visibilityState === 'visible';

/** `crypto.randomUUID` n'existe qu'en contexte securise (HTTPS, localhost). */
const newId = (): string => {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
    } catch (e) {
        // Repli ci-dessous.
    }
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
        crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const accessToken = (): string | undefined => cookies.get(ACCESS_COOKIE)?.value || undefined;

/**
 * Identifiant de l'utilisateur connecte, lu dans la charge utile du JWT
 * (`user_id`, revendication par defaut de SimpleJWT). Stable d'un refresh a
 * l'autre ; sert a n'envoyer que les sessions de l'utilisateur courant.
 */
const currentUser = (): string | undefined => {
    const token = accessToken();
    if (!token) return undefined;
    try {
        const part = token.split('.')[1];
        if (!part) return undefined;
        const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const payload = JSON.parse(atob(padded));
        const id = payload?.user_id ?? payload?.sub;
        return id === undefined || id === null ? undefined : String(id);
    } catch (e) {
        return undefined;
    }
};

// ---------------------------------------------------------------------------
// File persistante
// ---------------------------------------------------------------------------

const readQueue = (): QueueEntry[] => {
    try {
        const raw = localStorage.getItem(QUEUE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const limit = Date.now() - MAX_AGE_MS;
        return parsed.filter(
            (entry: QueueEntry) =>
                entry?.user &&
                entry?.session?.id &&
                Date.parse(entry.session.ended_at) >= limit,
        );
    } catch (e) {
        return [];
    }
};

const writeQueue = (entries: QueueEntry[]) => {
    try {
        // Les plus anciennes sont sacrifiees en premier.
        const kept = entries.slice(-MAX_QUEUE);
        if (kept.length === 0) localStorage.removeItem(QUEUE_KEY);
        else localStorage.setItem(QUEUE_KEY, JSON.stringify(kept));
    } catch (e) {
        // Stockage plein ou indisponible : l'activite est perdue, pas l'interface.
    }
};

const enqueue = (entry: QueueEntry) => {
    // Une meme session (meme id) n'apparait qu'une fois.
    const entries = readQueue().filter((e) => e.session.id !== entry.session.id);
    entries.push(entry);
    writeQueue(entries);
};

const removeFromQueue = (ids: Set<string>) => {
    if (ids.size === 0) return;
    writeQueue(readQueue().filter((e) => !ids.has(e.session.id)));
};

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * Ajoute le temps ecoule depuis la derniere mesure. Une session n'existe que
 * tant que l'onglet est visible : l'intervalle est donc du temps visible, y
 * compris le dernier, mesure au moment ou l'onglet vient d'etre masque.
 */
const tick = (session: OpenSession, now = Date.now()) => {
    const gap = now - session.lastTick;
    if (gap > 0 && gap <= MAX_TICK_GAP_MS) {
        session.activeMs += gap;
    }
    session.lastTick = now;
    session.endedAt = now;
};

const openSession = (kind: SessionKind, user: string, book: string | null = null): OpenSession => {
    const now = Date.now();
    return {
        id: newId(),
        kind,
        book,
        user,
        startedAt: now,
        endedAt: now,
        activeMs: 0,
        lastTick: now,
        pages: new Set<number | string>(),
    };
};

const toPayload = (session: OpenSession, live: boolean): ActivityPayload => {
    const payload: ActivityPayload = {
        id: session.id,
        kind: session.kind,
        book: session.book,
        started_at: new Date(session.startedAt).toISOString(),
        ended_at: new Date(session.endedAt).toISOString(),
        active_seconds: Math.round(session.activeMs / 1000),
        platform: 'web',
        client: 'web-next',
        live,
    };
    if (session.kind === 'reading') {
        if (session.pages.size > 0) payload.pages_viewed = session.pages.size;
        if (session.lastPage !== undefined) payload.last_page = session.lastPage;
        if (session.progress !== undefined) {
            payload.progress = Math.min(Math.max(session.progress, 0), 1);
        }
    }
    return payload;
};

/** Clot une session et la met en file (sauf si elle est insignifiante). */
const closeSession = (session: OpenSession | null) => {
    if (!session) return;
    tick(session);
    if (session.activeMs < MIN_ACTIVE_MS) return;
    enqueue({ user: session.user, session: toPayload(session, false) });
};

const applyReaderState = (session: OpenSession, state: ReaderState) => {
    if (state.lastPage !== undefined) {
        session.lastPage = state.lastPage;
        session.pages.add(state.lastPage);
    }
    if (state.viewKey !== undefined) session.pages.add(state.viewKey);
    if (state.progress !== undefined) session.progress = state.progress;
};

/** Ouvre les sessions attendues si l'onglet est visible et un utilisateur connecte. */
const resumeSessions = () => {
    if (!enabled || !isVisible()) return;
    const user = currentUser();
    if (!user) return;

    // Changement d'utilisateur sans rechargement : les sessions de l'ancien sont closes.
    if (appSession && appSession.user !== user) {
        closeSession(appSession);
        appSession = null;
    }
    if (readingSession && readingSession.user !== user) {
        closeSession(readingSession);
        readingSession = null;
    }

    if (!appSession) appSession = openSession('app', user);
    if (reader && !readingSession) {
        readingSession = openSession('reading', user, reader.book);
        applyReaderState(readingSession, reader);
    }
};

const suspendSessions = () => {
    closeSession(appSession);
    closeSession(readingSession);
    appSession = null;
    readingSession = null;
};

// ---------------------------------------------------------------------------
// Envoi
// ---------------------------------------------------------------------------

interface Batch {
    body: { sessions: ActivityPayload[] };
    queuedIds: Set<string>;
}

const buildBatch = (max: number): Batch | null => {
    const user = currentUser();
    if (!user) return null;

    const live: ActivityPayload[] = [];
    for (const session of [appSession, readingSession]) {
        if (session && session.user === user) {
            tick(session);
            live.push(toPayload(session, true));
        }
    }

    const queued = readQueue()
        .filter((e) => e.user === user)
        .slice(0, Math.max(0, max - live.length))
        .map((e) => e.session);

    const sessions = [...live, ...queued];
    if (sessions.length === 0) return null;
    return { body: { sessions }, queuedIds: new Set(queued.map((s) => s.id)) };
};

/**
 * Interprete le statut HTTP. 2xx : la file envoyee est acquittee. 400 : lot
 * invalide, inutile de le renvoyer. 401, 429, 5xx : on garde pour plus tard.
 */
const settle = (status: number | undefined, queuedIds: Set<string>) => {
    if (status === undefined) return;
    if ((status >= 200 && status < 300) || status === 400) removeFromQueue(queuedIds);
};

/**
 * Battement : envoie les sessions en cours (`live: true`) et vide la file.
 *
 * Passe par l'instance axios commune pour profiter du rafraichissement de
 * token existant (une seule tentative, un seul refresh en vol).
 */
export const flush = async (): Promise<void> => {
    if (!isBrowser() || sending) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (!accessToken()) return;

    sending = true;
    try {
        // Plusieurs lots si la file est longue (retour apres une longue periode hors ligne).
        for (let round = 0; round < 5; round++) {
            const batch = buildBatch(MAX_BATCH);
            if (!batch) return;
            let status: number | undefined;
            try {
                const response = await api().post('/activity/', batch.body, { timeout: 15_000 });
                status = response.status;
            } catch (error: any) {
                status = error?.response?.status;
            }
            settle(status, batch.queuedIds);
            // On ne continue que si le lot a ete accepte et que la file n'est pas vide.
            if (status === undefined || status < 200 || status >= 300) return;
            if (batch.queuedIds.size === 0) return;
        }
    } catch (e) {
        // Jamais d'erreur remontee a l'interface.
    } finally {
        sending = false;
    }
};

/**
 * Envoi a la fermeture / au masquage de l'onglet : `fetch` keepalive, qui
 * survit au dechargement de la page. Non bloquant ; si la reponse n'arrive
 * jamais, les sessions restent en file et partiront au prochain battement
 * (le serveur est idempotent).
 */
const flushOnExit = () => {
    try {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        const token = accessToken();
        if (!token) return;
        const batch = buildBatch(MAX_KEEPALIVE_BATCH);
        if (!batch) return;
        fetch(`${API_ROOT}/apps/activity/`, {
            method: 'POST',
            keepalive: true,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(batch.body),
        })
            .then((response) => settle(response.status, batch.queuedIds))
            .catch(() => undefined);
    } catch (e) {
        // Ignore.
    }
};

// ---------------------------------------------------------------------------
// API publique
// ---------------------------------------------------------------------------

/** Active le traceur (utilisateur connecte). */
export const startTracking = () => {
    if (!isBrowser()) return;
    enabled = true;
    resumeSessions();
};

/** Desactive le traceur : sessions closes, mises en file et envoyees si possible. */
export const stopTracking = () => {
    if (!isBrowser()) return;
    suspendSessions();
    enabled = false;
    flushOnExit();
};

/**
 * Dechargement de la page (fermeture, navigation, mise en cache bfcache) :
 * `visibilityState` peut encore valoir « visible » a cet instant, d'ou un
 * gestionnaire dedie qui clot toujours les sessions.
 */
export const handlePageHide = () => {
    try {
        suspendSessions();
        flushOnExit();
    } catch (e) {
        // Ignore.
    }
};

/** A appeler sur `visibilitychange` et `pageshow` (retour depuis le bfcache). */
export const handleVisibilityChange = () => {
    try {
        if (isVisible()) {
            resumeSessions();
        } else {
            suspendSessions();
            flushOnExit();
        }
    } catch (e) {
        // Ignore.
    }
};

/** Battement periodique : ouvre les sessions manquantes puis envoie. */
export const heartbeat = () => {
    try {
        if (!isVisible()) return;
        resumeSessions();
        void flush();
    } catch (e) {
        // Ignore.
    }
};

/** Ouverture d'un lecteur de livre. */
export const openReader = (bookId: string) => {
    try {
        if (reader?.book === bookId && readingSession) return;
        closeReader();
        reader = { book: bookId };
        resumeSessions();
    } catch (e) {
        // Ignore.
    }
};

/**
 * Position de lecture courante. `page` alimente `last_page` et le compte des
 * pages distinctes vues dans la session ; `viewKey` (CFI d'un EPUB) compte une
 * position distincte sans numero de page ; `progress` est borne a 0..1.
 */
export const updateReader = (
    bookId: string,
    position: { page?: number; progress?: number; viewKey?: string },
) => {
    try {
        if (!reader || reader.book !== bookId) return;
        if (position.page !== undefined && Number.isFinite(position.page)) {
            reader.lastPage = Math.max(1, Math.round(position.page));
        }
        if (position.viewKey) reader.viewKey = position.viewKey;
        if (position.progress !== undefined && Number.isFinite(position.progress)) {
            reader.progress = position.progress;
        }
        if (readingSession) {
            tick(readingSession);
            applyReaderState(readingSession, reader);
        }
    } catch (e) {
        // Ignore.
    }
};

/** Fermeture du lecteur : la session de lecture est close et mise en file. */
export const closeReader = (bookId?: string) => {
    try {
        if (bookId && reader && reader.book !== bookId) return;
        closeSession(readingSession);
        readingSession = null;
        reader = null;
    } catch (e) {
        // Ignore.
    }
};
