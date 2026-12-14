import type { Express, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import type {
  CampaignContact,
  ScheduledFollowupItem,
  SimGatewayStatus,
  VoiceCallDecision,
  VoiceCallRecord,
  VoiceCampaign,
  VoiceDecisionPayload,
  VoiceTurnMessage,
} from '../types/voiceDesk';

interface VoiceStoreData {
  calls: VoiceCallRecord[];
  followups: ScheduledFollowupItem[];
}

interface CampaignStoreData {
  campaigns: VoiceCampaign[];
}

interface SavedVoiceConfig {
  ownerName?: string;
  ownerMobile?: string;
  geminiApiKey?: string;
  elevenLabsApiKey?: string;
  elevenLabsVoiceId?: string;
  sarvamApiKey?: string;
  bolnaApiKey?: string;
  bolnaAgentId?: string;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioFromNumber?: string;
  ownerWebhookUrl?: string;
}

interface SimBridgeClient {
  id: string;
  deviceModel: string;
  signalRssi: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  res: Response;
}

interface CachedAudioClip {
  buffer: Buffer;
  contentType: string;
  expiresAt: number;
}

const DAILY_PERSONAL_SIM_CALL_LIMIT = 25;

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeIndianPhone(rawPhone: string): string {
  const digits = String(rawPhone || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) return digits;
  const justNums = digits.replace(/\D/g, '');
  if (justNums.length === 10) return `+91${justNums}`;
  if (justNums.length === 12 && justNums.startsWith('91')) return `+${justNums}`;
  return `+${justNums}`;
}

/**
 * Wraps raw 24kHz 16-bit mono PCM bytes from Gemini TTS into a standard 44-byte RIFF WAV buffer.
 */
function wrapPcm24kMonoToWav(pcmBuffer: Buffer): Buffer {
  const header = Buffer.alloc(44);
  const dataLen = pcmBuffer.length;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(1, 22); // NumChannels = 1 (Mono)
  header.writeUInt32LE(24000, 24); // SampleRate = 24000 Hz
  header.writeUInt32LE(48000, 28); // ByteRate = 24000 * 1 * 2
  header.writeUInt16LE(2, 32); // BlockAlign = 2
  header.writeUInt16LE(16, 34); // BitsPerSample = 16
  header.write('data', 36);
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function getIstTimeInfo(): { withinHours: boolean; formatted: string; dateKey: string } {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const istDate = new Date(utcMs + 5.5 * 3600 * 1000);
  const hours = istDate.getHours();
  const minutes = String(istDate.getMinutes()).padStart(2, '0');
  const hh = String(hours).padStart(2, '0');
  const dateKey = istDate.toISOString().slice(0, 10);
  const withinHours = hours >= 9 && hours < 21;
  return {
    withinHours,
    formatted: `${hh}:${minutes} IST`,
    dateKey,
  };
}

/**
 * Natural Spoken Hinglish (Devanagari Hindi + English tech terms + conversational pauses)
 * so neural TTS (ElevenLabs / Sarvam / Gemini TTS) pronounces Hindi with 100% authentic Indian cadence.
 */
export function buildExecutiveOpeningHinglish(
  ownerName: string,
  recipientName: string,
  taskTitle: string,
  attemptNumber = 1,
  intervalMinutes = 60
): string {
  const cleanRecipient = recipientName.trim() || 'भाई';
  const cleanOwner = ownerName.trim() || 'Ankit';
  const cleanTask = taskTitle.trim().replace(/\s+/g, ' ').slice(0, 130) || 'pending task';
  const intervalLabel =
    intervalMinutes === 60 ? 'एक घंटे' : `${intervalMinutes} मिनट`;

  if (attemptNumber >= 2) {
    return `अरे हाँ ${cleanRecipient}, ${cleanOwner} के ऑफिस डेस्क से फॉलो-अप कॉल था... यार वो ${cleanTask} — ये वाला काम हो गया क्या? अगर कर लिया है तो बस हाँ बोल दो ताकि लिस्ट में Done कर दूँ, वरना ${intervalLabel} बाद एक बार फिर पूछ लूँगा।`;
  }

  return `अरे हाँ ${cleanRecipient}, ${cleanOwner} के ऑफिस डेस्क से कॉल था... सुनो यार, आज ना — ${cleanTask}... ये एक बार करके अपडेट कन्फर्म कर देना यार। अभी कर लोगे या थोड़ा टाइम लगेगा?`;
}

/**
 * Zero-latency Hinglish intent & decision classifier with natural Devanagari + English spoken replies.
 */
function evaluateOfflineHinglishDecision(
  userUtterance: string,
  ownerName: string,
  recipientName: string,
  taskTitle: string,
  priorTurns: VoiceTurnMessage[],
  intervalMinutes = 60
): VoiceDecisionPayload {
  const raw = userUtterance.trim();
  const lower = raw.toLowerCase();
  const name = recipientName.trim() || 'भाई';
  const intervalLabel = intervalMinutes === 60 ? 'एक घंटे' : `${intervalMinutes} मिनट`;

  // 0. Opt-out / Stop calling check (TRAI compliance)
  if (
    /\b(mat call karo|call mat karo|stop calling|unsubscribe|opt out|do not call|dnd)\b/i.test(
      lower
    ) ||
    /(कॉल मत करो|मत करना)/.test(raw)
  ) {
    return {
      replyHinglish: `अच्छा ठीक है ${name}, मैंने आपका नंबर फॉलो-अप लिस्ट से हटा दिया है और ${ownerName} को बता दिया है।`,
      decision: 'blocked',
      blockerReason: 'Recipient requested to stop automated follow-up calls',
      summaryForOwner: `${name} asked to stop automated calls ("${raw}"). Paused follow-ups.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 1. Transparency check if recipient asks "are you real Ankit or AI?" (ignore product names like "Sahayak AI")
  if (
    /\b(asli ankit|real ankit|are you ai|you are ai|ai bol|ai call|ai hai kya|bot\b|robot|kaun bol|ankit bol rahe|automated call hai)\b/i.test(
      lower
    ) ||
    /(असली अंकित|कौन बोल|अंकित बोल रहे|एआई बोल)/.test(raw)
  ) {
    return {
      replyHinglish: `अरे ${name}, मैं ${ownerName} के ऑफिस का automated voice desk बोल रहा हूँ उनकी आवाज़ में, और जो बोलोगे सीधा उनके लाइव बोर्ड पे अपडेट हो रहा है... अगर खुद ${ownerName} से अभी बात करनी है तो बताओ लाइन पे ले लेता हूँ, वरना बता दो वो काम हो गया क्या?`,
      decision: 'in_progress',
      summaryForOwner: `${name} verified caller identity; clarified automated desk & asked for confirmation.`,
      shouldEndCall: false,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 2. Direct escalation / live transfer to Ankit
  if (
    /\b(ankit se baat|baat karao|connect kar|patch kar|urgent baat|live baat|call transfer)\b/i.test(
      lower
    ) ||
    /(अंकित से बात|बात कराओ|कनेक्ट करो)/.test(raw)
  ) {
    return {
      replyHinglish: `चलो ठीक है ${name}, एक सेकंड रुको... मैं अभी तुरंत ${ownerName} को लाइव लाइन पे कनेक्ट कर रहा हूँ।`,
      decision: 'escalated_to_owner',
      summaryForOwner: `${name} requested direct live conversation with ${ownerName} regarding "${taskTitle}".`,
      shouldEndCall: true,
      shouldTransferToOwner: true,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 3. Question about what to ask/do on Sahayak AI
  if (
    /\b(kya poochna|kya puchna|kaunsa question|kaisa question|kya karna hai)\b/i.test(lower) ||
    /(क्या पूछना|कौन सा सवाल|क्या करना है)/.test(raw)
  ) {
    return {
      replyHinglish: `अरे बहुत सिंपल है यार — उसपे बस कोई भी एक नॉर्मल सवाल पूछ के देख लेना कि जवाब सही आ रहा है या नहीं, और टेस्ट करके बता देना। अभी देख लोगे क्या?`,
      decision: 'in_progress',
      summaryForOwner: `Clarified task details for ${name}.`,
      shouldEndCall: false,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 4. Completed / Confirmed detection
  const hasNegation =
    /\b(nahi|nhi|naa|not yet|abhi nahi|baaki hai|pending hai|nahi hua|nhi hua|nahi kiya|nhi kiya)\b/i.test(
      lower
    ) || /(नहीं|अभी नहीं|बाकी है)/.test(raw);

  const isDone =
    !hasNegation &&
    (/\b(kar liya|kr liya|ho gaya|ho gya|kar diya|kr diya|pooch liya|puch liya|bhej diya|send kar diya|sent|completed|complete ho|done|finish|confirm hai|haan kar liya|test kar liya|upload kar diya|mail kar diya|dal diya|daal diya)\b/i.test(
      lower
    ) ||
      /(कर लिया|पूछ लिया|हो गया|कर दिया|भेज दिया|कंप्लीट|कन्फर्म)/.test(raw));

  const channelMatch = lower.match(
    /\b(whatsapp|mail|email|drive|google drive|portal|slack|telegram|sheet|screenshot)\b/i
  );
  const previousAskedProof = priorTurns.some(
    (t) => t.speaker === 'agent' && /Done कर|कन्फर्म/i.test(t.text)
  );

  if (
    isDone ||
    (!hasNegation && previousAskedProof && (channelMatch || /\b(haan|yes|ji|done)\b/i.test(lower)))
  ) {
    const channel = channelMatch ? channelMatch[1] : 'confirmed on call';
    return {
      replyHinglish: `अरे वाह, बहुत बढ़िया यार ${name}! मैंने ${ownerName} के लाइव बोर्ड पे Done मार्क कर दिया है — अब दोबारा फॉलो-अप कॉल नहीं आएगा। चलो थैंक यू भाई!`,
      decision: 'completed',
      proofChannel: channel,
      summaryForOwner: `CONFIRMED by ${name} ("${raw}"). Follow-up loop completed.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 5. Busy / Meeting / Driving -> Schedule next hourly follow-up automatically
  if (
    /\b(meeting|driving|drive kar|busy|baad mein|baad me|free hokar|call back|callback|traffic)\b/i.test(
      lower
    ) ||
    /(मीटिंग|व्यस्त|बाद में|गाड़ी चला)/.test(raw)
  ) {
    return {
      replyHinglish: `अरे कोई बात नहीं ${name}, अभी आराम से मीटिंग निपटा लो... मैं ${intervalLabel} बाद एक बार फिर कॉल करके पूछ लूँगा। चलो टेक केयर भाई!`,
      decision: 'rescheduled',
      committedEta: `${intervalLabel} baad`,
      summaryForOwner: `${name} is busy ("${raw}"). Queued automatic follow-up in ${intervalLabel}.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 6. Blocked / Stuck
  if (
    /\b(stuck|ruk gaya|ruka hua|otp|password|login|access|file nahi|link nahi|approval|error aa|crash)\b/i.test(
      lower
    ) ||
    /(अटका|ओटीपी|फाइल नहीं|एरर)/.test(raw)
  ) {
    return {
      replyHinglish: `अच्छा समझ गया ${name}... रुको मैं अभी तुरंत ${ownerName} को मैसेज डाल देता हूँ कि ये चीज़ अटकी हुई है, वो देख लेंगे। चलो थैंक यू यार!`,
      decision: 'blocked',
      blockerReason: raw,
      summaryForOwner: `BLOCKED: ${name} reported blocker on "${taskTitle}": "${raw}".`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 7. Not done yet / Still working / Gives ETA -> Keep in Hourly Follow-up Loop!
  const etaRegex =
    /((?:aaj\s+|kal\s+)?(?:shaam\s+|subah\s+|dopahar\s+|raat\s+)?\d{1,2}\s*(?::\d{2})?\s*(?:baje|pm|am)|\d+\s*(?:ghante|hour|hours|min|minute|minutes)\s*(?:mein|me|tak)?|aaj shaam|shaam tak|evening tak|thodi der|aadhe ghante)/i;
  const etaMatch = raw.match(etaRegex);
  if (
    hasNegation ||
    etaMatch ||
    /\b(kar raha|kr raha|kar dunga|kr dunga|kar lunga|poochta|puchta|ho jayega|chal raha|testing chal|abhi karta)\b/i.test(
      lower
    )
  ) {
    const etaText = etaMatch ? etaMatch[0] : `${intervalLabel}`;
    return {
      replyHinglish: `चलो बढ़िया ${name}, आप आराम से एक बार करके देख लो... मैं ठीक ${intervalLabel} बाद वापस कॉल करके कन्फर्म कर लूँगा कि हो गया क्या!`,
      decision: 'eta_committed',
      committedEta: etaText,
      summaryForOwner: `Pending from ${name} ("${raw}"). Auto-followup scheduled in ${intervalLabel}.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 8. Default casual clarifying turn
  return {
    replyHinglish: `अच्छा ${name}, बस एक बार क्लियर बता दो यार — ये वाला काम अभी हो गया है, या मैं ${intervalLabel} बाद वापस कॉल करके चेक करूँ?`,
    decision: 'in_progress',
    summaryForOwner: `Clarifying completion status with ${name} (said: "${raw}").`,
    shouldEndCall: false,
    shouldTransferToOwner: false,
    engineUsed: 'offline-hinglish-rules',
  };
}

export function registerVoiceFollowupRoutes(
  app: Express,
  dataDir: string,
  readTokenControlState: () => any
): void {
  const VOICE_STORE_FILE = path.join(dataDir, 'voice-calls.json');
  const CAMPAIGN_STORE_FILE = path.join(dataDir, 'voice-campaigns.json');
  const VOICE_CONFIG_FILE = path.join(dataDir, 'voice-config.json');
  const RECORDINGS_DIR = path.join(dataDir, 'voice-recordings');

  if (!fs.existsSync(RECORDINGS_DIR)) {
    fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  }

  const simClients = new Map<string, SimBridgeClient>();
  const ttsClipCache = new Map<string, CachedAudioClip>();

  app.use('/api/voice-desk/twilio', (req, _res, next) => {
    if (req.is('application/x-www-form-urlencoded')) {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk.toString();
      });
      req.on('end', () => {
        const params = new URLSearchParams(raw);
        const bodyObj: Record<string, string> = {};
        params.forEach((v, k) => {
          bodyObj[k] = v;
        });
        req.body = bodyObj;
        next();
      });
      return;
    }
    next();
  });

  const loadSavedConfig = (): SavedVoiceConfig => {
    if (fs.existsSync(VOICE_CONFIG_FILE)) {
      try {
        return JSON.parse(fs.readFileSync(VOICE_CONFIG_FILE, 'utf-8'));
      } catch (_e) {}
    }
    return {};
  };

  const saveVoiceConfig = (patch: Partial<SavedVoiceConfig>): SavedVoiceConfig => {
    const current = loadSavedConfig();
    const merged: SavedVoiceConfig = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        (merged as any)[k] = v.trim();
      }
    }
    fs.writeFileSync(VOICE_CONFIG_FILE, JSON.stringify(merged, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    });
    return merged;
  };

  // Unified secret resolver across Request -> Saved Cloud Config -> .env
  const resolveSecrets = (overrides?: Partial<SavedVoiceConfig>) => {
    const saved = loadSavedConfig();
    const envGemini =
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
        ? process.env.GEMINI_API_KEY
        : '';
    return {
      ownerName: overrides?.ownerName?.trim() || saved.ownerName || 'Ankit',
      ownerMobile: overrides?.ownerMobile?.trim() || saved.ownerMobile || '',
      geminiApiKey: overrides?.geminiApiKey?.trim() || saved.geminiApiKey || envGemini || '',
      elevenLabsApiKey:
        overrides?.elevenLabsApiKey?.trim() ||
        saved.elevenLabsApiKey ||
        process.env.ELEVENLABS_API_KEY ||
        '',
      elevenLabsVoiceId:
        overrides?.elevenLabsVoiceId?.trim() ||
        saved.elevenLabsVoiceId ||
        process.env.ELEVENLABS_VOICE_ID ||
        '',
      sarvamApiKey:
        overrides?.sarvamApiKey?.trim() || saved.sarvamApiKey || process.env.SARVAM_API_KEY || '',
      bolnaApiKey:
        overrides?.bolnaApiKey?.trim() || saved.bolnaApiKey || process.env.BOLNA_API_KEY || '',
      bolnaAgentId:
        overrides?.bolnaAgentId?.trim() || saved.bolnaAgentId || process.env.BOLNA_AGENT_ID || '',
      twilioAccountSid:
        overrides?.twilioAccountSid?.trim() ||
        saved.twilioAccountSid ||
        process.env.TWILIO_ACCOUNT_SID ||
        '',
      twilioAuthToken:
        overrides?.twilioAuthToken?.trim() ||
        saved.twilioAuthToken ||
        process.env.TWILIO_AUTH_TOKEN ||
        '',
      twilioFromNumber:
        overrides?.twilioFromNumber?.trim() ||
        saved.twilioFromNumber ||
        process.env.TWILIO_FROM_NUMBER ||
        '',
      ownerWebhookUrl:
        overrides?.ownerWebhookUrl?.trim() ||
        saved.ownerWebhookUrl ||
        process.env.VOICE_OWNER_WEBHOOK_URL ||
        '',
    };
  };

  const loadVoiceStore = (): VoiceStoreData => {
    if (fs.existsSync(VOICE_STORE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(VOICE_STORE_FILE, 'utf-8'));
        return {
          calls: Array.isArray(parsed.calls) ? parsed.calls : [],
          followups: Array.isArray(parsed.followups) ? parsed.followups : [],
        };
      } catch (_err) {}
    }
    return { calls: [], followups: [] };
  };

  const saveVoiceStore = (store: VoiceStoreData) => {
    fs.writeFileSync(VOICE_STORE_FILE, JSON.stringify(store, null, 2), 'utf-8');
  };

  const loadCampaignStore = (): CampaignStoreData => {
    if (fs.existsSync(CAMPAIGN_STORE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(CAMPAIGN_STORE_FILE, 'utf-8'));
        return {
          campaigns: Array.isArray(parsed.campaigns) ? parsed.campaigns : [],
        };
      } catch (_err) {}
    }
    return { campaigns: [] };
  };

  const saveCampaignStore = (store: CampaignStoreData) => {
    fs.writeFileSync(CAMPAIGN_STORE_FILE, JSON.stringify(store, null, 2), 'utf-8');
  };

  const isBoardPausedInTokenControl = (): boolean => {
    const tc = readTokenControlState();
    const projects = Array.isArray(tc?.projects) ? tc.projects : [];
    const boardProj = projects.find(
      (p: any) => p.id === 'my-work-board' || p.id === 'voice-followup-desk'
    );
    return Boolean(boardProj?.paused);
  };

  const getCallsMadeTodayOnSim = (store: VoiceStoreData, dateKey: string): number => {
    return store.calls.filter((c) => {
      if (c.transport !== 'sim7600_gateway') return false;
      const istMs = c.startedAt + 5.5 * 3600 * 1000;
      return new Date(istMs).toISOString().slice(0, 10) === dateKey;
    }).length;
  };

  /**
   * UNIFIED 3-TIER HUMAN NEURAL VOICE SYNTHESIZER (Zero Robotic Browser TTS!)
   * 1) ElevenLabs Cloned Voice (`eleven_multilingual_v2` expressive human timbre)
   * 2) Sarvam AI `bulbul:v3` Native Hinglish Voice
   * 3) Gemini 2.5 Native Audio (`gemini-2.5-flash-preview-tts`, 24kHz WAV) using GEMINI_API_KEY
   */
  const synthesizeHumanHinglishAudio = async (
    text: string,
    overrides?: Partial<SavedVoiceConfig>
  ): Promise<{ buffer: Buffer; contentType: string; provider: string } | null> => {
    if (isBoardPausedInTokenControl()) return null;
    const secrets = resolveSecrets(overrides);
    const cleanText = String(text || '').trim().slice(0, 950);
    if (!cleanText) return null;

    // Tier 1: ElevenLabs Expressive Voice Clone (`eleven_multilingual_v2`)
    if (secrets.elevenLabsApiKey && secrets.elevenLabsVoiceId) {
      try {
        const resp = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(
            secrets.elevenLabsVoiceId
          )}/stream?optimize_streaming_latency=2`,
          {
            method: 'POST',
            headers: {
              'xi-api-key': secrets.elevenLabsApiKey,
              'Content-Type': 'application/json',
              Accept: 'audio/mpeg',
            },
            body: JSON.stringify({
              text: cleanText,
              model_id: 'eleven_multilingual_v2',
              voice_settings: {
                stability: 0.32,
                similarity_boost: 0.9,
                style: 0.45,
                use_speaker_boost: true,
              },
            }),
          }
        );
        if (resp.ok) {
          return {
            buffer: Buffer.from(await resp.arrayBuffer()),
            contentType: 'audio/mpeg',
            provider: 'elevenlabs-cloned-v2',
          };
        }
      } catch (_e) {}
    }

    // Tier 2: Sarvam AI Bulbul Native Indian Hinglish TTS
    if (secrets.sarvamApiKey) {
      try {
        const sResp = await fetch('https://api.sarvam.ai/text-to-speech', {
          method: 'POST',
          headers: {
            'api-subscription-key': secrets.sarvamApiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            inputs: [cleanText.slice(0, 500)],
            target_language_code: 'hi-IN',
            speaker: 'abhilash',
            model: 'bulbul:v3',
            pace: 1.04,
            enable_preprocessing: true,
          }),
        });
        if (sResp.ok) {
          const sData: any = await sResp.json();
          const b64 = sData?.audios?.[0];
          if (b64) {
            return {
              buffer: Buffer.from(b64, 'base64'),
              contentType: 'audio/wav',
              provider: 'sarvam-bulbul-v3',
            };
          }
        }
      } catch (_e) {}
    }

    // Tier 3: Gemini 2.5 Native Audio (`gemini-2.5-flash-preview-tts` — uses existing GEMINI_API_KEY!)
    if (secrets.geminiApiKey) {
      try {
        const gUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(
          secrets.geminiApiKey
        )}`;
        const gResp = await fetch(gUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  {
                    text: `Speak like a warm, relaxed North Indian colleague talking casually on a phone call in natural Hinglish with natural pauses, casual warmth, and zero robotic announcer tone:\n\n${cleanText}`,
                  },
                ],
              },
            ],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: 'Puck',
                  },
                },
              },
            },
          }),
        });
        if (gResp.ok) {
          const gJson: any = await gResp.json();
          const b64Pcm = gJson?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (b64Pcm) {
            const pcmBuf = Buffer.from(b64Pcm, 'base64');
            return {
              buffer: wrapPcm24kMonoToWav(pcmBuf),
              contentType: 'audio/wav',
              provider: 'gemini-2.5-native-audio',
            };
          }
        }
      } catch (_e) {}
    }

    return null;
  };

  const createCachedVoiceClip = async (text: string): Promise<string | null> => {
    const synth = await synthesizeHumanHinglishAudio(text);
    if (!synth) return null;
    const ext = synth.contentType.includes('wav') ? 'wav' : 'mp3';
    const clipId = `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    ttsClipCache.set(clipId, {
      buffer: synth.buffer,
      contentType: synth.contentType,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    return clipId;
  };

  const runDecisionBrain = async (params: {
    ownerName: string;
    recipientName: string;
    taskTitle: string;
    userUtterance: string;
    priorTurns: VoiceTurnMessage[];
    geminiApiKey?: string;
    preferOfflineEco?: boolean;
    intervalMinutes?: number;
  }): Promise<VoiceDecisionPayload> => {
    const {
      ownerName,
      recipientName,
      taskTitle,
      userUtterance,
      priorTurns,
      geminiApiKey = '',
      preferOfflineEco = false,
      intervalMinutes = 60,
    } = params;

    const secrets = resolveSecrets({ geminiApiKey });
    if (!secrets.geminiApiKey || preferOfflineEco || isBoardPausedInTokenControl()) {
      return evaluateOfflineHinglishDecision(
        userUtterance,
        ownerName,
        recipientName,
        taskTitle,
        priorTurns,
        intervalMinutes
      );
    }

    try {
      const ai = new GoogleGenAI({ apiKey: secrets.geminiApiKey });
      const transcriptContext = priorTurns
        .slice(-8)
        .map((t) => `${t.speaker.toUpperCase()}: ${t.text}`)
        .join('\n');
      const intervalLabel = intervalMinutes === 60 ? 'एक घंटे' : `${intervalMinutes} मिनट`;

      const systemInstruction = `You are "${ownerName}'s Office Voice Desk" speaking in ${ownerName}'s cloned voice on a quick, warm, casual Indian phone call.

HOW TO SOUND 100% NATURAL (NOT ROBOTIC):
1. Write Hindi words in DEVANAGARI script and English product/tech words in ENGLISH script (e.g., "अरे वाह भाई, बहुत बढ़िया! मैंने Sahayak AI वाला अपडेट Done मार्क कर दिया है।") — this makes neural TTS pronounce Hindi with 100% native Indian accent and rhythm!
2. Speak like a real friendly Indian colleague ("अरे हाँ भाई...", "चलो बढ़िया यार...", "अच्छा समझ गया..."), using "..." for natural breathing pauses. Keep replies SHORT (1-2 casual sentences, max 28 words). Zero call-center IVR stiffness!
3. TRANSPARENCY: Never lie or claim to be the live human ${ownerName} if asked; say you are ${ownerName}'s automated desk calling in his voice and offer to connect live ${ownerName} immediately.
4. HOURLY LOOP DECISIONS:
   - "completed": Task finished ("haan kar liya", "pooch liya", "done") -> thank warmly, say no more follow-up calls will come, shouldEndCall=true.
   - "eta_committed" or "rescheduled": Not done yet or busy -> warmly say "आराम से कर लो यार, मैं ${intervalLabel} बाद एक बार फिर चेक कर लूँगा", shouldEndCall=true.
   - "blocked": Stuck/OTP/error -> reassure ${ownerName} is getting a message right now, shouldEndCall=true.
   - "escalated_to_owner": Wants to speak to ${ownerName} live -> shouldTransferToOwner=true, shouldEndCall=true.

Return STRICT JSON:
{
  "replyHinglish": "string (Devanagari Hindi + English tech words)",
  "decision": "in_progress | completed | eta_committed | blocked | rescheduled | escalated_to_owner",
  "summaryForOwner": "string",
  "committedEta": "string",
  "blockerReason": "string",
  "proofChannel": "string",
  "shouldEndCall": boolean,
  "shouldTransferToOwner": boolean
}`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: `TASK: "${taskTitle}"\nRECIPIENT: "${recipientName}"\nHISTORY:\n${transcriptContext}\nSAID NOW: "${userUtterance}"`,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          temperature: 0.35,
        },
      });

      const parsed = JSON.parse(response.text || '{}');
      const validDecisions: VoiceCallDecision[] = [
        'in_progress',
        'completed',
        'eta_committed',
        'blocked',
        'rescheduled',
        'escalated_to_owner',
      ];
      const safeDecision: VoiceCallDecision = validDecisions.includes(parsed.decision)
        ? parsed.decision
        : 'in_progress';

      return {
        replyHinglish:
          String(parsed.replyHinglish || '').trim() ||
          `चलो ठीक है ${recipientName}, मैंने नोट कर लिया यार।`,
        decision: safeDecision,
        summaryForOwner:
          String(parsed.summaryForOwner || '').trim() || `Status updated by ${recipientName}.`,
        committedEta: parsed.committedEta ? String(parsed.committedEta) : undefined,
        blockerReason: parsed.blockerReason ? String(parsed.blockerReason) : undefined,
        proofChannel: parsed.proofChannel ? String(parsed.proofChannel) : undefined,
        shouldEndCall: Boolean(parsed.shouldEndCall),
        shouldTransferToOwner: Boolean(parsed.shouldTransferToOwner),
        engineUsed: 'gemini-2.5-flash',
      };
    } catch (_err) {
      return evaluateOfflineHinglishDecision(
        userUtterance,
        ownerName,
        recipientName,
        taskTitle,
        priorTurns,
        intervalMinutes
      );
    }
  };

  const applyDecisionToCampaignContact = (
    campaignId: string,
    contactId: string,
    userUtterance: string,
    decisionPayload: VoiceDecisionPayload
  ): VoiceCampaign | null => {
    const store = loadCampaignStore();
    const camp = store.campaigns.find((c) => c.id === campaignId);
    if (!camp) return null;
    const contact = camp.contacts.find((ct) => ct.id === contactId);
    if (!contact) return null;

    contact.lastReply = userUtterance;
    contact.summaryNote = decisionPayload.summaryForOwner;

    if (decisionPayload.decision === 'completed') {
      contact.status = 'confirmed';
      contact.confirmedAt = Date.now();
      contact.nextFollowupAt = undefined;
    } else if (
      decisionPayload.blockerReason === 'Recipient requested to stop automated follow-up calls'
    ) {
      contact.status = 'opted_out';
      contact.nextFollowupAt = undefined;
    } else if (
      decisionPayload.decision === 'blocked' ||
      decisionPayload.decision === 'escalated_to_owner'
    ) {
      contact.status = 'blocked';
      contact.nextFollowupAt = undefined;
    } else {
      if (contact.attempts >= camp.maxAttempts) {
        contact.status = 'max_attempts_reached';
        contact.nextFollowupAt = undefined;
      } else {
        contact.status = 'followup_scheduled';
        contact.nextFollowupAt = Date.now() + camp.intervalMinutes * 60 * 1000;
      }
    }

    const allSettled = camp.contacts.every(
      (ct) =>
        ct.status === 'confirmed' ||
        ct.status === 'opted_out' ||
        ct.status === 'max_attempts_reached'
    );
    if (allSettled) camp.status = 'completed';
    camp.updatedAt = Date.now();
    saveCampaignStore(store);
    return camp;
  };

  const dispatchCloudCallForContact = async (
    camp: VoiceCampaign,
    contact: CampaignContact,
    overrides?: Partial<SavedVoiceConfig> & { publicBaseUrl?: string }
  ): Promise<{ dispatched: boolean; mode: string; note?: string }> => {
    const secrets = resolveSecrets(overrides);
    const formattedPhone = normalizeIndianPhone(contact.phone);
    contact.attempts += 1;
    contact.lastCalledAt = Date.now();

    const openingHinglish = buildExecutiveOpeningHinglish(
      camp.ownerName,
      contact.name,
      camp.taskTitle,
      contact.attempts,
      camp.intervalMinutes
    );

    if (
      (camp.cloudProvider === 'auto' || camp.cloudProvider === 'bolna_india') &&
      secrets.bolnaApiKey &&
      secrets.bolnaAgentId
    ) {
      try {
        const resp = await fetch('https://api.bolna.dev/call', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secrets.bolnaApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            agent_id: secrets.bolnaAgentId,
            recipient_phone_number: formattedPhone,
            user_data: {
              campaign_id: camp.id,
              contact_id: contact.id,
              owner_name: camp.ownerName,
              recipient_name: contact.name,
              task_title: camp.taskTitle,
              attempt_number: contact.attempts,
              opening_hinglish: openingHinglish,
            },
          }),
        });
        if (resp.ok) {
          contact.status = 'followup_scheduled';
          contact.nextFollowupAt = Date.now() + camp.intervalMinutes * 60 * 1000;
          contact.summaryNote = `Round ${contact.attempts} dialed via Bolna (+91). Next check in ${camp.intervalMinutes}m unless confirmed.`;
          return { dispatched: true, mode: 'bolna_india' };
        }
      } catch (_e) {}
    }

    const appBaseUrl = String(
      overrides?.publicBaseUrl || process.env.APP_URL || 'http://65.20.71.124:8083'
    ).replace(/\/$/, '');

    if (
      (camp.cloudProvider === 'auto' || camp.cloudProvider === 'twilio_cloud') &&
      secrets.twilioAccountSid &&
      secrets.twilioAuthToken &&
      secrets.twilioFromNumber
    ) {
      try {
        const twimlUrl = `${appBaseUrl}/api/voice-desk/twilio/twiml?campaignId=${encodeURIComponent(
          camp.id
        )}&contactId=${encodeURIComponent(contact.id)}&attempt=${contact.attempts}`;
        const form = new URLSearchParams();
        form.set('To', formattedPhone);
        form.set('From', secrets.twilioFromNumber);
        form.set('Url', twimlUrl);

        const authHeader = Buffer.from(
          `${secrets.twilioAccountSid}:${secrets.twilioAuthToken}`
        ).toString('base64');
        const resp = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
            secrets.twilioAccountSid
          )}/Calls.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${authHeader}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form.toString(),
          }
        );
        if (resp.ok) {
          contact.status = 'followup_scheduled';
          contact.nextFollowupAt = Date.now() + camp.intervalMinutes * 60 * 1000;
          contact.summaryNote = `Round ${contact.attempts} dialed via Twilio Cloud (${secrets.twilioFromNumber}). Next check in ${camp.intervalMinutes}m if unconfirmed.`;
          return { dispatched: true, mode: 'twilio_cloud' };
        } else {
          const errJson: any = await resp.json().catch(() => ({}));
          contact.status = 'followup_scheduled';
          contact.nextFollowupAt = Date.now() + camp.intervalMinutes * 60 * 1000;
          contact.summaryNote = `Twilio notice: ${errJson?.message || resp.statusText}`;
          return { dispatched: false, mode: 'twilio_error', note: errJson?.message };
        }
      } catch (_e) {}
    }

    contact.status = 'followup_scheduled';
    contact.nextFollowupAt = Date.now() + camp.intervalMinutes * 60 * 1000;
    contact.summaryNote = `Round ${contact.attempts} active ("हो गया क्या?"). Auto-followup every ${camp.intervalMinutes}m until confirmed.`;
    return { dispatched: true, mode: 'cloud_simulator' };
  };

  // 24x7 Cloud Hourly Scheduler
  const schedulerInterval = setInterval(async () => {
    try {
      if (isBoardPausedInTokenControl()) return;
      const ist = getIstTimeInfo();
      if (!ist.withinHours) return;

      const store = loadCampaignStore();
      let changed = false;
      const now = Date.now();

      for (const camp of store.campaigns) {
        if (camp.status !== 'active') continue;
        for (const contact of camp.contacts) {
          if (
            contact.status === 'confirmed' ||
            contact.status === 'opted_out' ||
            contact.status === 'blocked'
          ) {
            continue;
          }
          if (contact.attempts >= camp.maxAttempts) {
            if (contact.status !== 'max_attempts_reached') {
              contact.status = 'max_attempts_reached';
              changed = true;
            }
            continue;
          }
          const isDue =
            contact.status === 'queued' ||
            (contact.status === 'followup_scheduled' &&
              typeof contact.nextFollowupAt === 'number' &&
              contact.nextFollowupAt <= now);

          if (isDue) {
            await dispatchCloudCallForContact(camp, contact);
            camp.updatedAt = Date.now();
            changed = true;
          }
        }
      }

      if (changed) saveCampaignStore(store);
    } catch (err) {
      console.error('Campaign hourly scheduler error:', err);
    }
  }, 60_000);
  schedulerInterval.unref?.();

  // 1. Unified Status Endpoint
  app.get('/api/voice-desk/status', (_req: Request, res: Response) => {
    const store = loadVoiceStore();
    const campStore = loadCampaignStore();
    const secrets = resolveSecrets();
    const ist = getIstTimeInfo();
    const activeClient = Array.from(simClients.values())[0];

    const simStatus: SimGatewayStatus = {
      connected: Boolean(activeClient),
      deviceModel: activeClient?.deviceModel,
      signalRssi: activeClient?.signalRssi,
      lastHeartbeatAt: activeClient?.lastHeartbeatAt,
      callsToday: getCallsMadeTodayOnSim(store, ist.dateKey),
      dailyCallLimit: DAILY_PERSONAL_SIM_CALL_LIMIT,
      withinCallingHoursIst: ist.withinHours,
      currentIstTime: ist.formatted,
    };

    res.json({
      pausedByTokenControl: isBoardPausedInTokenControl(),
      hasServerGeminiKey: Boolean(secrets.geminiApiKey),
      hasServerElevenLabsKey: Boolean(secrets.elevenLabsApiKey),
      hasServerSarvamKey: Boolean(secrets.sarvamApiKey),
      hasServerBolnaKey: Boolean(secrets.bolnaApiKey && secrets.bolnaAgentId),
      hasServerTwilioKey: Boolean(secrets.twilioAccountSid && secrets.twilioAuthToken),
      defaultVoiceId: secrets.elevenLabsVoiceId || '',
      simGateway: simStatus,
      campaigns: campStore.campaigns.slice(0, 20),
      recentCalls: store.calls.slice(0, 25),
      scheduledFollowups: store.followups.slice(0, 25),
    });
  });

  // 1b. Save All 3 Engines' Credentials Directly to Vultr Cloud Server (`data/voice-config.json`)
  app.post('/api/voice-desk/save-config', (req: Request, res: Response) => {
    try {
      saveVoiceConfig(req.body || {});
      const secrets = resolveSecrets();
      return res.json({
        ok: true,
        connectedEngines: {
          voiceCloneOrNeuralTts: Boolean(
            (secrets.elevenLabsApiKey && secrets.elevenLabsVoiceId) ||
              secrets.sarvamApiKey ||
              secrets.geminiApiKey
          ),
          geminiHinglishBrain: Boolean(secrets.geminiApiKey),
          cloudTelecomCarrier: Boolean(
            (secrets.bolnaApiKey && secrets.bolnaAgentId) ||
              (secrets.twilioAccountSid && secrets.twilioAuthToken)
          ),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to save cloud config' });
    }
  });

  // 1c. Upload Ankit's Real Recorded Opening Voice Clip (100% Real Human Audio for Round 1!)
  app.post('/api/voice-desk/upload-task-voice', (req: Request, res: Response) => {
    try {
      const { audioBase64 = '', mimeType = 'audio/webm' } = req.body || {};
      const rawBase64 = String(audioBase64).replace(/^data:[^;]+;base64,/, '');
      if (rawBase64.length < 500) {
        return res.status(400).json({ error: 'Voice clip too short' });
      }
      const ext = String(mimeType).includes('wav')
        ? 'wav'
        : String(mimeType).includes('mp4') || String(mimeType).includes('mpeg')
          ? 'mp3'
          : 'webm';
      const clipId = `realvoice_${Date.now()}.${ext}`;
      fs.writeFileSync(path.join(RECORDINGS_DIR, clipId), Buffer.from(rawBase64, 'base64'));
      return res.json({ ok: true, clipId });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to save task voice recording' });
    }
  });

  // Multi-Person Campaign Endpoints
  app.get('/api/voice-desk/campaigns', (_req: Request, res: Response) => {
    res.json({ campaigns: loadCampaignStore().campaigns });
  });

  app.post('/api/voice-desk/campaigns', async (req: Request, res: Response) => {
    try {
      if (isBoardPausedInTokenControl()) {
        return res.status(423).json({ error: 'Paused in data/token-control.json' });
      }

      const {
        taskTitle = '',
        ownerName = 'Ankit',
        boardObjectId = '',
        intervalMinutes = 60,
        maxAttempts = 6,
        cloudProvider = 'auto',
        customOpeningClipId = '',
        contacts = [],
        bolnaApiKey = '',
        bolnaAgentId = '',
        twilioAccountSid = '',
        twilioAuthToken = '',
        twilioFromNumber = '',
        publicBaseUrl = '',
      } = req.body || {};

      if (!String(taskTitle).trim()) {
        return res.status(400).json({ error: 'Enter the task/test instruction first.' });
      }
      if (!Array.isArray(contacts) || contacts.length === 0) {
        return res.status(400).json({ error: 'Add at least 1 person (Name & Phone) to call.' });
      }

      const cleanContacts: CampaignContact[] = contacts
        .map((c: any, idx: number) => ({
          id: `ct_${Date.now()}_${idx}`,
          name: String(c.name || `Person ${idx + 1}`).trim(),
          phone: normalizeIndianPhone(String(c.phone || '')),
          status: 'queued' as const,
          attempts: 0,
        }))
        .filter((c) => c.phone.length >= 10);

      if (cleanContacts.length === 0) {
        return res.status(400).json({ error: 'No valid 10-digit phone numbers found.' });
      }

      const campaign: VoiceCampaign = {
        id: `camp_${Date.now()}`,
        taskTitle: String(taskTitle).trim(),
        ownerName: String(ownerName || 'Ankit').trim(),
        boardObjectId: boardObjectId ? String(boardObjectId) : undefined,
        intervalMinutes: Math.max(5, Number(intervalMinutes) || 60),
        maxAttempts: Math.max(1, Math.min(12, Number(maxAttempts) || 6)),
        status: 'active',
        cloudProvider,
        customOpeningClipId: customOpeningClipId ? String(customOpeningClipId) : undefined,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        contacts: cleanContacts,
      };

      for (const ct of campaign.contacts) {
        await dispatchCloudCallForContact(campaign, ct, {
          bolnaApiKey,
          bolnaAgentId,
          twilioAccountSid,
          twilioAuthToken,
          twilioFromNumber,
          publicBaseUrl,
        });
      }

      const store = loadCampaignStore();
      store.campaigns = [campaign, ...store.campaigns].slice(0, 30);
      saveCampaignStore(store);

      return res.json({ ok: true, campaign, campaigns: store.campaigns });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to create campaign' });
    }
  });

  app.post('/api/voice-desk/campaigns/:id/run-followup-round', async (req: Request, res: Response) => {
    try {
      const store = loadCampaignStore();
      const camp = store.campaigns.find((c) => c.id === req.params.id);
      if (!camp) return res.status(404).json({ error: 'Campaign not found' });

      let dialedCount = 0;
      for (const ct of camp.contacts) {
        if (
          ct.status === 'confirmed' ||
          ct.status === 'opted_out' ||
          ct.status === 'max_attempts_reached'
        ) {
          continue;
        }
        if (ct.attempts >= camp.maxAttempts) {
          ct.status = 'max_attempts_reached';
          continue;
        }
        await dispatchCloudCallForContact(camp, ct, req.body || {});
        dialedCount += 1;
      }

      camp.updatedAt = Date.now();
      saveCampaignStore(store);
      return res.json({ ok: true, dialedCount, campaign: camp, campaigns: store.campaigns });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to trigger follow-up round' });
    }
  });

  app.post(
    '/api/voice-desk/campaigns/:id/contact/:contactId/reply',
    async (req: Request, res: Response) => {
      try {
        const store = loadCampaignStore();
        const camp = store.campaigns.find((c) => c.id === req.params.id);
        if (!camp) return res.status(404).json({ error: 'Campaign not found' });
        const contact = camp.contacts.find((ct) => ct.id === req.params.contactId);
        if (!contact) return res.status(404).json({ error: 'Contact not found' });

        const { userUtterance = '', geminiApiKey = '', preferOfflineEco = false } = req.body || {};
        const openingText = buildExecutiveOpeningHinglish(
          camp.ownerName,
          contact.name,
          camp.taskTitle,
          Math.max(1, contact.attempts),
          camp.intervalMinutes
        );

        const decisionPayload = await runDecisionBrain({
          ownerName: camp.ownerName,
          recipientName: contact.name,
          taskTitle: camp.taskTitle,
          userUtterance: String(userUtterance),
          priorTurns: [
            {
              id: 't0',
              speaker: 'agent',
              text: openingText,
              timestamp: Date.now() - 3000,
            },
          ],
          geminiApiKey,
          preferOfflineEco,
          intervalMinutes: camp.intervalMinutes,
        });

        const updatedCamp = applyDecisionToCampaignContact(
          camp.id,
          contact.id,
          String(userUtterance),
          decisionPayload
        );
        const latestStore = loadCampaignStore();

        return res.json({
          ok: true,
          openingHinglish: openingText,
          decisionPayload,
          campaign: updatedCamp,
          campaigns: latestStore.campaigns,
        });
      } catch (err: any) {
        return res.status(500).json({ error: err?.message || 'Failed to process contact reply' });
      }
    }
  );

  app.post('/api/voice-desk/campaigns/:id/toggle', (req: Request, res: Response) => {
    const store = loadCampaignStore();
    const camp = store.campaigns.find((c) => c.id === req.params.id);
    if (!camp) return res.status(404).json({ error: 'Campaign not found' });

    if (req.body?.action === 'delete') {
      store.campaigns = store.campaigns.filter((c) => c.id !== camp.id);
    } else {
      camp.status = camp.status === 'paused' ? 'active' : 'paused';
      camp.updatedAt = Date.now();
    }
    saveCampaignStore(store);
    return res.json({ ok: true, campaigns: store.campaigns });
  });

  // Twilio OTP Caller ID Registration & TwiML Audio/Gather Webhooks
  app.post('/api/voice-desk/twilio/verify-caller-id', async (req: Request, res: Response) => {
    try {
      const secrets = resolveSecrets(req.body || {});
      if (!secrets.twilioAccountSid || !secrets.twilioAuthToken) {
        return res.status(400).json({
          error: 'Enter your Twilio Account SID and Auth Token first to request the OTP call.',
        });
      }

      const normalized = normalizeIndianPhone(req.body?.phoneNumber || secrets.ownerMobile);
      if (normalized.length < 10) {
        return res.status(400).json({ error: 'Enter your 10-digit mobile number (+91...)' });
      }

      const form = new URLSearchParams();
      form.set('PhoneNumber', normalized);
      form.set('FriendlyName', String(req.body?.friendlyName || `${secrets.ownerName} Desk`).slice(0, 60));

      const authHeader = Buffer.from(
        `${secrets.twilioAccountSid}:${secrets.twilioAuthToken}`
      ).toString('base64');
      const resp = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(
          secrets.twilioAccountSid
        )}/OutgoingCallerIds.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${authHeader}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        }
      );

      const data: any = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return res.status(resp.status).json({
          error: data?.message || 'Twilio OTP verification call request failed.',
        });
      }

      return res.json({
        ok: true,
        phoneNumber: normalized,
        validationCode: data.validation_code,
        callSid: data.call_sid,
        note: 'Twilio aapke phone par abhi call kar raha hai! Call utha kar yeh 6-digit OTP keypad par dabayein.',
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to initiate OTP Caller ID check' });
    }
  });

  app.get('/api/voice-desk/twilio/audio/:clipFile', (req: Request, res: Response) => {
    const fileParam = path.basename(req.params.clipFile);

    // Check permanent real-voice recordings first
    const diskPath = path.join(RECORDINGS_DIR, fileParam);
    if (fs.existsSync(diskPath)) {
      const cType = fileParam.endsWith('.wav')
        ? 'audio/wav'
        : fileParam.endsWith('.mp3')
          ? 'audio/mpeg'
          : 'audio/webm';
      res.setHeader('Content-Type', cType);
      res.sendFile(diskPath);
      return;
    }

    const clip = ttsClipCache.get(fileParam);
    if (!clip || clip.expiresAt < Date.now()) {
      ttsClipCache.delete(fileParam);
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', clip.contentType);
    res.send(clip.buffer);
  });

  app.all('/api/voice-desk/twilio/twiml', async (req: Request, res: Response) => {
    const campaignId = String(req.query.campaignId || '');
    const contactId = String(req.query.contactId || '');
    const attempt = Number(req.query.attempt || 1);

    const store = loadCampaignStore();
    const camp = store.campaigns.find((c) => c.id === campaignId);
    const contact = camp?.contacts.find((ct) => ct.id === contactId);

    const baseUrl = String(process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(
      /\/$/,
      ''
    );

    let speakNode = '';
    // If Ankit recorded his own REAL human voice for Round 1, play his 100% real voice!
    if (attempt <= 1 && camp?.customOpeningClipId) {
      speakNode = `<Play>${escapeXml(
        `${baseUrl}/api/voice-desk/twilio/audio/${camp.customOpeningClipId}`
      )}</Play>`;
    } else {
      const opening = buildExecutiveOpeningHinglish(
        camp?.ownerName || 'Ankit',
        contact?.name || 'भाई',
        camp?.taskTitle || 'assigned task',
        attempt,
        camp?.intervalMinutes || 60
      );
      const clipId = await createCachedVoiceClip(opening);
      speakNode = clipId
        ? `<Play>${escapeXml(`${baseUrl}/api/voice-desk/twilio/audio/${clipId}`)}</Play>`
        : `<Say language="hi-IN">${escapeXml(opening)}</Say>`;
    }

    const gatherAction = `${baseUrl}/api/voice-desk/twilio/gather?campaignId=${encodeURIComponent(
      campaignId
    )}&contactId=${encodeURIComponent(contactId)}`;

    res.setHeader('Content-Type', 'text/xml');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="hi-IN" speechTimeout="auto" action="${escapeXml(gatherAction)}" method="POST">
    ${speakNode}
  </Gather>
</Response>`);
  });

  app.post('/api/voice-desk/twilio/gather', async (req: Request, res: Response) => {
    const campaignId = String(req.query.campaignId || '');
    const contactId = String(req.query.contactId || '');
    const speechResult = String(req.body?.SpeechResult || '').trim();

    const store = loadCampaignStore();
    const camp = store.campaigns.find((c) => c.id === campaignId);
    const contact = camp?.contacts.find((ct) => ct.id === contactId);

    const decisionPayload = await runDecisionBrain({
      ownerName: camp?.ownerName || 'Ankit',
      recipientName: contact?.name || 'भाई',
      taskTitle: camp?.taskTitle || 'assigned task',
      userUtterance: speechResult || 'abhi nahi hua',
      priorTurns: [],
      intervalMinutes: camp?.intervalMinutes || 60,
    });

    if (camp && contact) {
      applyDecisionToCampaignContact(camp.id, contact.id, speechResult, decisionPayload);
    }

    const baseUrl = String(process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(
      /\/$/,
      ''
    );
    const clipId = await createCachedVoiceClip(decisionPayload.replyHinglish);
    const replyNode = clipId
      ? `<Play>${escapeXml(`${baseUrl}/api/voice-desk/twilio/audio/${clipId}`)}</Play>`
      : `<Say language="hi-IN">${escapeXml(decisionPayload.replyHinglish)}</Say>`;

    if (decisionPayload.shouldEndCall) {
      res.setHeader('Content-Type', 'text/xml');
      res.send(`<?xml version="1.0" encoding="UTF-8"?><Response>${replyNode}<Hangup/></Response>`);
      return;
    }

    const gatherAction = `${baseUrl}/api/voice-desk/twilio/gather?campaignId=${encodeURIComponent(
      campaignId
    )}&contactId=${encodeURIComponent(contactId)}`;
    res.setHeader('Content-Type', 'text/xml');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="hi-IN" speechTimeout="auto" action="${escapeXml(gatherAction)}" method="POST">
    ${replyNode}
  </Gather>
</Response>`);
  });

  app.post('/api/voice-desk/bolna/webhook', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const campaignId =
        body?.user_data?.campaign_id || body?.context_details?.recipient_data?.campaign_id;
      const contactId =
        body?.user_data?.contact_id || body?.context_details?.recipient_data?.contact_id;
      const transcriptText = String(body?.transcript || body?.summary || '').trim();

      if (campaignId && contactId && transcriptText) {
        const store = loadCampaignStore();
        const camp = store.campaigns.find((c) => c.id === campaignId);
        const contact = camp?.contacts.find((ct) => ct.id === contactId);
        if (camp && contact) {
          const decisionPayload = await runDecisionBrain({
            ownerName: camp.ownerName,
            recipientName: contact.name,
            taskTitle: camp.taskTitle,
            userUtterance: transcriptText,
            priorTurns: [],
            intervalMinutes: camp.intervalMinutes,
          });
          applyDecisionToCampaignContact(camp.id, contact.id, transcriptText, decisionPayload);
        }
      }
      res.json({ ok: true });
    } catch (_e) {
      res.status(200).json({ ok: true });
    }
  });

  app.post('/api/voice-desk/opening', (req: Request, res: Response) => {
    const {
      ownerName = 'Ankit',
      recipientName = 'Rahul',
      taskTitle = 'Pending Task',
      attemptNumber = 1,
      intervalMinutes = 60,
    } = req.body || {};
    res.json({
      openingHinglish: buildExecutiveOpeningHinglish(
        ownerName,
        recipientName,
        taskTitle,
        Number(attemptNumber) || 1,
        Number(intervalMinutes) || 60
      ),
    });
  });

  app.post('/api/voice-desk/polish-command', async (req: Request, res: Response) => {
    try {
      const { rawDictation = '', ownerName = 'Ankit', geminiApiKey = '' } = req.body || {};
      const raw = String(rawDictation || '').trim();
      if (!raw) {
        return res.status(400).json({ error: 'Speak or type your rough task instruction first.' });
      }

      const secrets = resolveSecrets({ geminiApiKey });
      if (secrets.geminiApiKey && !isBoardPausedInTokenControl()) {
        try {
          const ai = new GoogleGenAI({ apiKey: secrets.geminiApiKey });
          const resp = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: `RAW SPOKEN COMMAND FROM ${ownerName}: "${raw}"`,
            config: {
              systemInstruction: `Convert the speaker's raw, hesitant Hindi/Hinglish dictation into:
1. "cleanTask": A short, natural Devanagari + English Hinglish task phrase (e.g. "Sahayak AI पे अपने Child Secure product पे कोई भी एक सवाल पूछ के अपडेट करना"). Strip stutters, fillers ("kya naam se", "just a minute", "basically"), and phone numbers.
2. "smoothCallScript": A warm, casual North Indian phone call opening from "${ownerName}'s desk" in Devanagari + English Hinglish with "..." micro-pauses.
Return STRICT JSON: { "cleanTask": "...", "smoothCallScript": "..." }`,
              responseMimeType: 'application/json',
              temperature: 0.25,
            },
          });
          const parsed = JSON.parse(resp.text || '{}');
          if (parsed.cleanTask) {
            return res.json({
              cleanTask: String(parsed.cleanTask).trim(),
              smoothCallScript: String(parsed.smoothCallScript || '').trim(),
            });
          }
        } catch (_e) {}
      }

      const cleaned = raw
        .replace(
          /(क्या नाम से|जस्ट अ मिनट|बेसिकली|वो चीज थोड़ा सा आप देख लेना|नंबर मैं आपको बताता हूं.*$|बाकी ये मैं नंबर बता रहा हूं.*$|ये थोड़ा जो मैं हकला के बोल रहा हूं.*$|kya naam se|just a minute|basically|matlab woh)/gi,
          ' '
        )
        .replace(/\b(\d{10})\b/g, '')
        .replace(/\s+/g, ' ')
        .trim();

      const cleanTask =
        /सहायक|sahayak/i.test(cleaned) && /चाइल्ड|child/i.test(cleaned)
          ? 'Sahayak AI पे अपने Child Secure product पे कोई भी एक सवाल पूछ के अपडेट करना'
          : cleaned || raw;

      const smoothCallScript = buildExecutiveOpeningHinglish(ownerName, 'भाई', cleanTask, 1, 60);
      return res.json({ cleanTask, smoothCallScript });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to polish command' });
    }
  });

  app.post('/api/voice-desk/turn', async (req: Request, res: Response) => {
    const {
      ownerName = 'Ankit',
      recipientName = 'भाई',
      taskTitle = 'Task Follow-Up',
      userUtterance = '',
      priorTurns = [],
      geminiApiKey = '',
      preferOfflineEco = false,
      intervalMinutes = 60,
    } = req.body || {};

    if (!String(userUtterance).trim()) {
      return res.status(400).json({ error: 'Empty user utterance' });
    }
    if (isBoardPausedInTokenControl()) {
      return res.status(423).json({ error: 'Paused in data/token-control.json' });
    }

    const payload = await runDecisionBrain({
      ownerName: String(ownerName),
      recipientName: String(recipientName),
      taskTitle: String(taskTitle),
      userUtterance: String(userUtterance),
      priorTurns: Array.isArray(priorTurns) ? priorTurns : [],
      geminiApiKey: String(geminiApiKey || ''),
      preferOfflineEco: Boolean(preferOfflineEco),
      intervalMinutes: Number(intervalMinutes) || 60,
    });

    return res.json(payload);
  });

  // Unified Neural Human Voice TTS Endpoint (ElevenLabs Clone -> Sarvam Bulbul -> Gemini 2.5 Native Audio WAV)
  app.post('/api/voice-desk/tts', async (req: Request, res: Response) => {
    try {
      const {
        text = '',
        elevenLabsApiKey = '',
        voiceId = '',
        sarvamApiKey = '',
        geminiApiKey = '',
      } = req.body || {};

      const synth = await synthesizeHumanHinglishAudio(String(text), {
        elevenLabsApiKey,
        elevenLabsVoiceId: voiceId,
        sarvamApiKey,
        geminiApiKey,
      });

      if (!synth) {
        return res.status(400).json({
          error:
            'Add ElevenLabs Cloned Voice, Sarvam Key, or Gemini API Key in Tab 3 for human neural voice.',
        });
      }

      res.setHeader('Content-Type', synth.contentType);
      res.setHeader('X-Voice-Provider', synth.provider);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(synth.buffer);
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'TTS request failed' });
    }
  });

  // Instant Voice Clone Creation Proxy
  app.post('/api/voice-desk/clone-voice', async (req: Request, res: Response) => {
    try {
      const {
        voiceName = 'Ankit Real Hinglish Voice',
        audioBase64 = '',
        mimeType = 'audio/webm',
        elevenLabsApiKey = '',
      } = req.body || {};

      const secrets = resolveSecrets({ elevenLabsApiKey });
      if (!secrets.elevenLabsApiKey) {
        return res.status(400).json({ error: 'Provide your ElevenLabs API Key first.' });
      }
      if (!audioBase64 || String(audioBase64).length < 1000) {
        return res.status(400).json({ error: 'Recorded voice sample is too short.' });
      }

      const rawBase64 = String(audioBase64).replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(rawBase64, 'base64');
      const ext = String(mimeType).includes('mp4')
        ? 'm4a'
        : String(mimeType).includes('wav')
          ? 'wav'
          : 'webm';

      const formData = new FormData();
      formData.append('name', String(voiceName).slice(0, 60));
      formData.append(
        'description',
        'Natural North Indian Hinglish conversational voice for automated follow-up calls'
      );
      formData.append('files', new Blob([buffer], { type: mimeType }), `hinglish_sample.${ext}`);

      const cloneResp = await fetch('https://api.elevenlabs.io/v1/voices/add', {
        method: 'POST',
        headers: { 'xi-api-key': secrets.elevenLabsApiKey },
        body: formData,
      });

      const cloneData: any = await cloneResp.json();
      if (!cloneResp.ok) {
        return res.status(cloneResp.status).json({
          error: cloneData?.detail?.message || JSON.stringify(cloneData).slice(0, 220),
        });
      }

      saveVoiceConfig({
        elevenLabsApiKey: secrets.elevenLabsApiKey,
        elevenLabsVoiceId: cloneData.voice_id,
      });

      return res.json({ voiceId: cloneData.voice_id, name: voiceName });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Voice clone upload failed' });
    }
  });

  app.post('/api/voice-desk/complete-call', async (req: Request, res: Response) => {
    try {
      const { record, ownerWebhookUrl = '' } = req.body || {};
      if (!record || !record.callId) {
        return res.status(400).json({ error: 'Invalid call record' });
      }

      const store = loadVoiceStore();
      store.calls = [record as VoiceCallRecord, ...store.calls].slice(0, 100);
      saveVoiceStore(store);

      const secrets = resolveSecrets({ ownerWebhookUrl });
      if (secrets.ownerWebhookUrl && /^https?:\/\//i.test(secrets.ownerWebhookUrl)) {
        fetch(secrets.ownerWebhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: 'MY-WORK-BOARD Voice Desk', ...record }),
        }).catch(() => {});
      }

      return res.json({
        ok: true,
        recentCalls: store.calls.slice(0, 25),
        scheduledFollowups: store.followups.slice(0, 25),
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to save call log' });
    }
  });
}
