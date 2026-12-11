export type WhatsAppConnectionStatus = "DISCONNECTED" | "QR_PENDING" | "CONNECTED";

/** Photo ou document envoyé par un contact. `data` est absent si le fichier est trop gros ou n'a pas pu être téléchargé. */
export interface IncomingMedia {
  kind: "image" | "document";
  mimeType: string;
  fileName?: string;
  data?: Buffer;
  caption?: string;
}

export interface IncomingWhatsAppMessage {
  externalId: string;
  fromJid: string;
  text: string;
  timestamp: Date;
  audio?: {
    data: Buffer;
    mimeType: string;
  };
  media?: IncomingMedia;
  /** Vrai si ce message vient du bouton d'une publicité Facebook/Instagram « Cliquer pour WhatsApp » (identifiant ctwaClid présent). */
  startedFromAd?: boolean;
  /** Identifiant WhatsApp du message auquel le client répond directement (« swipe to reply »), s'il y en a un. */
  quotedMessageId?: string;
}

/** Message envoyé par un humain depuis le téléphone du numéro connecté (pas par l'application). */
export interface HumanOutgoingMessage {
  externalId: string;
  toJid: string;
  text: string | null;
  timestamp: Date;
}

/**
 * Pourquoi un numéro n'est plus connecté :
 * - logged_out : déconnecté depuis le téléphone (Appareils connectés) ou session invalidée par WhatsApp
 * - connection_lost : connexion coupée (réseau, serveur), reconnexion automatique en cours
 * - manual : déconnexion demandée volontairement
 */
export type ConnectionLossReason = "logged_out" | "connection_lost" | "manual";

export interface ConnectionUpdatePayload {
  status: WhatsAppConnectionStatus;
  phoneNumber?: string;
  reason?: ConnectionLossReason;
  /** Explication lisible de la fermeture, avec le code WhatsApp (ex. « Session ouverte ailleurs (code 440) »). */
  detail?: string;
}

/**
 * Contrat stable entre le reste de l'application et la couche WhatsApp.
 * Aucune autre partie du code ne doit importer "baileys" directement —
 * seul BaileysWhatsAppProvider a le droit de le faire. Cela permet de
 * remplacer cette implémentation par OfficialWhatsAppProvider (API Meta)
 * sans toucher au reste de l'application.
 */
export interface WhatsAppProvider {
  connect(): Promise<void>;
  connectWithPairingCode?(phoneNumber: string): Promise<string>;
  disconnect(): Promise<void>;
  getStatus(): WhatsAppConnectionStatus;
  getQRCode(): string | null; // data URL (image/png en base64), ou null si non disponible
  getPairingCode?(): string | null;
  sendMessage(jid: string, text: string): Promise<void>;
  /** Affiche « en train d'écrire… » pendant le délai de réponse ; best-effort, jamais bloquant. */
  sendTypingIndicator?(jid: string): Promise<void>;
  /** Retire « en train d'écrire… » quand l'agent renonce à répondre après l'avoir affiché ; best-effort. */
  stopTypingIndicator?(jid: string): Promise<void>;
  /** Marque des messages reçus comme lus (coches bleues) avant d'y répondre : un humain lit, puis écrit. Best-effort. */
  markAsRead?(jid: string, messageIds: string[]): Promise<void>;
  /** Renvoie l'identifiant WhatsApp du message envoyé (permet de retrouver plus tard à quel produit cette photo correspond). */
  sendImage(jid: string, imageUrl: string, caption?: string): Promise<string>;
  sendLocation(jid: string, latitude: number, longitude: number, label?: string): Promise<void>;
  /** Envoie un fichier (reçu PDF…), affiché comme un document joint avec son nom. */
  sendDocument?(jid: string, data: Buffer, fileName: string, mimeType: string, caption?: string): Promise<void>;
  /** Envoie une note vocale (OGG/Opus mono), affichée comme un vocal enregistré au micro. */
  sendVoiceNote?(jid: string, audio: Buffer, seconds: number): Promise<void>;
  /**
   * Publie un statut WhatsApp (photo + légende, ou texte sur fond coloré), montré aux contacts de `audience`
   * (identifiants WhatsApp). Le numéro de la boutique voit aussi son propre statut.
   */
  postStatus?(content: WhatsAppStatusContent, audience: string[]): Promise<string>;
  /** Affiche « en train d'enregistrer… » pendant la préparation d'un vocal ; best-effort, jamais bloquant. */
  sendRecordingIndicator?(jid: string): Promise<void>;
  onMessage(handler: (message: IncomingWhatsAppMessage) => void): void;
  /** Un humain écrit à un prospect depuis le téléphone : l'IA doit se mettre en pause. */
  onHumanMessage?(handler: (message: HumanOutgoingMessage) => void): void;
  /** Message écrit dans la discussion « Moi » du téléphone de l'entreprise (le propriétaire s'écrit à lui-même). */
  onSelfMessage?(handler: (message: IncomingWhatsAppMessage) => void): void;
  /** Numéro (JID @s.whatsapp.net) derrière un identifiant masqué « @lid », si WhatsApp l'a déjà fait connaître ; null sinon. */
  phoneJidForLid?(jid: string): Promise<string | null>;
  onConnectionUpdate(handler: (update: ConnectionUpdatePayload) => void): void;
}

/** Contenu d'un statut WhatsApp : une photo avec légende, ou un texte seul sur fond coloré. */
export interface WhatsAppStatusContent {
  text: string;
  imageUrl?: string | null | undefined;
  backgroundColor?: string | undefined;
}
