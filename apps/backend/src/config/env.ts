import { config } from "dotenv";
import { z } from "zod";
import { defaultClientMediaDir, defaultProductImageDir } from "./data-paths.js";

config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  APP_URL: z.string().url(),
  /**
   * Adresse publique des boutiques, sans le nom de la boutique (ex. https://brayanoia.com/boutique) : le lien partagé
   * devient https://brayanoia.com/boutique/boutique-awa. Absente : APP_URL/boutique (adresse du serveur).
   */
  SHOP_BASE_URL: z.string().url().optional().or(z.literal("")),
  DATABASE_URL: z.string().min(1, "DATABASE_URL est requis"),
  WHATSAPP_AUTH_DIR: z.string().default("./wa-session"),
  /** Dossier du site et du tableau de bord (apps/dashboard) servis par ce serveur. Vide : API seule, site hébergé ailleurs. */
  DASHBOARD_DIR: z.string().optional().or(z.literal("")),
  PRODUCT_IMAGE_DIR: z.string().optional(),
  CLIENT_MEDIA_DIR: z.string().optional(),
  /** Espace maximal des photos et documents reçus par entreprise (Mo). */
  CLIENT_MEDIA_QUOTA_MB: z.coerce.number().int().min(10).max(100_000).default(1024),
  CLIENT_MEDIA_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(90),
  /** Applique les forfaits : essai de 100 messages, quota mensuel, fonctions réservées. Éteint par défaut : l'assistant reste illimité. */
  BILLING_ENFORCED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  BACKGROUND_JOBS: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  CORS_ALLOWED_ORIGINS: z.string().default("http://localhost:5173,http://localhost:3000,http://localhost:4173"),
  PAYMENT_PROVIDER: z.enum(["campay", "manual", "chariow"]).default("campay"),
  /** Secret HMAC du Pulse Chariow (whsec_...), distinct de la clé API. */
  CHARIOW_PULSE_SECRET: z.string().optional().or(z.literal("")),
  /** Clé API Chariow (sk_live_... ou sk_test_...) utilisée pour démarrer un paiement. */
  CHARIOW_API_KEY: z.string().optional().or(z.literal("")),
  CAMPAY_BASE_URL: z.string().url().default("https://demo.campay.net/api"),
  CAMPAY_USERNAME: z.string().optional().or(z.literal("")),
  CAMPAY_PASSWORD: z.string().optional().or(z.literal("")),
  CAMPAY_CURRENCY: z.string().default("XAF"),
  CAMPAY_DEMO_AMOUNT: z.coerce.number().positive().max(25).default(25),
  CAMPAY_CALLBACK_URL: z.string().url().optional().or(z.literal("")),
  WHATSAPP_CLIENT_ALERT_DELAY_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),
  CLIENT_DASHBOARD_URL: z.string().url().optional().or(z.literal("")),
  WHATSAPP_ALERT_DELAY_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),
  PLATFORM_ADMIN_EMAILS: z.string().optional().or(z.literal("")),
  PLATFORM_ADMIN_TOKEN: z.string().min(32, "PLATFORM_ADMIN_TOKEN doit faire au moins 32 caractères").optional().or(z.literal("")),
  SUPPORT_EMAIL: z.string().email().optional().or(z.literal("")),
  DEFAULT_ADMIN_EMAIL: z.string().trim().email().optional().or(z.literal("")),
  DEFAULT_ADMIN_PASSWORD: z.string().min(8).optional().or(z.literal("")),
  /** Identifiant client OAuth « Application Web » de Google Cloud. Vide : le bouton « Continuer avec Google » est masqué. */
  GOOGLE_CLIENT_ID: z.string().trim().optional().or(z.literal("")),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 24 * 14),
  /** Nombre de proxys de l'hébergeur devant le serveur (Render : 1). Sert à lire la vraie adresse du client. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  MEDIA_SIGNING_SECRET: z.string().min(16).optional().or(z.literal("")),
  MEDIA_URL_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60),
  /** Fournisseur IA essayé en premier. Absent : OpenRouter si sa clé existe, sinon Gemini, sinon Mistral (voir resolveDefaultProvider). */
  LLM_PROVIDER: z.enum(["gemini", "mistral", "openrouter"]).optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-3.6-flash"),
  /** Modèle Gemini qui lit les notes vocales à voix haute (synthèse vocale). Il faut GEMINI_API_KEY. */
  GEMINI_TTS_MODEL: z.string().trim().min(1).default("gemini-2.5-flash-preview-tts"),
  /** Plafond de notes vocales générées par entreprise et par jour (au-delà : réponse écrite). */
  VOICE_NOTES_DAILY_LIMIT: z.coerce.number().int().min(0).default(300),
  MISTRAL_API_KEY: z.string().optional(),
  MISTRAL_MODEL: z.string().default("mistral-small-latest"),
  OPENROUTER_API_KEY: z.string().optional(),
  /** Un ou plusieurs modèles OpenRouter séparés par des virgules, essayés dans l'ordre (voir openRouterModels). */
  OPENROUTER_MODEL: z.string().default("openai/gpt-4o-mini"),
  OPENROUTER_TRANSCRIPTION_MODEL: z.string().trim().min(1).default("openai/whisper-1"),
  /** Notifications sur le téléphone (Web Push). Les deux clés se génèrent une fois (npx web-push generate-vapid-keys). Vides : désactivées. */
  VAPID_PUBLIC_KEY: z.string().trim().optional().or(z.literal("")),
  VAPID_PRIVATE_KEY: z.string().trim().optional().or(z.literal("")),
  /** Contact transmis aux services de notification (mailto:… ou https://…). Vide : SUPPORT_EMAIL. */
  VAPID_SUBJECT: z.string().trim().optional().or(z.literal("")),
  SMTP_HOST: z.string().optional().or(z.literal("")),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional().or(z.literal("")),
  SMTP_PASSWORD: z.string().optional().or(z.literal("")),
  SMTP_FROM: z.string().email().optional().or(z.literal("")),
  AI_AGENT_NAME: z.string().default("l'assistant Brayano AI"),
  AI_SYSTEM_PROMPT: z
    .string()
    .default(
      "Ton rôle est d'accueillir les visiteurs, répondre à leurs questions générales, et collecter leur nom et leur besoin.",
    ),
}).superRefine((env, ctx) => {
  const provider = resolveDefaultProvider(env);
  if (!provider) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["OPENROUTER_API_KEY"],
      message: "Aucune clé IA : renseignez OPENROUTER_API_KEY (recommandé), GEMINI_API_KEY ou MISTRAL_API_KEY.",
    });
  } else if (provider === "gemini" && !env.GEMINI_API_KEY) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["GEMINI_API_KEY"], message: "GEMINI_API_KEY est requis lorsque LLM_PROVIDER=gemini" });
  } else if (provider === "mistral" && !env.MISTRAL_API_KEY) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["MISTRAL_API_KEY"], message: "MISTRAL_API_KEY est requis lorsque LLM_PROVIDER=mistral" });
  } else if (provider === "openrouter" && !env.OPENROUTER_API_KEY) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OPENROUTER_API_KEY"], message: "OPENROUTER_API_KEY est requis lorsque LLM_PROVIDER=openrouter" });
  }

  if (env.NODE_ENV !== "test" && (!env.MEDIA_SIGNING_SECRET || env.MEDIA_SIGNING_SECRET.length < 16 || env.MEDIA_SIGNING_SECRET === "development-media-secret")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["MEDIA_SIGNING_SECRET"],
      message: "MEDIA_SIGNING_SECRET est obligatoire (une longue valeur aléatoire, 16 caractères minimum, jamais la valeur d'exemple).",
    });
  }
});

export type LlmProvider = "gemini" | "mistral" | "openrouter";

/**
 * Modèles OpenRouter à essayer dans l'ordre : « openai/gpt-4o-mini, google/gemini-2.5-flash-lite » donne deux maillons
 * de la chaîne, chacun avec son propre délai et sa seconde tentative. Doublons et espaces ignorés.
 */
export function openRouterModels(value: string | undefined): string[] {
  const models = (value ?? "").split(",").map((model) => model.trim()).filter(Boolean);
  return models.length ? [...new Set(models)] : ["openai/gpt-4o-mini"];
}

/**
 * Fournisseur principal : celui de LLM_PROVIDER s'il est renseigné ; sinon OpenRouter dès que sa clé existe
 * (fournisseur par défaut, le plus résistant : il donne accès à de nombreux modèles derrière une seule clé),
 * puis Gemini, puis Mistral. Renvoie null si aucune clé n'est configurée.
 */
export function resolveDefaultProvider(keys: {
  LLM_PROVIDER?: LlmProvider | undefined;
  OPENROUTER_API_KEY?: string | undefined;
  GEMINI_API_KEY?: string | undefined;
  MISTRAL_API_KEY?: string | undefined;
}): LlmProvider | null {
  if (keys.LLM_PROVIDER) return keys.LLM_PROVIDER;
  if (keys.OPENROUTER_API_KEY) return "openrouter";
  if (keys.GEMINI_API_KEY) return "gemini";
  if (keys.MISTRAL_API_KEY) return "mistral";
  return null;
}

export type Env = Omit<z.infer<typeof envSchema>, "PRODUCT_IMAGE_DIR" | "CLIENT_MEDIA_DIR" | "LLM_PROVIDER"> & { PRODUCT_IMAGE_DIR: string; CLIENT_MEDIA_DIR: string; LLM_PROVIDER: LlmProvider };

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    console.error("❌ Variables d'environnement invalides :");
    console.error(parsed.error.flatten().fieldErrors);
    process.exit(1);
  }

  return {
    ...parsed.data,
    LLM_PROVIDER: resolveDefaultProvider(parsed.data) ?? "openrouter",
    PRODUCT_IMAGE_DIR: parsed.data.PRODUCT_IMAGE_DIR?.trim() || defaultProductImageDir(parsed.data.WHATSAPP_AUTH_DIR),
    CLIENT_MEDIA_DIR: parsed.data.CLIENT_MEDIA_DIR?.trim() || defaultClientMediaDir(parsed.data.WHATSAPP_AUTH_DIR),
  };
}

export const env = loadEnv();
