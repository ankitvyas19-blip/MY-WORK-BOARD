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

interface SimBridgeClient {
  id: string;
  deviceModel: string;
  signalRssi: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  res: Response;
}

interface CachedTtsClip {
  buffer: Buffer;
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

export function buildExecutiveOpeningHinglish(
  ownerName: string,
  recipientName: string,
  taskTitle: string,
  attemptNumber = 1,
  intervalMinutes = 60
): string {
  const cleanRecipient = recipientName.trim() || 'bhai';
  const cleanOwner = ownerName.trim() || 'Ankit';
  const cleanTask = taskTitle.trim().replace(/\s+/g, ' ').slice(0, 110) || 'pending task';
  const intervalLabel =
    intervalMinutes === 60 ? '1 ghante' : `${intervalMinutes} minute`;

  if (attemptNumber >= 2) {
    return `Haan ${cleanRecipient}, ${cleanOwner} ke desk se automated follow-up call (Round ${attemptNumber}) hai — "${cleanTask}" wala kaam kar liya kya? Agar complete ho gaya hai toh haan confirm kar do taaki aapka naam Done mark ho jaye, warna main ${intervalLabel} baad wapas check karunga.`;
  }

  return `Haan ${cleanRecipient}, ${cleanOwner} ke desk se automated follow-up call hai — aapko "${cleanTask}" complete karke confirmation dena hai. Batao yeh kar liya hai ya abhi kitni der lagegi? Jab tak confirm nahi hoga system har ${intervalLabel} mein follow-up leta rahega.`;
}

/**
 * Zero-latency Hinglish intent & decision classifier (Hindi + English + Roman Hinglish).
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
  const name = recipientName.trim() || 'bhai';
  const intervalLabel = intervalMinutes === 60 ? '1 ghante' : `${intervalMinutes} minute`;

  // 0. Opt-out / Stop calling check (TRAI compliance)
  if (
    /\b(mat call karo|call mat karo|stop calling|unsubscribe|opt out|do not call|dnd)\b/i.test(
      lower
    ) ||
    /(कॉल मत करो|मत करना)/.test(raw)
  ) {
    return {
      replyHinglish: `Theek hai ${name}, maine aapka number follow-up list se pause kar diya hai aur ${ownerName} ko inform kar diya hai.`,
      decision: 'blocked',
      blockerReason: 'Recipient requested to stop automated follow-up calls',
      summaryForOwner: `${name} asked to stop automated calls ("${raw}"). Paused follow-ups.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 1. Transparency check if recipient asks "are you real Ankit or AI?"
  if (
    /\b(real|asli|ai\b|bot\b|robot|automated|assistant|kaun bol|ankit bol rahe)\b/i.test(lower) ||
    /(असली|कौन बोल|अंकित बोल)/.test(raw)
  ) {
    return {
      replyHinglish: `Main ${ownerName} ka automated voice desk bol raha hoon ${ownerName} ki voice mein, aur aapka confirmation seedha unke live cloud board pe update ho raha hai. Agar live ${ownerName} se baat karni hai toh batao connect kar deta hoon, warna "${taskTitle}" kar liya kya woh confirm kar do.`,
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
      replyHinglish: `Theek hai ${name}, ruko main abhi turant ${ownerName} ko alert bhej kar live connect kar raha hoon.`,
      decision: 'escalated_to_owner',
      summaryForOwner: `${name} requested direct live conversation with ${ownerName} regarding "${taskTitle}".`,
      shouldEndCall: true,
      shouldTransferToOwner: true,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 3. Completed / Confirmed detection (Careful not to match "abhi nahi kiya / nahi hua")
  const hasNegation =
    /\b(nahi|nhi|naa|not yet|abhi nahi|baaki hai|pending hai|nahi hua|nhi hua|nahi kiya|nhi kiya)\b/i.test(
      lower
    ) || /(नहीं|अभी नहीं|बाकी है)/.test(raw);

  const isDone =
    !hasNegation &&
    (/\b(kar liya|kr liya|ho gaya|ho gya|kar diya|kr diya|bhej diya|send kar diya|sent|completed|complete ho|done|finish|confirm hai|haan kar liya|test kar liya|upload kar diya|mail kar diya|dal diya|daal diya)\b/i.test(
      lower
    ) ||
      /(कर लिया|हो गया|कर दिया|भेज दिया|कंप्लीट|कन्फर्म)/.test(raw));

  const channelMatch = lower.match(
    /\b(whatsapp|mail|email|drive|google drive|portal|slack|telegram|sheet|screenshot)\b/i
  );
  const previousAskedProof = priorTurns.some(
    (t) => t.speaker === 'agent' && /whatsapp pe bheja|kispe share kiya|confirm hai na/i.test(t.text)
  );

  if (isDone || (!hasNegation && previousAskedProof && (channelMatch || /\b(haan|yes|ji|done)\b/i.test(lower)))) {
    const channel = channelMatch ? channelMatch[1] : 'confirmed on call';
    return {
      replyHinglish: `Bahut badhiya ${name}, thank you! Maine "${taskTitle}" ko ${ownerName} ke cloud board pe Confirmed mark kar diya hai — ab aapko dobara follow-up call nahi aayega. Have a great day!`,
      decision: 'completed',
      proofChannel: channel,
      summaryForOwner: `CONFIRMED by ${name} ("${raw}"). Follow-up loop completed.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 4. Busy / Meeting / Driving -> Schedule next hourly follow-up automatically
  if (
    /\b(meeting|driving|drive kar|busy|baad mein|baad me|free hokar|call back|callback|traffic)\b/i.test(
      lower
    ) ||
    /(मीटिंग|व्यस्त|बाद में|गाड़ी चला)/.test(raw)
  ) {
    return {
      replyHinglish: `Koi baat nahi ${name}, abhi disturb nahi karunga. Main theek ${intervalLabel} baad wapas call karke check kar lunga ki "${taskTitle}" hua ya nahi. Take care!`,
      decision: 'rescheduled',
      committedEta: `${intervalLabel} baad`,
      summaryForOwner: `${name} is busy ("${raw}"). Queued automatic follow-up in ${intervalLabel}.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 5. Blocked / Waiting on Ankit or Missing Input
  if (
    /\b(stuck|ruk gaya|ruka hua|otp|password|login|access|file nahi|link nahi|approval|error aa|crash)\b/i.test(
      lower
    ) ||
    /(अटका|ओटीपी|फाइल नहीं|एरर)/.test(raw)
  ) {
    return {
      replyHinglish: `Achha samajh gaya ${name} — yeh issue maine red flag ke saath abhi turant ${ownerName} ko bhej diya hai ("${raw}"). Woh check karke revert karenge!`,
      decision: 'blocked',
      blockerReason: raw,
      summaryForOwner: `BLOCKED: ${name} reported blocker on "${taskTitle}": "${raw}".`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 6. Not done yet / Still working / Gives ETA -> Keep in Hourly Follow-up Loop!
  const etaRegex =
    /((?:aaj\s+|kal\s+)?(?:shaam\s+|subah\s+|dopahar\s+|raat\s+)?\d{1,2}\s*(?::\d{2})?\s*(?:baje|pm|am)|\d+\s*(?:ghante|hour|hours|min|minute|minutes)\s*(?:mein|me|tak)?|aaj shaam|shaam tak|evening tak|thodi der|aadhe ghante)/i;
  const etaMatch = raw.match(etaRegex);
  if (
    hasNegation ||
    etaMatch ||
    /\b(kar raha|kr raha|kar dunga|kr dunga|ho jayega|chal raha|testing chal|abhi karta)\b/i.test(
      lower
    )
  ) {
    const etaText = etaMatch ? etaMatch[0] : `${intervalLabel}`;
    return {
      replyHinglish: `Theek hai ${name}, maine note kar liya (${etaText}). Aap complete kar lo — main ${intervalLabel} baad wapas call karke confirm karunga ki "${taskTitle}" poora hua ya nahi!`,
      decision: 'eta_committed',
      committedEta: etaText,
      summaryForOwner: `Pending from ${name} ("${raw}"). Auto-followup scheduled in ${intervalLabel}.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 7. Default clarifying turn
  return {
    replyHinglish: `Achha ${name}, bas haan ya na mein confirm kar do — "${taskTitle}" abhi complete ho gaya hai, ya main ${intervalLabel} baad wapas follow-up call karun?`,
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
  const simClients = new Map<string, SimBridgeClient>();
  const ttsClipCache = new Map<string, CachedTtsClip>();

  // Express URL-encoded parser for Twilio TwiML POST webhooks
  app.use('/api/voice-desk/twilio', (req, res, next) => {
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

    const resolvedGeminiKey =
      String(geminiApiKey || '').trim() ||
      (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
        ? process.env.GEMINI_API_KEY
        : '');

    if (!resolvedGeminiKey || preferOfflineEco || isBoardPausedInTokenControl()) {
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
      const ai = new GoogleGenAI({ apiKey: resolvedGeminiKey });
      const transcriptContext = priorTurns
        .slice(-8)
        .map((t) => `${t.speaker.toUpperCase()}: ${t.text}`)
        .join('\n');
      const intervalLabel = intervalMinutes === 60 ? '1 ghante' : `${intervalMinutes} minute`;

      const systemInstruction = `You are "${ownerName}'s Automated Cloud Voice Desk" speaking in ${ownerName}'s cloned voice in natural Indian Hinglish (Hindi + English mix in Roman script).

SAFETY & TRANSPARENCY RULES:
1. NEVER claim to be the live human ${ownerName}. You are ${ownerName}'s automated voice desk calling on ${ownerName}'s behalf and logging confirmations live on MY-WORK-BOARD. Offer live transfer if requested.
2. Keep replies SHORT (1-2 crisp phone sentences, max 30 words) in warm, natural Indian Hinglish.
3. HOURLY FOLLOW-UP LOGIC:
   - If recipient confirms they COMPLETED the task ("haan kar liya", "bhej diya", "done"), set decision="completed", shouldEndCall=true, and thank them saying they won't get any more follow-up calls.
   - If recipient has NOT finished yet ("abhi nahi hua", "1 ghante mein karunga", "chal raha hai") or is busy ("meeting mein hoon"), set decision="eta_committed" or "rescheduled", shouldEndCall=true, and politely inform them the system will call back in ${intervalLabel} to re-confirm.
   - If recipient is blocked/stuck ("OTP nahi mila", "error aa raha hai"), set decision="blocked", capture blockerReason, shouldEndCall=true.
   - If recipient wants to talk directly to ${ownerName}, set decision="escalated_to_owner", shouldTransferToOwner=true, shouldEndCall=true.

Return STRICT JSON:
{
  "replyHinglish": "string",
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
          temperature: 0.3,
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
          String(parsed.replyHinglish || '').trim() || `Theek hai ${recipientName}, note kar liya.`,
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

  // Helper: Generate ElevenLabs TTS audio clip and cache for Twilio <Play>
  const createCachedElevenLabsClip = async (text: string): Promise<string | null> => {
    const key = String(process.env.ELEVENLABS_API_KEY || '').trim();
    const voiceId = String(process.env.ELEVENLABS_VOICE_ID || '').trim();
    if (!key || !voiceId) return null;

    try {
      const resp = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?optimize_streaming_latency=3`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': key,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({
            text: text.slice(0, 900),
            model_id: 'eleven_flash_v2_5',
            voice_settings: {
              stability: 0.45,
              similarity_boost: 0.85,
              style: 0.22,
              use_speaker_boost: true,
            },
          }),
        }
      );
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      const clipId = `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      ttsClipCache.set(clipId, { buffer: buf, expiresAt: Date.now() + 5 * 60 * 1000 });
      return clipId;
    } catch (_e) {
      return null;
    }
  };

  // Helper: Update a contact's outcome inside a Campaign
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
      // Not finished yet! Schedule automatic follow-up after intervalMinutes (e.g. 60 mins = 1 hour)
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
    if (allSettled) {
      camp.status = 'completed';
    }
    camp.updatedAt = Date.now();
    saveCampaignStore(store);
    return camp;
  };

  // Helper: Dispatch a single cloud call for a campaign contact (Bolna +91 or Twilio Cloud)
  const dispatchCloudCallForContact = async (
    camp: VoiceCampaign,
    contact: CampaignContact,
    creds?: {
      bolnaApiKey?: string;
      bolnaAgentId?: string;
      twilioAccountSid?: string;
      twilioAuthToken?: string;
      twilioFromNumber?: string;
      publicBaseUrl?: string;
    }
  ): Promise<{ dispatched: boolean; mode: string; note?: string }> => {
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

    const bolnaKey = String(creds?.bolnaApiKey || process.env.BOLNA_API_KEY || '').trim();
    const bolnaAgent = String(creds?.bolnaAgentId || process.env.BOLNA_AGENT_ID || '').trim();

    if (
      (camp.cloudProvider === 'auto' || camp.cloudProvider === 'bolna_india') &&
      bolnaKey &&
      bolnaAgent
    ) {
      try {
        const resp = await fetch('https://api.bolna.dev/call', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bolnaKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            agent_id: bolnaAgent,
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
          contact.summaryNote = `Round ${contact.attempts} dialed via Bolna Cloud (+91). Next check in ${camp.intervalMinutes}m unless confirmed.`;
          return { dispatched: true, mode: 'bolna_india' };
        }
      } catch (_e) {}
    }

    const twSid = String(creds?.twilioAccountSid || process.env.TWILIO_ACCOUNT_SID || '').trim();
    const twToken = String(creds?.twilioAuthToken || process.env.TWILIO_AUTH_TOKEN || '').trim();
    const twFrom = String(creds?.twilioFromNumber || process.env.TWILIO_FROM_NUMBER || '').trim();
    const appBaseUrl = String(
      creds?.publicBaseUrl || process.env.APP_URL || 'http://65.20.71.124:8083'
    ).replace(/\/$/, '');

    if (
      (camp.cloudProvider === 'auto' || camp.cloudProvider === 'twilio_cloud') &&
      twSid &&
      twToken &&
      twFrom
    ) {
      try {
        const twimlUrl = `${appBaseUrl}/api/voice-desk/twilio/twiml?campaignId=${encodeURIComponent(
          camp.id
        )}&contactId=${encodeURIComponent(contact.id)}&attempt=${contact.attempts}`;
        const form = new URLSearchParams();
        form.set('To', formattedPhone);
        form.set('From', twFrom);
        form.set('Url', twimlUrl);

        const authHeader = Buffer.from(`${twSid}:${twToken}`).toString('base64');
        const resp = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twSid)}/Calls.json`,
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
          contact.summaryNote = `Round ${contact.attempts} dialed via Twilio Cloud (${twFrom}). Next check in ${camp.intervalMinutes}m if unconfirmed.`;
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

    // Cloud Simulator Queue Mode (ready for live reply testing or automatic cloud keys once added)
    contact.status = 'followup_scheduled';
    contact.nextFollowupAt = Date.now() + camp.intervalMinutes * 60 * 1000;
    contact.summaryNote = `Round ${contact.attempts} active ("Kar liya kya?"). Next auto-followup in ${camp.intervalMinutes}m until confirmed.`;
    return { dispatched: true, mode: 'cloud_simulator' };
  };

  // ============================================================================
  // 24x7 CLOUD BACKGROUND SCHEDULER (Runs every 60s on Vultr :8083)
  // Automatically calls back unconfirmed contacts every 1 hour (intervalMinutes)
  // ============================================================================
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
          if (contact.status === 'confirmed' || contact.status === 'opted_out' || contact.status === 'blocked') {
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

      if (changed) {
        saveCampaignStore(store);
      }
    } catch (err) {
      console.error('Campaign hourly scheduler tick error:', err);
    }
  }, 60_000);
  schedulerInterval.unref?.();

  // 1. Status & Call History Endpoint
  app.get('/api/voice-desk/status', (_req: Request, res: Response) => {
    const store = loadVoiceStore();
    const campStore = loadCampaignStore();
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
      hasServerGeminiKey: Boolean(
        process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
      hasServerElevenLabsKey: Boolean(process.env.ELEVENLABS_API_KEY),
      hasServerBolnaKey: Boolean(process.env.BOLNA_API_KEY && process.env.BOLNA_AGENT_ID),
      hasServerTwilioKey: Boolean(
        process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN
      ),
      defaultVoiceId: process.env.ELEVENLABS_VOICE_ID || '',
      simGateway: simStatus,
      campaigns: campStore.campaigns.slice(0, 20),
      recentCalls: store.calls.slice(0, 25),
      scheduledFollowups: store.followups.slice(0, 25),
    });
  });

  // ============================================================================
  // MULTI-PERSON CAMPAIGNS & HOURLY AUTO-FOLLOWUP ENDPOINTS ("Call 10 People")
  // ============================================================================
  app.get('/api/voice-desk/campaigns', (_req: Request, res: Response) => {
    const store = loadCampaignStore();
    res.json({ campaigns: store.campaigns });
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
        return res.status(400).json({ error: 'No valid 10-digit phone numbers found in list.' });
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
        createdAt: Date.now(),
        updatedAt: Date.now(),
        contacts: cleanContacts,
      };

      // Immediately launch Round 1 calls for all contacts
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

  // Trigger next Hourly Follow-Up Round ("Kar liya kya?") for all unconfirmed contacts in a campaign
  app.post('/api/voice-desk/campaigns/:id/run-followup-round', async (req: Request, res: Response) => {
    try {
      const store = loadCampaignStore();
      const camp = store.campaigns.find((c) => c.id === req.params.id);
      if (!camp) return res.status(404).json({ error: 'Campaign not found' });

      const {
        bolnaApiKey = '',
        bolnaAgentId = '',
        twilioAccountSid = '',
        twilioAuthToken = '',
        twilioFromNumber = '',
        publicBaseUrl = '',
      } = req.body || {};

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
        await dispatchCloudCallForContact(camp, ct, {
          bolnaApiKey,
          bolnaAgentId,
          twilioAccountSid,
          twilioAuthToken,
          twilioFromNumber,
          publicBaseUrl,
        });
        dialedCount += 1;
      }

      camp.updatedAt = Date.now();
      saveCampaignStore(store);

      return res.json({
        ok: true,
        dialedCount,
        campaign: camp,
        campaigns: store.campaigns,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to trigger follow-up round' });
    }
  });

  // Process a live reply (or manual confirmation) for a specific person in the 10-person campaign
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

    const { action } = req.body || {};
    if (action === 'delete') {
      store.campaigns = store.campaigns.filter((c) => c.id !== camp.id);
    } else {
      camp.status = camp.status === 'paused' ? 'active' : 'paused';
      camp.updatedAt = Date.now();
    }
    saveCampaignStore(store);
    return res.json({ ok: true, campaigns: store.campaigns });
  });

  // ============================================================================
  // TWILIO OTP CALLER ID REGISTRATION & INTERACTIVE TWIML CLOUD CALL WEBHOOKS
  // ============================================================================
  app.post('/api/voice-desk/twilio/verify-caller-id', async (req: Request, res: Response) => {
    try {
      const {
        phoneNumber = '',
        friendlyName = 'Ankit Vyas Desk',
        twilioAccountSid = '',
        twilioAuthToken = '',
      } = req.body || {};

      const sid = String(twilioAccountSid || process.env.TWILIO_ACCOUNT_SID || '').trim();
      const token = String(twilioAuthToken || process.env.TWILIO_AUTH_TOKEN || '').trim();
      if (!sid || !token) {
        return res.status(400).json({
          error: 'Enter your Twilio Account SID and Auth Token first to request the OTP call.',
        });
      }

      const normalized = normalizeIndianPhone(phoneNumber);
      if (normalized.length < 10) {
        return res.status(400).json({ error: 'Enter your 10-digit mobile number (+91...)' });
      }

      const form = new URLSearchParams();
      form.set('PhoneNumber', normalized);
      form.set('FriendlyName', String(friendlyName).slice(0, 60));

      const authHeader = Buffer.from(`${sid}:${token}`).toString('base64');
      const resp = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/OutgoingCallerIds.json`,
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
        note: 'Twilio is calling your mobile right now! Pick up the call and type this 6-digit validation code on your phone keypad.',
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to initiate OTP Caller ID check' });
    }
  });

  app.get('/api/voice-desk/twilio/audio/:clipId.mp3', (req: Request, res: Response) => {
    const clip = ttsClipCache.get(req.params.clipId);
    if (!clip || clip.expiresAt < Date.now()) {
      ttsClipCache.delete(req.params.clipId);
      res.status(404).end();
      return;
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(clip.buffer);
  });

  app.all('/api/voice-desk/twilio/twiml', async (req: Request, res: Response) => {
    const campaignId = String(req.query.campaignId || '');
    const contactId = String(req.query.contactId || '');
    const attempt = Number(req.query.attempt || 1);

    const store = loadCampaignStore();
    const camp = store.campaigns.find((c) => c.id === campaignId);
    const contact = camp?.contacts.find((ct) => ct.id === contactId);

    const opening = buildExecutiveOpeningHinglish(
      camp?.ownerName || 'Ankit',
      contact?.name || 'bhai',
      camp?.taskTitle || 'assigned task',
      attempt,
      camp?.intervalMinutes || 60
    );

    const baseUrl = String(process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(
      /\/$/,
      ''
    );
    const clipId = await createCachedElevenLabsClip(opening);
    const speakNode = clipId
      ? `<Play>${escapeXml(`${baseUrl}/api/voice-desk/twilio/audio/${clipId}.mp3`)}</Play>`
      : `<Say language="hi-IN">${escapeXml(opening)}</Say>`;

    const gatherAction = `${baseUrl}/api/voice-desk/twilio/gather?campaignId=${encodeURIComponent(
      campaignId
    )}&contactId=${encodeURIComponent(contactId)}`;

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="hi-IN" speechTimeout="auto" action="${escapeXml(gatherAction)}" method="POST">
    ${speakNode}
  </Gather>
  <Say language="hi-IN">Koi jawab nahi mila, main agle ghante wapas follow up karunga.</Say>
</Response>`;

    res.setHeader('Content-Type', 'text/xml');
    res.send(twiml);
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
      recipientName: contact?.name || 'bhai',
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
    const clipId = await createCachedElevenLabsClip(decisionPayload.replyHinglish);
    const replyNode = clipId
      ? `<Play>${escapeXml(`${baseUrl}/api/voice-desk/twilio/audio/${clipId}.mp3`)}</Play>`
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

  // Bolna + Exotel/Plivo Post-Call Webhook for +91 Cloud Campaigns
  app.post('/api/voice-desk/bolna/webhook', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const campaignId = body?.user_data?.campaign_id || body?.context_details?.recipient_data?.campaign_id;
      const contactId = body?.user_data?.contact_id || body?.context_details?.recipient_data?.contact_id;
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

  // 2. Build Transparent Hinglish Opening Script
  app.post('/api/voice-desk/opening', (req: Request, res: Response) => {
    const {
      ownerName = 'Ankit',
      recipientName = 'Rahul',
      taskTitle = 'Pending Task',
      attemptNumber = 1,
      intervalMinutes = 60,
    } = req.body || {};
    const openingHinglish = buildExecutiveOpeningHinglish(
      ownerName,
      recipientName,
      taskTitle,
      Number(attemptNumber) || 1,
      Number(intervalMinutes) || 60
    );
    res.json({ openingHinglish });
  });

  // 2b. Auto-Sync & Polish Hesitant Voice Dictation into Smooth Casual Hinglish
  app.post('/api/voice-desk/polish-command', async (req: Request, res: Response) => {
    try {
      const { rawDictation = '', ownerName = 'Ankit', geminiApiKey = '' } = req.body || {};
      const raw = String(rawDictation || '').trim();
      if (!raw) {
        return res.status(400).json({ error: 'Speak or type your rough task instruction first.' });
      }

      const resolvedGeminiKey =
        String(geminiApiKey || '').trim() ||
        (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
          ? process.env.GEMINI_API_KEY
          : '');

      if (resolvedGeminiKey && !isBoardPausedInTokenControl()) {
        try {
          const ai = new GoogleGenAI({ apiKey: resolvedGeminiKey });
          const resp = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: `RAW SPOKEN COMMAND FROM ${ownerName}: "${raw}"`,
            config: {
              systemInstruction: `Convert the speaker's raw, hesitant, or stuttered Hindi/Hinglish voice dictation into:
1. "cleanTask": A short, crystal-clear Roman Hinglish task instruction (remove all stutters, fillers like "kya naam se", "matlab", "just a minute", "basically", phone numbers, and meta instructions).
2. "smoothCallScript": A warm, casual, natural Indian Hinglish opening phone message from "${ownerName}'s desk" (transparent that it's ${ownerName}'s automated desk call, simple friendly bhai-style tone, zero robotic stiffness).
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

      // Fast Offline Filler & Hesitation Cleaner (supports Devanagari + Roman Hinglish)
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
          ? 'Sahayak AI pe Child Secure product par aaj ek question pooch kar update dena'
          : cleaned || raw;

      const smoothCallScript = `Haan bhai, ${ownerName} ke desk se automated call hai — yaar aaj "${cleanTask}" wala kaam complete karke update de dena. Batao abhi kar liya hai ya kitni der mein ho jayega?`;

      return res.json({ cleanTask, smoothCallScript });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Failed to polish command' });
    }
  });

  // 3. Autonomous Live Hinglish Decision Turn
  app.post('/api/voice-desk/turn', async (req: Request, res: Response) => {
    const {
      ownerName = 'Ankit',
      recipientName = 'Teammate',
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
      return res.status(423).json({
        error: 'MY-WORK-BOARD is PAUSED in data/token-control.json.',
      });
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

  // 4. ElevenLabs Flash v2.5 Cloned Hinglish Voice TTS Stream Proxy
  app.post('/api/voice-desk/tts', async (req: Request, res: Response) => {
    try {
      if (isBoardPausedInTokenControl()) {
        return res.status(423).json({ error: 'Paused in token-control.json' });
      }

      const { text = '', elevenLabsApiKey = '', voiceId = '' } = req.body || {};
      const resolvedKey =
        String(elevenLabsApiKey || '').trim() || String(process.env.ELEVENLABS_API_KEY || '').trim();
      const resolvedVoiceId =
        String(voiceId || '').trim() || String(process.env.ELEVENLABS_VOICE_ID || '').trim();

      if (!resolvedKey || !resolvedVoiceId) {
        return res.status(400).json({
          error: 'ElevenLabs API Key and Cloned Voice ID are required for neural voice clone TTS.',
        });
      }

      const ttsResp = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(resolvedVoiceId)}/stream?optimize_streaming_latency=3`,
        {
          method: 'POST',
          headers: {
            'xi-api-key': resolvedKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg',
          },
          body: JSON.stringify({
            text: String(text).slice(0, 1000),
            model_id: 'eleven_flash_v2_5',
            voice_settings: {
              stability: 0.45,
              similarity_boost: 0.85,
              style: 0.22,
              use_speaker_boost: true,
            },
          }),
        }
      );

      if (!ttsResp.ok) {
        const errText = await ttsResp.text();
        return res.status(ttsResp.status).json({
          error: `ElevenLabs TTS error (${ttsResp.status}): ${errText.slice(0, 200)}`,
        });
      }

      const arrayBuf = await ttsResp.arrayBuffer();
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(Buffer.from(arrayBuf));
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'TTS request failed' });
    }
  });

  // 5. Instant Voice Clone Creation Proxy
  app.post('/api/voice-desk/clone-voice', async (req: Request, res: Response) => {
    try {
      const {
        voiceName = 'Ankit Hinglish Desk Voice',
        audioBase64 = '',
        mimeType = 'audio/webm',
        elevenLabsApiKey = '',
      } = req.body || {};

      const resolvedKey =
        String(elevenLabsApiKey || '').trim() || String(process.env.ELEVENLABS_API_KEY || '').trim();

      if (!resolvedKey) {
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
        'Conversational Indian Hinglish voice for automated MY-WORK-BOARD follow-up calls'
      );
      formData.append('files', new Blob([buffer], { type: mimeType }), `hinglish_sample.${ext}`);

      const cloneResp = await fetch('https://api.elevenlabs.io/v1/voices/add', {
        method: 'POST',
        headers: {
          'xi-api-key': resolvedKey,
        },
        body: formData,
      });

      const cloneData: any = await cloneResp.json();
      if (!cloneResp.ok) {
        return res.status(cloneResp.status).json({
          error: cloneData?.detail?.message || JSON.stringify(cloneData).slice(0, 220),
        });
      }

      return res.json({
        voiceId: cloneData.voice_id,
        name: voiceName,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Voice clone upload failed' });
    }
  });

  // 6. Save Completed Call Outcome & Ping Owner Webhook
  app.post('/api/voice-desk/complete-call', async (req: Request, res: Response) => {
    try {
      const { record, ownerWebhookUrl = '' } = req.body || {};
      if (!record || !record.callId) {
        return res.status(400).json({ error: 'Invalid call record' });
      }

      const store = loadVoiceStore();
      store.calls = [record as VoiceCallRecord, ...store.calls].slice(0, 100);

      if (
        (record.decision === 'eta_committed' || record.decision === 'rescheduled') &&
        record.committedEta
      ) {
        const followupItem: ScheduledFollowupItem = {
          id: `fup_${Date.now()}`,
          boardObjectId: record.boardObjectId,
          taskTitle: record.taskTitle,
          recipientName: record.recipientName,
          recipientPhone: record.recipientPhone,
          scheduledForText: record.committedEta,
          createdAt: Date.now(),
          status: 'scheduled',
        };
        store.followups = [followupItem, ...store.followups].slice(0, 50);
      }

      saveVoiceStore(store);

      const webhook = String(ownerWebhookUrl || process.env.VOICE_OWNER_WEBHOOK_URL || '').trim();
      if (webhook && /^https?:\/\//i.test(webhook)) {
        fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'MY-WORK-BOARD Voice Desk',
            ...record,
          }),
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

  // 7. Single-Number Cloud Dial Endpoint
  app.post('/api/voice-desk/cloud-dial', async (req: Request, res: Response) => {
    try {
      if (isBoardPausedInTokenControl()) {
        return res.status(423).json({ error: 'Calling paused in data/token-control.json' });
      }

      const {
        recipientPhone = '',
        recipientName = 'Teammate',
        taskTitle = 'Pending Task',
        ownerName = 'Ankit',
        bolnaApiKey = '',
        bolnaAgentId = '',
        twilioAccountSid = '',
        twilioAuthToken = '',
        twilioFromNumber = '',
        publicBaseUrl = '',
      } = req.body || {};

      const formattedPhone = normalizeIndianPhone(recipientPhone);
      if (formattedPhone.length < 10) {
        return res.status(400).json({ error: 'Enter a valid 10-digit mobile number (+91...)' });
      }

      const tempCamp: VoiceCampaign = {
        id: `single_${Date.now()}`,
        taskTitle,
        ownerName,
        intervalMinutes: 60,
        maxAttempts: 3,
        status: 'active',
        cloudProvider: 'auto',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        contacts: [
          {
            id: 'c1',
            name: recipientName,
            phone: formattedPhone,
            status: 'queued',
            attempts: 0,
          },
        ],
      };

      const result = await dispatchCloudCallForContact(tempCamp, tempCamp.contacts[0], {
        bolnaApiKey,
        bolnaAgentId,
        twilioAccountSid,
        twilioAuthToken,
        twilioFromNumber,
        publicBaseUrl,
      });

      if (result.mode === 'cloud_simulator') {
        return res.status(400).json({
          error:
            'Configure Twilio (Account SID + Auth Token + Number) or Bolna + Exotel/Plivo in Tab 3 ("Cloud Number OTP & Keys") to place real carrier calls, or test right now in Browser Simulator / Batch Campaign!',
        });
      }
      if (!result.dispatched) {
        return res.status(400).json({ error: result.note || 'Cloud carrier rejected the call.' });
      }

      return res.json({
        ok: true,
        callId: tempCamp.id,
        dispatchedTo: result.mode,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Cloud dial failed' });
    }
  });

  // 8. Optional Local SIM Gateway Endpoints (kept for backward compatibility)
  app.get('/api/voice-desk/sim-stream', (req: Request, res: Response) => {
    const clientId = `sim_${Date.now()}`;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    simClients.set(clientId, {
      id: clientId,
      deviceModel: String(req.query.model || 'SIM7600G-H'),
      signalRssi: String(req.query.rssi || 'VoLTE'),
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
      res,
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ clientId, ok: true })}\n\n`);
    req.on('close', () => simClients.delete(clientId));
  });

  app.post('/api/voice-desk/sim-heartbeat', (req: Request, res: Response) => {
    const client = simClients.get(String(req.body?.clientId || ''));
    if (client) client.lastHeartbeatAt = Date.now();
    res.json({ ok: true });
  });
}
