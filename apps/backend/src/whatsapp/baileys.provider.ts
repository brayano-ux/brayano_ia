import { loadImageForSending } from "./public-image.js";
import { Boom } from "@hapi/boom";
import fs from "node:fs";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateMessageID,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { describeCloseCode } from "./disconnect-reasons.js";
import { BotSentIds, extractHumanOutgoing, isOwnChat } from "./outgoing-detection.js";
import { startedFromAdClick } from "./ad-referral.js";
import { extractQuotedMessageId } from "./quoted-reply.js";
import type {
  ConnectionLossReason,
  ConnectionUpdatePayload,
  HumanOutgoingMessage,
  IncomingWhatsAppMessage,
  WhatsAppConnectionStatus,
  WhatsAppProvider,
  WhatsAppStatusContent,
} from "./whatsapp.types.js";

/** Au-delà, un fichier reçu n'est pas enregistré (photos WhatsApp : moins de 1 Mo ; documents : quelques Mo). */
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
/** Temps pendant lequel le numéro reste « en ligne » après sa dernière lecture ou frappe (voir appearOnlineBriefly). */
const PRESENCE_ONLINE_MS = 20_000;

/**
 * Télécharge un fichier reçu en s'arrêtant dès que la limite est dépassée : la taille annoncée par l'expéditeur
 * n'est qu'une indication, elle ne doit jamais décider de ce que le serveur charge en mémoire.
 */
async function downloadCapped(download: () => Promise<unknown>, maxBytes: number): Promise<Buffer> {
  const result = await download();
  if (Buffer.isBuffer(result)) {
    if (result.length > maxBytes) throw new Error("Fichier trop volumineux.");
    return result;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of result as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      (result as { destroy?: () => void }).destroy?.();
      throw new Error("Fichier trop volumineux.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const logger = pino({ level: "silent" }); // Baileys est très verbeux ; on garde nos propres logs applicatifs

/**
 * Backoff exponentiel plafonné à 1 min, avec un peu d'aléatoire : une perte de réseau ponctuelle se
 * reconnecte vite, mais une série de coupures rapprochées espace de plus en plus les tentatives au lieu
 * de marteler WhatsApp en boucle serrée — un rythme de reconnexion en rafale est un signal que les
 * systèmes anti-automatisation de WhatsApp surveillent.
 */
export function computeReconnectDelayMs(attempt: number): number {
  const base = Math.min(60_000, 2_000 * 2 ** attempt);
  return base + Math.random() * 0.3 * base;
}

export class BaileysWhatsAppProvider implements WhatsAppProvider {
  private socket: WASocket | null = null;
  private status: WhatsAppConnectionStatus = "DISCONNECTED";
  private qrDataUrl: string | null = null;
  private pairingCode: string | null = null;
  private pairingCodeRequested = false;
  private presenceOnline = false;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private pairingSocketReady = false;
  private pairingReadyResolve: (() => void) | null = null;
  private pairingReadyReject: ((error: Error) => void) | null = null;

  private messageHandlers: Array<(message: IncomingWhatsAppMessage) => void> = [];
  private humanMessageHandlers: Array<(message: HumanOutgoingMessage) => void> = [];
  private selfMessageHandlers: Array<(message: IncomingWhatsAppMessage) => void> = [];
  /** Identifiants des messages envoyés par l'application : tout autre message sortant vient d'un humain. */
  private readonly botSentIds = new BotSentIds();
  private connectionHandlers: Array<(update: ConnectionUpdatePayload) => void> = [];
  /** Reconnexions d'affilée depuis la dernière connexion réussie : sert à espacer les tentatives (voir reconnectDelayMs). */
  private reconnectAttempts = 0;

  constructor(
    private readonly authDir: string,
    /** Injectable pour les tests (évite de vraiment attendre le backoff) ; vaut computeReconnectDelayMs en production. */
    private readonly reconnectDelayMs: (attempt: number) => number = computeReconnectDelayMs,
  ) {}

  async connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const { version } = await fetchLatestBaileysVersion();

    this.presenceOnline = false;
    this.clearPresenceTimer();
    this.socket = makeWASocket({
      auth: state,
      version,
      logger,
      printQRInTerminal: false,
      // Un vrai client WhatsApp Web ne passe pas "en ligne" instantanément à chaque reconnexion, et nous
      // n'avons pas besoin de tout l'historique des messages (nos conversations vivent déjà dans notre
      // base) : ces deux réglages réduisent le comportement qui distingue le plus un bot d'un usage normal.
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    this.socket.ev.on("creds.update", saveCreds);

    this.socket.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.pairingSocketReady = true;
        this.resolvePairingSocketReady();
        if (!this.pairingCodeRequested) {
          this.qrDataUrl = await QRCode.toDataURL(qr);
          this.setStatus("QR_PENDING");
        }
      }

      if (connection === "open") {
        this.reconnectAttempts = 0;
        this.rejectPairingSocketReady(new Error("Ce numéro WhatsApp est déjà connecté."));
        this.qrDataUrl = null;
        this.pairingCode = null;
        this.pairingCodeRequested = false;
        const phoneNumber = this.socket?.user?.id?.split(":")[0];
        this.setStatus("CONNECTED", phoneNumber);
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output
          ?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        this.pairingSocketReady = false;
        this.rejectPairingSocketReady(new Error("WhatsApp a fermé la connexion avant de préparer le code."));
        this.qrDataUrl = null;
        this.pairingCode = null;
        this.pairingCodeRequested = false;
        this.setStatus("DISCONNECTED", undefined, shouldReconnect ? "connection_lost" : "logged_out", describeCloseCode(statusCode));

        if (shouldReconnect) {
          const delayMs = this.reconnectDelayMs(this.reconnectAttempts);
          this.reconnectAttempts += 1;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          await this.connect();
        } else {
          // WhatsApp a invalidé les identifiants persistés (déconnexion depuis
          // le téléphone). Un prochain clic sur la connexion par QR code doit générer un
          // nouveau QR au lieu de recharger cette session invalide.
          this.reconnectAttempts = 0;
          fs.rmSync(this.authDir, { recursive: true, force: true });
          fs.mkdirSync(this.authDir, { recursive: true });
        }
      }
    });

    this.socket.ev.on("messages.upsert", async ({ messages }) => {
      for (const msg of messages) {
        if (msg.key.fromMe) {
          // Discussion « Moi » : le propriétaire écrit à son agent. Nos propres réponses (botSentIds) sont ignorées.
          if (msg.message && msg.key.id && !this.botSentIds.has(msg.key.id) && isOwnChat(msg.key, this.socket?.user)) {
            const self = await this.extractSelfMessage(msg);
            if (self) for (const handler of this.selfMessageHandlers) handler(self);
            continue;
          }
          const human = extractHumanOutgoing(msg, this.botSentIds);
          if (human) {
            for (const handler of this.humanMessageHandlers) handler(human);
          }
          continue;
        }
        if (!msg.message) continue;

        const remoteJid = msg.key.remoteJidAlt ?? msg.key.remoteJid;
        // On ignore les statuts WhatsApp (stories) et les groupes : le MVP
        // ne gère que les conversations 1:1 (Phase 0). Les groupes pourront
        // être supportés explicitement plus tard.
        if (
          !remoteJid ||
          remoteJid === "status@broadcast" ||
          remoteJid.endsWith("@g.us")
        ) {
          continue;
        }

        // Les messages éphémères/vue unique enveloppent le vrai contenu ;
        // on le déroule avant d'essayer d'en extraire le texte.
        const unwrapped =
          msg.message.ephemeralMessage?.message ??
          msg.message.viewOnceMessage?.message ??
          msg.message.viewOnceMessageV2?.message ??
          msg.message;

        let text =
          unwrapped.conversation ??
          unwrapped.extendedTextMessage?.text ??
          null;

        const audioMessage = unwrapped.audioMessage;
        let audio: IncomingWhatsAppMessage["audio"];
        if (!text && audioMessage) {
          try {
            const declared = Number(audioMessage.fileLength ?? 0);
            if (!declared || declared > MAX_AUDIO_BYTES) throw new Error("Audio trop volumineux ou sans taille annoncée.");
            const media = await downloadCapped(
              () => downloadMediaMessage(msg, "stream", {}, { logger, reuploadRequest: this.socket!.updateMediaMessage }),
              MAX_AUDIO_BYTES,
            );
            audio = {
              data: media,
              mimeType: audioMessage.mimetype || "audio/ogg",
            };
            text = "[Audio à transcrire]";
          } catch (error) {
            console.error("❌ Impossible de télécharger l'audio WhatsApp :", error);
            continue;
          }
        }

        let media: IncomingWhatsAppMessage["media"];
        const imageMessage = unwrapped.imageMessage;
        const documentMessage = unwrapped.documentMessage ?? unwrapped.documentWithCaptionMessage?.message?.documentMessage;
        if (!text && (imageMessage || documentMessage)) {
          const isImage = Boolean(imageMessage);
          const info = (imageMessage ?? documentMessage)!;
          const caption = info.caption?.trim() || undefined;
          const fileName = documentMessage?.fileName?.trim() || undefined;
          const mimeType = info.mimetype || (isImage ? "image/jpeg" : "application/octet-stream");
          media = { kind: isImage ? "image" : "document", mimeType, ...(fileName ? { fileName } : {}), ...(caption ? { caption } : {}) };
          const declaredBytes = Number(info.fileLength ?? 0);
          if (declaredBytes > 0 && declaredBytes <= MAX_MEDIA_BYTES) {
            try {
              media.data = await downloadCapped(
                () => downloadMediaMessage(msg, "stream", {}, { logger, reuploadRequest: this.socket!.updateMediaMessage }),
                MAX_MEDIA_BYTES,
              );
            } catch (error) {
              console.error("❌ Impossible de télécharger le fichier reçu sur WhatsApp :", error);
            }
          }
          text = caption ?? (isImage ? "[Photo reçue]" : `[Document reçu${fileName ? ` : ${fileName}` : ""}]`);
        }

        // Les autres types (vidéo, position, contact...) restent ignorés.
        if (!text || !msg.key.id) continue;

        const startedFromAd = startedFromAdClick(unwrapped);
        const quotedMessageId = extractQuotedMessageId(unwrapped);

        const incoming: IncomingWhatsAppMessage = {
          externalId: msg.key.id,
          fromJid: remoteJid,
          text,
          timestamp: new Date(Number(msg.messageTimestamp) * 1000),
          ...(audio ? { audio } : {}),
          ...(media ? { media } : {}),
          ...(startedFromAd ? { startedFromAd: true } : {}),
          ...(quotedMessageId ? { quotedMessageId } : {}),
        };

        for (const handler of this.messageHandlers) {
          handler(incoming);
        }
      }
    });
  }

  async connectWithPairingCode(phoneNumber: string): Promise<string> {
    if (this.status === "CONNECTED") {
      throw new Error("Ce numéro WhatsApp est déjà connecté.");
    }

    this.pairingCodeRequested = true;
    if (!this.socket) {
      await this.connect();
    }

    if (!this.socket) {
      this.pairingCodeRequested = false;
      throw new Error("La connexion WhatsApp n'a pas pu être initialisée.");
    }

    try {
      if (!this.pairingSocketReady) {
        await this.waitForPairingSocketReady();
      }

      const code = await this.socket.requestPairingCode(phoneNumber);
      this.qrDataUrl = null;
      this.pairingCode = code;
      this.setStatus("QR_PENDING");
      return code;
    } catch (error) {
      this.pairingCodeRequested = false;
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.clearPresenceTimer();
    this.presenceOnline = false;
    try {
      await socket?.logout();
    } catch (error) {
      // logout() envoie d'abord une requête à WhatsApp avant de fermer le socket : si cette requête échoue
      // (réseau, serveur WhatsApp indisponible...), le socket reste ouvert et continue de recevoir des messages
      // en arrière-plan malgré la déconnexion affichée dans le tableau de bord. On force sa fermeture.
      console.error("❌ Déconnexion WhatsApp (logout) échouée, fermeture forcée du socket :", error instanceof Error ? error.message : error);
      socket?.end(new Boom("Déconnexion manuelle", { statusCode: DisconnectReason.loggedOut }));
    }
    this.setStatus("DISCONNECTED", undefined, "manual");
  }

  getStatus(): WhatsAppConnectionStatus {
    return this.status;
  }

  getQRCode(): string | null {
    return this.qrDataUrl;
  }

  getPairingCode(): string | null {
    return this.pairingCode;
  }

  private waitForPairingSocketReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.rejectPairingSocketReady(new Error("WhatsApp n'a pas préparé le code à temps. Réessayez."));
      }, 20000);

      this.pairingReadyResolve = () => {
        clearTimeout(timeout);
        this.pairingReadyResolve = null;
        this.pairingReadyReject = null;
        resolve();
      };
      this.pairingReadyReject = (error) => {
        clearTimeout(timeout);
        this.pairingReadyResolve = null;
        this.pairingReadyReject = null;
        reject(error);
      };
    });
  }

  private resolvePairingSocketReady(): void {
    this.pairingReadyResolve?.();
  }

  private rejectPairingSocketReady(error: Error): void {
    this.pairingReadyReject?.(error);
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    if (!this.socket) {
      throw new Error("Le socket WhatsApp n'est pas connecté.");
    }
    const messageId = generateMessageID();
    this.botSentIds.add(messageId);
    await this.socket.sendMessage(jid, { text }, { messageId });
  }

  /**
   * Affiche « en train d'écrire… » pendant le délai de réponse configuré : une réponse qui apparaît sans
   * ce signal, après un silence exact, est un des indices les plus visibles d'un envoi automatisé.
   * Best-effort : une erreur ici ne doit jamais empêcher l'envoi du message qui suit.
   */
  async sendTypingIndicator(jid: string): Promise<void> {
    if (!this.socket) return;
    await this.appearOnlineBriefly();
    await this.socket.sendPresenceUpdate("composing", jid).catch(() => undefined);
  }

  async stopTypingIndicator(jid: string): Promise<void> {
    if (!this.socket) return;
    await this.socket.sendPresenceUpdate("paused", jid).catch(() => undefined);
  }

  /**
   * « En ligne » seulement le temps de lire et d'écrire, comme une personne qui ouvre WhatsApp pour répondre :
   * WhatsApp n'affiche pas « en train d'écrire… » au client quand le numéro qui écrit est hors ligne (le socket se
   * connecte sans se déclarer en ligne, voir markOnlineOnConnect). Le numéro repasse hors ligne après un moment
   * sans activité, pour ne jamais rester « en ligne » en permanence (signe d'automate).
   */
  private async appearOnlineBriefly(): Promise<void> {
    if (!this.socket) return;
    if (!this.presenceOnline) {
      this.presenceOnline = true;
      await this.socket.sendPresenceUpdate("available").catch(() => undefined);
    }
    this.clearPresenceTimer();
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.presenceOnline = false;
      void this.socket?.sendPresenceUpdate("unavailable").catch(() => undefined);
    }, PRESENCE_ONLINE_MS);
    this.presenceTimer.unref?.();
  }

  private clearPresenceTimer(): void {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
  }

  /**
   * Coches bleues sur les messages du client avant de lui répondre. Une réponse à un message resté « non lu » est
   * un des signes les plus simples d'un automate. Best-effort : une erreur ici n'empêche jamais la réponse.
   */
  async markAsRead(jid: string, messageIds: string[]): Promise<void> {
    if (!this.socket || !messageIds.length) return;
    await this.appearOnlineBriefly();
    await this.socket.readMessages(messageIds.map((id) => ({ remoteJid: jid, id, fromMe: false }))).catch(() => undefined);
  }

  async sendImage(jid: string, imageUrl: string, caption?: string): Promise<string> {
    if (!this.socket) {
      throw new Error("Le socket WhatsApp n'est pas connecté.");
    }

    // Baileys ne reçoit jamais l'adresse : on télécharge l'image nous-mêmes, de façon sécurisée, puis on lui passe les octets.
    const image = await loadImageForSending(imageUrl);
    const payload: Record<string, unknown> = {
      image: image.data,
      mimetype: image.mimeType,
    };

    const normalizedCaption = caption?.trim();
    if (normalizedCaption) {
      payload.caption = normalizedCaption;
    }

    const messageId = generateMessageID();
    this.botSentIds.add(messageId);
    await this.socket.sendMessage(jid, payload as any, { messageId });
    return messageId;
  }

  async sendLocation(jid: string, latitude: number, longitude: number, label?: string): Promise<void> {
    if (!this.socket) {
      throw new Error("Le socket WhatsApp n'est pas connecté.");
    }

    const payload: Record<string, unknown> = {
      location: { degreesLatitude: latitude, degreesLongitude: longitude },
    };
    const normalizedLabel = label?.trim();
    if (normalizedLabel) {
      (payload.location as Record<string, unknown>).name = normalizedLabel;
    }

    const messageId = generateMessageID();
    this.botSentIds.add(messageId);
    await this.socket.sendMessage(jid, payload as any, { messageId });
  }

  async sendDocument(jid: string, data: Buffer, fileName: string, mimeType: string, caption?: string): Promise<void> {
    if (!this.socket) {
      throw new Error("Le socket WhatsApp n'est pas connecté.");
    }
    const messageId = generateMessageID();
    this.botSentIds.add(messageId);
    const payload: Record<string, unknown> = { document: data, mimetype: mimeType, fileName };
    if (caption?.trim()) payload.caption = caption.trim();
    await this.socket.sendMessage(jid, payload as any, { messageId });
  }

  async postStatus(content: WhatsAppStatusContent, audience: string[]): Promise<string> {
    if (!this.socket) {
      throw new Error("Le socket WhatsApp n'est pas connecté.");
    }
    // Le statut est chiffré pour chaque contact de la liste ; on y ajoute le numéro lui-même pour qu'il le voie aussi.
    const own = this.socket.user?.id ? jidNormalizedUser(this.socket.user.id) : null;
    const statusJidList = [...new Set([...audience, ...(own ? [own] : [])])];
    const messageId = generateMessageID();
    this.botSentIds.add(messageId);
    if (content.imageUrl) {
      const image = await loadImageForSending(content.imageUrl);
      const payload: Record<string, unknown> = { image: image.data, mimetype: image.mimeType };
      if (content.text.trim()) payload.caption = content.text.trim();
      await this.socket.sendMessage("status@broadcast", payload as any, { messageId, statusJidList } as any);
      return messageId;
    }
    await this.socket.sendMessage("status@broadcast", { text: content.text.trim() } as any, {
      messageId,
      statusJidList,
      backgroundColor: content.backgroundColor ?? "#128C7E",
      font: 1,
    } as any);
    return messageId;
  }

  async sendVoiceNote(jid: string, audio: Buffer, seconds: number): Promise<void> {
    if (!this.socket) {
      throw new Error("Le socket WhatsApp n'est pas connecté.");
    }
    const messageId = generateMessageID();
    this.botSentIds.add(messageId);
    // ptt : « push to talk », la bulle de note vocale (et non un fichier audio joint).
    const payload: Record<string, unknown> = { audio, mimetype: "audio/ogg; codecs=opus", ptt: true, seconds };
    await this.socket.sendMessage(jid, payload as any, { messageId });
  }

  async sendRecordingIndicator(jid: string): Promise<void> {
    if (!this.socket) return;
    await this.appearOnlineBriefly();
    await this.socket.sendPresenceUpdate("recording", jid).catch(() => undefined);
  }

  onMessage(handler: (message: IncomingWhatsAppMessage) => void): void {
    this.messageHandlers.push(handler);
  }

  onHumanMessage(handler: (message: HumanOutgoingMessage) => void): void {
    this.humanMessageHandlers.push(handler);
  }

  async phoneJidForLid(jid: string): Promise<string | null> {
    if (!jid.endsWith("@lid") || !this.socket) return null;
    try {
      const phoneJid = await this.socket.signalRepository.lidMapping.getPNForLID(jid);
      return phoneJid?.endsWith("@s.whatsapp.net") ? phoneJid : null;
    } catch {
      return null;
    }
  }

  onSelfMessage(handler: (message: IncomingWhatsAppMessage) => void): void {
    this.selfMessageHandlers.push(handler);
  }

  /** Texte ou vocal écrit dans la discussion « Moi ». Les réponses partent vers le numéro de l'entreprise lui-même. */
  private async extractSelfMessage(msg: Parameters<typeof downloadMediaMessage>[0]): Promise<IncomingWhatsAppMessage | null> {
    if (!this.selfMessageHandlers.length || !msg.message || !msg.key.id) return null;
    const content = msg.message.ephemeralMessage?.message ?? msg.message;
    const ownNumber = this.socket?.user?.id?.split(":")[0]?.split("@")[0];
    if (!ownNumber) return null;
    const base = { externalId: msg.key.id, fromJid: `${ownNumber}@s.whatsapp.net`, timestamp: new Date(Number(msg.messageTimestamp) * 1000) };
    const text = content.conversation ?? content.extendedTextMessage?.text ?? null;
    if (text?.trim()) return { ...base, text };
    const audioMessage = content.audioMessage;
    if (!audioMessage) return null;
    try {
      const declared = Number(audioMessage.fileLength ?? 0);
      if (!declared || declared > MAX_AUDIO_BYTES) return null;
      const data = await downloadCapped(
        () => downloadMediaMessage(msg, "stream", {}, { logger, reuploadRequest: this.socket!.updateMediaMessage }),
        MAX_AUDIO_BYTES,
      );
      return { ...base, text: "[Audio à transcrire]", audio: { data, mimeType: audioMessage.mimetype || "audio/ogg" } };
    } catch (error) {
      console.error("❌ Impossible de télécharger le vocal de la discussion « Moi » :", error);
      return null;
    }
  }

  onConnectionUpdate(handler: (update: ConnectionUpdatePayload) => void): void {
    this.connectionHandlers.push(handler);
  }

  private setStatus(status: WhatsAppConnectionStatus, phoneNumber?: string, reason?: ConnectionLossReason, detail?: string): void {
    this.status = status;
    const update: ConnectionUpdatePayload = { status };
    if (phoneNumber !== undefined) update.phoneNumber = phoneNumber;
    if (reason !== undefined) update.reason = reason;
    if (detail !== undefined) update.detail = detail;
    for (const handler of this.connectionHandlers) {
      handler(update);
    }
  }
}
