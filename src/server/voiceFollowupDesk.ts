import type { Express, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import type {
  ScheduledFollowupItem,
  SimGatewayStatus,
  VoiceCallDecision,
  VoiceCallRecord,
  VoiceDecisionPayload,
  VoiceTurnMessage,
} from '../types/voiceDesk';

interface VoiceStoreData {
  calls: VoiceCallRecord[];
  followups: ScheduledFollowupItem[];
}

interface SimBridgeClient {
  id: string;
  deviceModel: string;
  signalRssi: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  res: Response;
}

const DAILY_PERSONAL_SIM_CALL_LIMIT = 25;

function getIstTimeInfo(): { withinHours: boolean; formatted: string; dateKey: string } {
  const now = new Date();
  // IST is UTC + 5:30
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const istDate = new Date(utcMs + 5.5 * 3600 * 1000);
  const hours = istDate.getHours();
  const minutes = String(istDate.getMinutes()).padStart(2, '0');
  const hh = String(hours).padStart(2, '0');
  const dateKey = istDate.toISOString().slice(0, 10);
  // TRAI / SIM safety window: 09:00 to 21:00 IST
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
  taskTitle: string
): string {
  const cleanRecipient = recipientName.trim() || 'bhai';
  const cleanOwner = ownerName.trim() || 'Ankit';
  const cleanTask = taskTitle.trim().replace(/\s+/g, ' ').slice(0, 110) || 'pending task';
  return `Haan ${cleanRecipient}, ${cleanOwner} ke desk se automated follow-up call hai — main abhi board pe "${cleanTask}" wala kaam track kar raha hoon. Batao yeh complete ho gaya hai ya aaj kitne baje tak close ho jayega? Jo bologe seedha ${cleanOwner} ke live board pe update ho jayega.`;
}

/**
 * Zero-latency Hinglish intent & decision fallback when GEMINI_API_KEY is not configured
 * or when eco offline mode is requested. Understands mixed Hindi + English (Roman & Devanagari).
 */
function evaluateOfflineHinglishDecision(
  userUtterance: string,
  ownerName: string,
  recipientName: string,
  taskTitle: string,
  priorTurns: VoiceTurnMessage[]
): VoiceDecisionPayload {
  const raw = userUtterance.trim();
  const lower = raw.toLowerCase();
  const name = recipientName.trim() || 'bhai';

  // 1. Transparency check if recipient asks "are you real Ankit or AI?"
  if (
    /\b(real|asli|ai\b|bot\b|robot|automated|assistant|kaun bol|ankit bol rahe)\b/i.test(lower) ||
    /(असली|कौन बोल|अंकित बोल)/.test(raw)
  ) {
    return {
      replyHinglish: `Main ${ownerName} ka automated voice desk bol raha hoon ${ownerName} ki voice mein, aur aapka update seedha unke live board pe ja raha hai. Agar abhi turant ${ownerName} se live baat karni hai toh batao main connect kar deta hoon, warna "${taskTitle}" ka status bata do.`,
      decision: 'in_progress',
      summaryForOwner: `${name} asked to confirm caller identity; clarified automated desk & asked for task update.`,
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
      replyHinglish: `Theek hai ${name}, ruko main abhi turant ${ownerName} ko live line pe connect kar raha hoon aur unko urgent ping bhej diya hai.`,
      decision: 'escalated_to_owner',
      summaryForOwner: `${name} requested direct live conversation with ${ownerName} regarding "${taskTitle}".`,
      shouldEndCall: true,
      shouldTransferToOwner: true,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 3. Completed / Done detection
  const isDone =
    /\b(ho gaya|ho gya|kar diya|kr diya|bhej diya|send kar diya|sent|completed|complete ho|done|finish|upload kar diya|mail kar diya|dal diya|daal diya)\b/i.test(
      lower
    ) || /(हो गया|कर दिया|भेज दिया|कंप्लीट)/.test(raw);

  const channelMatch = lower.match(
    /\b(whatsapp|mail|email|drive|google drive|portal|slack|telegram|sheet)\b/i
  );
  const previousAskedProof = priorTurns.some(
    (t) => t.speaker === 'agent' && /whatsapp pe bheja|kispe share kiya/i.test(t.text)
  );

  if (isDone || (previousAskedProof && channelMatch)) {
    if (channelMatch || previousAskedProof) {
      const channel = channelMatch ? channelMatch[1] : raw.slice(0, 40);
      return {
        replyHinglish: `Badhiya ${name}, thank you! Maine "${taskTitle}" ko ${ownerName} ke board pe Complete mark kar diya hai (${channel}). Have a great day!`,
        decision: 'completed',
        proofChannel: channel,
        summaryForOwner: `Task completed by ${name}. Confirmation/channel: "${raw}".`,
        shouldEndCall: true,
        shouldTransferToOwner: false,
        engineUsed: 'offline-hinglish-rules',
      };
    }
    return {
      replyHinglish: `Badhiya ${name}! Bas ek cheez confirm kar do — WhatsApp pe bheja hai, mail kiya hai, ya Drive pe upload kiya hai? Main woh note karke board pe green mark kar deta hoon.`,
      decision: 'in_progress',
      summaryForOwner: `${name} stated task is done; verifying delivery channel.`,
      shouldEndCall: false,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 4. Busy / Meeting / Driving -> Fast polite reschedule
  if (
    /\b(meeting|driving|drive kar|busy|baad mein|baad me|abhi nahi|free hokar|call back|callback|hospital|traffic)\b/i.test(
      lower
    ) ||
    /(मीटिंग|व्यस्त|बाद में|गाड़ी चला)/.test(raw)
  ) {
    const timeMention = lower.match(
      /(\d{1,2}\s*(?::\d{2})?\s*(?:baje|pm|am|ghante|min|minute)|shaam|evening|dopahar|kal)/i
    );
    const followupSlot = timeMention ? timeMention[0] : '2 ghante baad';
    return {
      replyHinglish: `Koi baat nahi ${name}, bilkul disturb nahi karunga. Main ${followupSlot} ka reminder laga raha hoon, free hote hi update de dena. Take care!`,
      decision: 'rescheduled',
      committedEta: followupSlot,
      summaryForOwner: `${name} is currently busy/in a meeting ("${raw}"). Auto-scheduled follow-up for ${followupSlot}.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 5. Blocked / Waiting on Ankit or Missing Input
  if (
    /\b(stuck|ruk gaya|ruka hua|otp|password|login|access|file nahi|data nahi|approval|pending from ankit|nahi mila|client ne nahi|error aa)\b/i.test(
      lower
    ) ||
    /(अटका|ओटीपी|फाइल नहीं|अप्रूवल)/.test(raw)
  ) {
    return {
      replyHinglish: `Achha samajh gaya ${name} — yeh blocker maine red flag ke saath abhi turant ${ownerName} ke board aur phone pe bhej diya hai ("${raw}"). Woh jaldi aapko revert karenge. Thanks batane ke liye!`,
      decision: 'blocked',
      blockerReason: raw,
      summaryForOwner: `BLOCKED: ${name} cannot finish "${taskTitle}" due to: "${raw}". Needs your input.`,
      shouldEndCall: true,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 6. Deadline / Time Commitment (ETA)
  const etaRegex =
    /((?:aaj\s+|kal\s+)?(?:shaam\s+|subah\s+|dopahar\s+|raat\s+)?\d{1,2}\s*(?::\d{2})?\s*(?:baje|pm|am)|\d+\s*(?:ghante|hour|hours|min|minute|minutes)\s*(?:mein|me|tak)?|aaj shaam|shaam tak|evening tak|raat tak|kal subah|kal tak|lunch ke baad|eod)/i;
  const etaMatch = raw.match(etaRegex);
  if (
    etaMatch ||
    /\b(kar dunga|kr dunga|ho jayega|bhej dunga|de dunga|working on it|chal raha hai)\b/i.test(lower)
  ) {
    if (etaMatch) {
      const eta = etaMatch[0];
      return {
        replyHinglish: `Done ${name}, toh "${eta}" lock kar raha hoon ${ownerName} ke live board pe. Agar uske 15 minute baad tak update nahi aaya toh main ek quick check kar lunga. All the best!`,
        decision: 'eta_committed',
        committedEta: eta,
        summaryForOwner: `${name} committed to complete "${taskTitle}" by ${eta} ("${raw}").`,
        shouldEndCall: true,
        shouldTransferToOwner: false,
        engineUsed: 'offline-hinglish-rules',
      };
    }
    return {
      replyHinglish: `Theek hai ${name}, kaam chal raha hai woh note kar liya — par exact kitne baje tak expect karein? Jaise 4 baje, shaam 6 baje, ya kal subah?`,
      decision: 'in_progress',
      summaryForOwner: `${name} is working on it; asking for a specific time commitment.`,
      shouldEndCall: false,
      shouldTransferToOwner: false,
      engineUsed: 'offline-hinglish-rules',
    };
  }

  // 7. Default clarifying turn without hallucinating
  return {
    replyHinglish: `Achha ${name}, main note kar raha hoon — bas clear bata do ki "${taskTitle}" complete ho chuka hai, koi cheez stuck hai, ya aaj kitne baje tak close ho jayega?`,
    decision: 'in_progress',
    summaryForOwner: `Awaiting clear ETA or completion status from ${name} (said: "${raw}").`,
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
  const simClients = new Map<string, SimBridgeClient>();

  const loadVoiceStore = (): VoiceStoreData => {
    if (fs.existsSync(VOICE_STORE_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(VOICE_STORE_FILE, 'utf-8'));
        return {
          calls: Array.isArray(parsed.calls) ? parsed.calls : [],
          followups: Array.isArray(parsed.followups) ? parsed.followups : [],
        };
      } catch (_err) {
        // fallback
      }
    }
    return { calls: [], followups: [] };
  };

  const saveVoiceStore = (store: VoiceStoreData) => {
    fs.writeFileSync(VOICE_STORE_FILE, JSON.stringify(store, null, 2), 'utf-8');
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

  // 1. Status & Call History Endpoint
  app.get('/api/voice-desk/status', (_req: Request, res: Response) => {
    const store = loadVoiceStore();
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
      defaultVoiceId: process.env.ELEVENLABS_VOICE_ID || '',
      simGateway: simStatus,
      recentCalls: store.calls.slice(0, 25),
      scheduledFollowups: store.followups.slice(0, 25),
    });
  });

  // 2. Build Transparent Hinglish Opening Script
  app.post('/api/voice-desk/opening', (req: Request, res: Response) => {
    const { ownerName = 'Ankit', recipientName = 'Rahul', taskTitle = 'Pending Task' } =
      req.body || {};
    const openingHinglish = buildExecutiveOpeningHinglish(ownerName, recipientName, taskTitle);
    res.json({ openingHinglish });
  });

  // 3. Autonomous Live Hinglish Decision Turn (Gemini 2.5 Flash + Offline Fallback)
  app.post('/api/voice-desk/turn', async (req: Request, res: Response) => {
    try {
      const {
        ownerName = 'Ankit',
        recipientName = 'Teammate',
        taskTitle = 'Task Follow-Up',
        userUtterance = '',
        priorTurns = [],
        geminiApiKey = '',
        preferOfflineEco = false,
      } = req.body || {};

      if (!String(userUtterance).trim()) {
        return res.status(400).json({ error: 'Empty user utterance' });
      }

      if (isBoardPausedInTokenControl()) {
        return res.status(423).json({
          error:
            'MY-WORK-BOARD is currently PAUSED in data/token-control.json. Resume project to run paid AI calls.',
        });
      }

      const resolvedGeminiKey =
        String(geminiApiKey || '').trim() ||
        (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
          ? process.env.GEMINI_API_KEY
          : '');

      if (!resolvedGeminiKey || preferOfflineEco) {
        const decision = evaluateOfflineHinglishDecision(
          String(userUtterance),
          String(ownerName),
          String(recipientName),
          String(taskTitle),
          Array.isArray(priorTurns) ? priorTurns : []
        );
        return res.json(decision);
      }

      // Live Gemini 2.5 Flash Autonomous Hinglish Decision Engine
      const ai = new GoogleGenAI({ apiKey: resolvedGeminiKey });
      const transcriptContext = (Array.isArray(priorTurns) ? priorTurns : [])
        .slice(-8)
        .map((t: VoiceTurnMessage) => `${t.speaker.toUpperCase()}: ${t.text}`)
        .join('\n');

      const systemInstruction = `You are "${ownerName}'s Automated Voice Follow-Up Desk" speaking in ${ownerName}'s cloned voice on a live phone call in natural Indian Hinglish (conversational mix of Hindi + English written in Roman script so ElevenLabs pronounces it naturally).

CRITICAL SAFETY & TRANSPARENCY RULES:
1. NEVER lie or claim to be the live human ${ownerName}. You are ${ownerName}'s automated voice desk calling from ${ownerName}'s number, logging updates directly onto ${ownerName}'s live MY-WORK-BOARD. If asked whether you are AI or real ${ownerName}, state clearly and confidently that you are ${ownerName}'s automated voice desk and offer to connect ${ownerName} live immediately.
2. NEVER invent facts, approvals, budgets, or passwords. If asked an unknown question, say you will message ${ownerName} right now so he replies in 5 minutes.
3. Keep every reply SHORT (1 to 2 crisp phone sentences, max 32 words), warm, direct, natural spoken Indian Hinglish (e.g. "Haan bhai", "Badhiya", "Achha samajh gaya", "Done, shaam 5 baje lock kar raha hoon"). Zero robotic IVR phrasing.

DECISION STATE MACHINE:
- "completed": Recipient confirms the task is finished AND tells how/where it was shared (WhatsApp/email/Drive/done). If they only say "ho gaya" without saying where/proof, keep decision="in_progress", shouldEndCall=false, and briefly ask where they sent/updated it.
- "eta_committed": Recipient commits to a specific time/deadline (e.g. "aaj 5 baje", "kal subah 11 AM", "2 ghante mein"). Confirm the exact time and set shouldEndCall=true. If they say "kar dunga" WITHOUT a time, keep decision="in_progress" and ask what exact time to lock on the board.
- "blocked": Recipient is stuck waiting for OTP, file, login, approval, or help from ${ownerName}. Capture blockerReason clearly, reassure them ${ownerName} is getting a red-flag alert right now, set shouldEndCall=true.
- "rescheduled": Recipient is driving, in a meeting, or busy right now. Respect immediately in 1 short sentence, note callback time in committedEta, set shouldEndCall=true.
- "escalated_to_owner": Recipient urgently needs to talk to live ${ownerName} right now. Set shouldTransferToOwner=true and shouldEndCall=true.
- "in_progress": Still clarifying exact ETA or delivery channel.

Return STRICT JSON matching this schema:
{
  "replyHinglish": "string (natural Roman Hinglish spoken response)",
  "decision": "in_progress | completed | eta_committed | blocked | rescheduled | escalated_to_owner",
  "summaryForOwner": "string (concise 1-line English/Hinglish outcome summary for ${ownerName})",
  "committedEta": "string or empty",
  "blockerReason": "string or empty",
  "proofChannel": "string or empty",
  "shouldEndCall": boolean,
  "shouldTransferToOwner": boolean
}`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: `TASK BEING FOLLOWED UP: "${taskTitle}"
RECIPIENT NAME: "${recipientName}"
CONVERSATION SO FAR:
${transcriptContext}
RECIPIENT JUST SAID: "${userUtterance}"`,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          temperature: 0.35,
        },
      });

      const rawText = response.text || '{}';
      const parsed = JSON.parse(rawText);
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

      const payload: VoiceDecisionPayload = {
        replyHinglish:
          String(parsed.replyHinglish || '').trim() ||
          `Achha ${recipientName}, maine note kar liya hai.`,
        decision: safeDecision,
        summaryForOwner:
          String(parsed.summaryForOwner || '').trim() || `Updated status from ${recipientName}.`,
        committedEta: parsed.committedEta ? String(parsed.committedEta) : undefined,
        blockerReason: parsed.blockerReason ? String(parsed.blockerReason) : undefined,
        proofChannel: parsed.proofChannel ? String(parsed.proofChannel) : undefined,
        shouldEndCall: Boolean(parsed.shouldEndCall),
        shouldTransferToOwner: Boolean(parsed.shouldTransferToOwner),
        engineUsed: 'gemini-2.5-flash',
      };

      return res.json(payload);
    } catch (err: any) {
      console.error('Voice turn Gemini error, falling back to offline Hinglish rules:', err?.message);
      const fallback = evaluateOfflineHinglishDecision(
        String(req.body?.userUtterance || ''),
        String(req.body?.ownerName || 'Ankit'),
        String(req.body?.recipientName || 'Teammate'),
        String(req.body?.taskTitle || 'Task'),
        Array.isArray(req.body?.priorTurns) ? req.body.priorTurns : []
      );
      return res.json(fallback);
    }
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

  // 5. Instant Voice Clone Creation Proxy (Upload recorded Hinglish mic sample -> Voice ID)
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

  // 6. Save Completed Call Outcome, Auto-Schedule Followup & Ping Owner Webhook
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

      // Optional Owner Confirmation Webhook (WhatsApp / Telegram / n8n / Slack)
      const webhook = String(ownerWebhookUrl || process.env.VOICE_OWNER_WEBHOOK_URL || '').trim();
      if (webhook && /^https?:\/\//i.test(webhook)) {
        fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source: 'MY-WORK-BOARD Voice Desk',
            taskTitle: record.taskTitle,
            recipientName: record.recipientName,
            recipientPhone: record.recipientPhone,
            decision: record.decision,
            committedEta: record.committedEta,
            blockerReason: record.blockerReason,
            summaryForOwner: record.summaryForOwner,
            durationSeconds: record.durationSeconds,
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

  // 7. Local SIM7600G-H Hardware Gateway Bridge (SSE Stream + Dial Dispatch)
  app.get('/api/voice-desk/sim-stream', (req: Request, res: Response) => {
    const bridgeSecret = process.env.SIM_GATEWAY_SECRET || '';
    const providedSecret = String(req.query.secret || '');
    if (bridgeSecret && providedSecret !== bridgeSecret) {
      res.status(401).json({ error: 'Unauthorized SIM gateway secret' });
      return;
    }

    const clientId = `sim_${Date.now()}`;
    const deviceModel = String(req.query.model || 'SIM7600G-H 4G VoLTE');
    const signalRssi = String(req.query.rssi || 'VoLTE Ready');

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const client: SimBridgeClient = {
      id: clientId,
      deviceModel,
      signalRssi,
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
      res,
    };
    simClients.set(clientId, client);
    res.write(`event: connected\ndata: ${JSON.stringify({ clientId, ok: true })}\n\n`);

    req.on('close', () => {
      simClients.delete(clientId);
    });
  });

  app.post('/api/voice-desk/sim-heartbeat', (req: Request, res: Response) => {
    const { clientId, signalRssi } = req.body || {};
    const client = simClients.get(String(clientId));
    if (client) {
      client.lastHeartbeatAt = Date.now();
      if (signalRssi) client.signalRssi = String(signalRssi);
    }
    res.json({ ok: true });
  });

  app.post('/api/voice-desk/sim-dial', (req: Request, res: Response) => {
    if (isBoardPausedInTokenControl()) {
      return res.status(423).json({
        error: 'Calling paused in data/token-control.json',
      });
    }

    const ist = getIstTimeInfo();
    if (!ist.withinHours && !req.body?.overrideHoursForInternalTeam) {
      return res.status(429).json({
        error: `TRAI & SIM Safety Guardrail: Automated calls allowed 09:00–21:00 IST (current: ${ist.formatted}).`,
      });
    }

    const store = loadVoiceStore();
    const callsToday = getCallsMadeTodayOnSim(store, ist.dateKey);
    if (callsToday >= DAILY_PERSONAL_SIM_CALL_LIMIT) {
      return res.status(429).json({
        error: `Daily personal SIM safety limit (${DAILY_PERSONAL_SIM_CALL_LIMIT} calls/day) reached to protect your SIM from carrier spam flags.`,
      });
    }

    const activeClient = Array.from(simClients.values())[0];
    if (!activeClient) {
      return res.status(503).json({
        error:
          'Local SIM7600G-H USB Gateway is not connected yet. Run `node deploy/sim7600-local-bridge.mjs` on your local PC/Pi with your SIM dongle, or use Live Mic Call Simulator now.',
      });
    }

    const {
      recipientPhone = '',
      recipientName = 'Teammate',
      taskTitle = 'Pending Task',
      boardObjectId = '',
      ownerName = 'Ankit',
    } = req.body || {};

    const cleanPhone = String(recipientPhone).replace(/[^\d+]/g, '');
    if (cleanPhone.length < 10) {
      return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number (+91...)' });
    }

    const callId = `simcall_${Date.now()}`;
    const openingHinglish = buildExecutiveOpeningHinglish(ownerName, recipientName, taskTitle);

    activeClient.res.write(
      `event: dial\ndata: ${JSON.stringify({
        callId,
        phone: cleanPhone.startsWith('+') ? cleanPhone : `+91${cleanPhone.slice(-10)}`,
        recipientName,
        taskTitle,
        boardObjectId,
        openingHinglish,
      })}\n\n`
    );

    return res.json({
      ok: true,
      callId,
      dispatchedTo: activeClient.deviceModel,
      openingHinglish,
    });
  });

  // 8. 100% Cloud Outbound Calling from Vultr (:8083) — Zero Home Hardware Needed
  // Supports Bolna AI (Exotel/Plivo +91 India + ElevenLabs Cloned Voice) or ElevenLabs Outbound Agent API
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
      } = req.body || {};

      const cleanDigits = String(recipientPhone).replace(/[^\d+]/g, '');
      if (cleanDigits.length < 10) {
        return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number (+91...)' });
      }
      const formattedPhone = cleanDigits.startsWith('+')
        ? cleanDigits
        : `+91${cleanDigits.slice(-10)}`;

      const resolvedBolnaKey =
        String(bolnaApiKey || '').trim() || String(process.env.BOLNA_API_KEY || '').trim();
      const resolvedBolnaAgent =
        String(bolnaAgentId || '').trim() || String(process.env.BOLNA_AGENT_ID || '').trim();

      if (!resolvedBolnaKey || !resolvedBolnaAgent) {
        return res.status(400).json({
          error:
            'To dial 100% from Vultr Cloud without a USB SIM dongle, add BOLNA_API_KEY + BOLNA_AGENT_ID (connected to Exotel/Plivo + your ElevenLabs cloned voice) in Tab 2 or /opt/my-work-board/.env.',
        });
      }

      const openingHinglish = buildExecutiveOpeningHinglish(ownerName, recipientName, taskTitle);

      const bolnaResp = await fetch('https://api.bolna.dev/call', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolvedBolnaKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agent_id: resolvedBolnaAgent,
          recipient_phone_number: formattedPhone,
          user_data: {
            owner_name: ownerName,
            recipient_name: recipientName,
            task_title: taskTitle,
            opening_hinglish: openingHinglish,
          },
        }),
      });

      const bolnaData: any = await bolnaResp.json().catch(() => ({}));
      if (!bolnaResp.ok) {
        return res.status(bolnaResp.status).json({
          error: bolnaData?.message || JSON.stringify(bolnaData).slice(0, 200),
        });
      }

      return res.json({
        ok: true,
        callId: bolnaData.execution_id || `cloud_${Date.now()}`,
        dispatchedTo: 'Vultr Cloud Telephony (Bolna + Exotel/Plivo)',
        openingHinglish,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err?.message || 'Cloud dial failed' });
    }
  });
}
