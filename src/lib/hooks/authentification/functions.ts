import api, { REFRESH_COOKIE } from "@/lib/network/api";
import cookies from "@/lib/shared/cookies";
import { AuthentificationTokens, LoginForm, UserProfile } from "@/lib/data/interfaces";

/** Code d'erreur renvoye quand l'email existe dans plusieurs etablissements. */
export const ORGANIZATION_REQUIRED = "organization_required";

async function login(arg: LoginForm): Promise<AuthentificationTokens> {
    // `organization` n'est envoye que s'il est renseigne : le cas courant
    // (email unique sur la plateforme) ne change pas.
    const organization = arg.organization?.trim();
    const body = organization
        ? { email: arg.email, password: arg.password, organization }
        : { email: arg.email, password: arg.password };
    const result = await api(cookies).post(`/auth/`, body);
    return result.data;
}

/**
 * Detecte la reponse 400 `organization_required` du login. Renvoie le message
 * du serveur (a afficher tel quel), ou undefined pour toute autre erreur.
 */
function organizationRequiredMessage(error: unknown): string | undefined {
    const response = (error as { response?: { status?: number; data?: any } })?.response;
    if (response?.status !== 400 || response.data?.code !== ORGANIZATION_REQUIRED) return undefined;
    const detail = response.data?.detail;
    return typeof detail === "string" && detail
        ? detail
        : "Cette adresse est utilisée dans plusieurs établissements : indiquez le code de votre établissement.";
}

async function profile(): Promise<UserProfile> {
    const result = await api(cookies).get(`/users/me/`);
    return result.data;
}

/**
 * Revoque le refresh token cote serveur. L'echec n'est pas bloquant : la
 * deconnexion locale (purge des cookies) doit aboutir meme hors ligne.
 */
async function revokeSession(): Promise<void> {
    const refresh = cookies.get(REFRESH_COOKIE)?.value;
    if (!refresh) return;

    try {
        await api(cookies).post(`/users/logout/`, { refresh });
    } catch (e) {
        console.warn("Revocation du token impossible (session fermee localement).", e);
    }
}

const functions = { login, profile, revokeSession, organizationRequiredMessage };

export default functions;
