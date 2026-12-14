import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  History,
  Mic,
  MicOff,
  Pause,
  Phone,
  PhoneCall,
  PhoneForwarded,
  PhoneOff,
  Play,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Square,
  Trash2,
  Users,
  Volume2,
  X,
} from 'lucide-react';
import type { BoardColorKey, BoardObject, StickyNoteObject } from '../types/board';
import type {
  CampaignContactStatus,
  ScheduledFollowupItem,
  VoiceCallDecision,
  VoiceCallRecord,
  VoiceCampaign,
  VoiceDecisionPayload,
  VoiceTurnMessage,
} from '../types/voiceDesk';

interface VoiceFollowupModalProps {
  isOpen: boolean;
  onClose: () => void;
  boardObjects: BoardObject[];
  initialBoardObjectId?: string | null;
  onApplyOutcomeToSticky: (
    objectId: string,
    newColor: BoardColorKey,
    statusLineToAppend: string
  ) => void;
}

const DEFAULT_10_CONTACTS = `Rahul Sharma, 9876543210
Amit Verma, 9811122233
Priya Nair, 9822233344
Vikram Singh, 9833344455
Neha Gupta, 9844455566
Rohan Mehta, 9855566677
Sandeep Joshi, 9866677788
Pooja Patel, 9877788899
Karan Malhotra, 9888899900
Deepak Yadav, 9899900011`;

const HINGLISH_SAMPLE_SCRIPT =
  'Haan bhai, Ankit ke desk se automated follow-up call hai. Aapko jo test aur task diya gaya hai woh complete kar liya kya? Agar ho gaya hai toh haan confirm kar do taaki list mein Done mark ho jaye, warna main ek ghante baad wapas call karke check karunga!';

const QUICK_SCENARIOS = [
  {
    label: 'Kar Liya (Confirmed)',
    utterance: 'Haan bhai test kar liya hai, WhatsApp pe screenshot bhi bhej diya, confirm hai.',
  },
  {
    label: 'Abhi Nahi Hua (1h Loop)',
    utterance: 'Abhi poora nahi hua bhai, thoda kaam baaki hai 1 ghante mein karta hoon.',
  },
  {
    label: 'Stuck (OTP / Error)',
    utterance: 'Bhai stuck hoon, login OTP nahi aa raha Ankit se.',
  },
  {
    label: 'In Meeting (Call Later)',
    utterance: 'Abhi meeting mein hoon, agle ghante call karna.',
  },
  {
    label: 'Identity Check',
    utterance: 'Asli Ankit bol rahe ho ya automated system hai?',
  },
  {
    label: 'Connect Live Ankit',
    utterance: 'Urgent hai, abhi Ankit se live baat karao.',
  },
];

const DECISION_META: Record<
  VoiceCallDecision,
  { label: string; badgeClass: string; boardColor: BoardColorKey; iconPrefix: string }
> = {
  in_progress: {
    label: 'In Live Call',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    boardColor: 'blue',
    iconPrefix: '[Call Active]',
  },
  completed: {
    label: 'Confirmed Done',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    boardColor: 'emerald',
    iconPrefix: '[Confirmed Done]',
  },
  eta_committed: {
    label: 'Next Hourly Follow-Up Set',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    boardColor: 'orange',
    iconPrefix: '[Pending Hourly Check]',
  },
  blocked: {
    label: 'Blocked — Needs Ankit',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    boardColor: 'rose',
    iconPrefix: '[Blocker Flagged]',
  },
  rescheduled: {
    label: 'Queued for Next Hour',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    boardColor: 'yellow',
    iconPrefix: '[Queued +1h]',
  },
  escalated_to_owner: {
    label: 'Live Patch to Ankit',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    boardColor: 'rose',
    iconPrefix: '[Urgent Escalation]',
  },
  no_answer: {
    label: 'No Answer — Retry in 1h',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    boardColor: 'slate',
    iconPrefix: '[Retry +1h]',
  },
};

const CONTACT_STATUS_BADGE: Record<CampaignContactStatus, { text: string; cls: string }> = {
  queued: { text: 'Queued', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  calling: { text: 'Calling...', cls: 'bg-sky-100 text-sky-800 border-sky-200' },
  confirmed: {
    text: 'Confirmed (Stopped)',
    cls: 'bg-emerald-100 text-emerald-800 border-emerald-300',
  },
  followup_scheduled: {
    text: 'Pending (Hourly Loop)',
    cls: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  blocked: { text: 'Blocked (Alert Sent)', cls: 'bg-rose-100 text-rose-800 border-rose-200' },
  opted_out: { text: 'Paused / Opted Out', cls: 'bg-slate-100 text-slate-500 border-slate-200' },
  max_attempts_reached: {
    text: 'Max Retries Done',
    cls: 'bg-slate-200 text-slate-700 border-slate-300',
  },
};

export const VoiceFollowupModal: React.FC<VoiceFollowupModalProps> = ({
  isOpen,
  onClose,
  boardObjects,
  initialBoardObjectId,
  onApplyOutcomeToSticky,
}) => {
  const [activeTab, setActiveTab] = useState<'campaign' | 'single' | 'setup' | 'logs'>('campaign');

  // Saved Cloud & Voice Credentials (100% Cloud — Zero Dongle)
  const [ownerName, setOwnerName] = useState(
    () => localStorage.getItem('mwb_voice_owner') || 'Ankit'
  );
  const [ownerMobile, setOwnerMobile] = useState(
    () => localStorage.getItem('mwb_owner_mobile') || '+91 98XXXXXXXX'
  );
  const [elevenLabsKey, setElevenLabsKey] = useState(
    () => localStorage.getItem('mwb_eleven_key') || ''
  );
  const [elevenLabsVoiceId, setElevenLabsVoiceId] = useState(
    () => localStorage.getItem('mwb_eleven_voice_id') || ''
  );
  const [geminiApiKey, setGeminiApiKey] = useState(
    () => localStorage.getItem('mwb_gemini_key') || ''
  );
  const [sarvamApiKey, setSarvamApiKey] = useState(
    () => localStorage.getItem('mwb_sarvam_key') || ''
  );
  const [twilioAccountSid, setTwilioAccountSid] = useState(
    () => localStorage.getItem('mwb_twilio_sid') || ''
  );
  const [twilioAuthToken, setTwilioAuthToken] = useState(
    () => localStorage.getItem('mwb_twilio_token') || ''
  );
  const [twilioFromNumber, setTwilioFromNumber] = useState(
    () => localStorage.getItem('mwb_twilio_from') || ''
  );
  const [bolnaApiKey, setBolnaApiKey] = useState(
    () => localStorage.getItem('mwb_bolna_key') || ''
  );
  const [bolnaAgentId, setBolnaAgentId] = useState(
    () => localStorage.getItem('mwb_bolna_agent') || ''
  );
  const [ownerWebhookUrl, setOwnerWebhookUrl] = useState(
    () => localStorage.getItem('mwb_voice_webhook') || ''
  );
  const [preferOfflineEco, setPreferOfflineEco] = useState(false);

  // OTP Caller ID Registration & Cloud Save State
  const [otpValidationCode, setOtpValidationCode] = useState<string | null>(null);
  const [otpStatusMsg, setOtpStatusMsg] = useState<string | null>(null);
  const [isRequestingOtp, setIsRequestingOtp] = useState(false);
  const [isSavingCloudConfig, setIsSavingCloudConfig] = useState(false);
  const [cloudSaveMsg, setCloudSaveMsg] = useState<string | null>(null);

  // Server Status & Store
  const [pausedByTokenControl, setPausedByTokenControl] = useState(false);
  const [hasServerGeminiKey, setHasServerGeminiKey] = useState(false);
  const [hasServerElevenKey, setHasServerElevenKey] = useState(false);
  const [hasServerSarvamKey, setHasServerSarvamKey] = useState(false);
  const [activeVoiceProvider, setActiveVoiceProvider] = useState<string>('');
  const [campaigns, setCampaigns] = useState<VoiceCampaign[]>([]);
  const [activeCampaignId, setActiveCampaignId] = useState<string>('');
  const [recentCalls, setRecentCalls] = useState<VoiceCallRecord[]>([]);
  const [scheduledFollowups, setScheduledFollowups] = useState<ScheduledFollowupItem[]>([]);

  // Campaign Builder Inputs
  const taskCandidates = useMemo(() => {
    return boardObjects.filter(
      (o): o is StickyNoteObject =>
        o.type === 'sticky' && typeof o.text === 'string' && o.text.trim().length > 0
    );
  }, [boardObjects]);

  const [selectedObjectId, setSelectedObjectId] = useState<string>('');
  const [campaignTask, setCampaignTask] = useState<string>(
    'Sahayak AI पे अपने Child Secure product पे कोई भी एक सवाल पूछ के अपडेट करना'
  );
  const [isPolishingTask, setIsPolishingTask] = useState(false);
  const [contactsText, setContactsText] = useState<string>(DEFAULT_10_CONTACTS);
  const [intervalMinutes, setIntervalMinutes] = useState<number>(60);
  const [maxAttempts, setMaxAttempts] = useState<number>(6);
  const [isCreatingCampaign, setIsCreatingCampaign] = useState(false);
  const [isRunningRound, setIsRunningRound] = useState(false);
  const [lastSpokenPreview, setLastSpokenPreview] = useState<string | null>(null);

  // 100% Real Human Voice Recording for Round 1 Opening
  const [isRecordingTaskVoice, setIsRecordingTaskVoice] = useState(false);
  const [taskVoiceClipId, setTaskVoiceClipId] = useState<string>('');
  const [taskVoiceUrl, setTaskVoiceUrl] = useState<string | null>(null);
  const [isUploadingTaskVoice, setIsUploadingTaskVoice] = useState(false);
  const taskRecorderRef = useRef<MediaRecorder | null>(null);

  // Single 1-on-1 Call Simulator State
  const [recipientName, setRecipientName] = useState<string>('Rahul');
  const [recipientPhone, setRecipientPhone] = useState<string>('+91 9876543210');
  const [callActive, setCallActive] = useState(false);
  const [callId, setCallId] = useState('');
  const [callStartedAt, setCallStartedAt] = useState<number>(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [turns, setTurns] = useState<VoiceTurnMessage[]>([]);
  const [latestDecision, setLatestDecision] = useState<VoiceDecisionPayload | null>(null);
  const [isThinking, setIsThinking] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isListeningMic, setIsListeningMic] = useState(false);
  const [draftReply, setDraftReply] = useState('');
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Voice Clone Recorder State
  const [isRecordingClone, setIsRecordingClone] = useState(false);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [isUploadingClone, setIsUploadingClone] = useState(false);
  const [cloneMessage, setCloneMessage] = useState<string | null>(null);

  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const speechRecRef = useRef<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const callActiveRef = useRef(false);

  useEffect(() => {
    callActiveRef.current = callActive;
  }, [callActive]);

  useEffect(() => {
    localStorage.setItem('mwb_voice_owner', ownerName);
    localStorage.setItem('mwb_owner_mobile', ownerMobile);
    localStorage.setItem('mwb_eleven_key', elevenLabsKey);
    localStorage.setItem('mwb_eleven_voice_id', elevenLabsVoiceId);
    localStorage.setItem('mwb_gemini_key', geminiApiKey);
    localStorage.setItem('mwb_sarvam_key', sarvamApiKey);
    localStorage.setItem('mwb_twilio_sid', twilioAccountSid);
    localStorage.setItem('mwb_twilio_token', twilioAuthToken);
    localStorage.setItem('mwb_twilio_from', twilioFromNumber);
    localStorage.setItem('mwb_bolna_key', bolnaApiKey);
    localStorage.setItem('mwb_bolna_agent', bolnaAgentId);
    localStorage.setItem('mwb_voice_webhook', ownerWebhookUrl);
  }, [
    ownerName,
    ownerMobile,
    elevenLabsKey,
    elevenLabsVoiceId,
    geminiApiKey,
    sarvamApiKey,
    twilioAccountSid,
    twilioAuthToken,
    twilioFromNumber,
    bolnaApiKey,
    bolnaAgentId,
    ownerWebhookUrl,
  ]);

  useEffect(() => {
    if (!isOpen) {
      stopAllAudioAndMic();
      setCallActive(false);
      return;
    }
    refreshServerStatus();
    if (initialBoardObjectId) {
      setSelectedObjectId(initialBoardObjectId);
      const found = boardObjects.find((o) => o.id === initialBoardObjectId);
      if (found && 'text' in found && found.text) {
        const firstLine = found.text.split('\n')[0].trim();
        if (firstLine) setCampaignTask(firstLine);
      }
    } else if (taskCandidates.length > 0 && !selectedObjectId) {
      setSelectedObjectId(taskCandidates[0].id);
      const firstLine = taskCandidates[0].text.split('\n')[0].trim();
      if (firstLine) setCampaignTask(firstLine);
    }
  }, [isOpen, initialBoardObjectId]);

  // Auto-refresh active campaign status every 15s while modal is open
  useEffect(() => {
    if (!isOpen) return;
    const poll = window.setInterval(() => {
      refreshServerStatus();
    }, 15000);
    return () => window.clearInterval(poll);
  }, [isOpen]);

  useEffect(() => {
    if (!callActive || !callStartedAt) return;
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - callStartedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callActive, callStartedAt]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns, isThinking]);

  const refreshServerStatus = async () => {
    try {
      const resp = await fetch('/api/voice-desk/status');
      if (!resp.ok) return;
      const data = await resp.json();
      setPausedByTokenControl(Boolean(data.pausedByTokenControl));
      setHasServerGeminiKey(Boolean(data.hasServerGeminiKey));
      setHasServerElevenKey(Boolean(data.hasServerElevenLabsKey));
      setHasServerSarvamKey(Boolean(data.hasServerSarvamKey));
      if (data.defaultVoiceId && !elevenLabsVoiceId) {
        setElevenLabsVoiceId(data.defaultVoiceId);
      }
      const list: VoiceCampaign[] = Array.isArray(data.campaigns) ? data.campaigns : [];
      setCampaigns(list);
      if (!activeCampaignId && list.length > 0) {
        setActiveCampaignId(list[0].id);
      }
      setRecentCalls(Array.isArray(data.recentCalls) ? data.recentCalls : []);
      setScheduledFollowups(Array.isArray(data.scheduledFollowups) ? data.scheduledFollowups : []);
    } catch (_err) {}
  };

  const stopAllAudioAndMic = () => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current = null;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setIsSpeaking(false);
    if (speechRecRef.current) {
      try {
        speechRecRef.current.stop();
      } catch (_e) {}
      speechRecRef.current = null;
    }
    setIsListeningMic(false);
  };

  const interruptAgentSpeech = () => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current = null;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setIsSpeaking(false);
  };

  const speakHinglishText = async (text: string) => {
    interruptAgentSpeech();
    setIsSpeaking(true);

    const hasAnyNeuralVoice =
      ((elevenLabsKey.trim() || hasServerElevenKey) && elevenLabsVoiceId.trim()) ||
      Boolean(sarvamApiKey.trim() || hasServerSarvamKey) ||
      Boolean(geminiApiKey.trim() || hasServerGeminiKey);

    if (hasAnyNeuralVoice) {
      try {
        const resp = await fetch('/api/voice-desk/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            elevenLabsApiKey: elevenLabsKey.trim(),
            voiceId: elevenLabsVoiceId.trim(),
            sarvamApiKey: sarvamApiKey.trim(),
            geminiApiKey: geminiApiKey.trim(),
          }),
        });
        if (resp.ok) {
          const providerHeader = resp.headers.get('X-Voice-Provider') || 'neural-voice';
          setActiveVoiceProvider(providerHeader);
          const blob = await resp.blob();
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          audioPlayerRef.current = audio;
          audio.onended = () => {
            setIsSpeaking(false);
            URL.revokeObjectURL(url);
          };
          audio.onerror = () => {
            setIsSpeaking(false);
            URL.revokeObjectURL(url);
          };
          await audio.play();
          return;
        }
      } catch (_e) {}
    }

    setActiveVoiceProvider('browser-fallback');
    if ('speechSynthesis' in window) {
      const utter = new SpeechSynthesisUtterance(text);
      const voices = window.speechSynthesis.getVoices();
      const indianVoice =
        voices.find((v) => /hi-IN|Hindi/i.test(`${v.lang} ${v.name}`)) ||
        voices.find((v) => /en-IN|India/i.test(`${v.lang} ${v.name}`));
      if (indianVoice) {
        utter.voice = indianVoice;
        utter.lang = indianVoice.lang;
      } else {
        utter.lang = 'en-IN';
      }
      utter.rate = 1.0;
      utter.onend = () => setIsSpeaking(false);
      utter.onerror = () => setIsSpeaking(false);
      window.speechSynthesis.speak(utter);
    } else {
      setIsSpeaking(false);
    }
  };

  // Save all 3 unified engine keys to Vultr Cloud Server (`data/voice-config.json`)
  const handleSaveAllToVultrCloud = async () => {
    setIsSavingCloudConfig(true);
    setCloudSaveMsg(null);
    try {
      const resp = await fetch('/api/voice-desk/save-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerName,
          ownerMobile,
          geminiApiKey,
          elevenLabsApiKey: elevenLabsKey,
          elevenLabsVoiceId,
          sarvamApiKey,
          bolnaApiKey,
          bolnaAgentId,
          twilioAccountSid,
          twilioAuthToken,
          twilioFromNumber: twilioFromNumber || ownerMobile,
          ownerWebhookUrl,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setCloudSaveMsg(`Error: ${data.error || 'Could not save config'}`);
      } else {
        const eng = data.connectedEngines || {};
        setCloudSaveMsg(
          `Saved to Vultr Cloud! Neural Voice: ${eng.voiceCloneOrNeuralTts ? 'ON' : 'Add Key'} | Hinglish Brain: ${
            eng.geminiHinglishBrain ? 'Gemini 2.5' : 'Offline Rules'
          } | Cloud Carrier: ${eng.cloudTelecomCarrier ? 'Connected' : 'Pending'}`
        );
        refreshServerStatus();
      }
    } catch (err: any) {
      setCloudSaveMsg(err?.message || 'Save failed');
    } finally {
      setIsSavingCloudConfig(false);
    }
  };

  // Record 100% Real Human Voice for Round 1 Opening (Zero AI Feel!)
  const startRecordingRealTaskVoice = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
        if (taskVoiceUrl) URL.revokeObjectURL(taskVoiceUrl);
        setTaskVoiceUrl(URL.createObjectURL(blob));
        setIsUploadingTaskVoice(true);
        try {
          const b64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
          const up = await fetch('/api/voice-desk/upload-task-voice', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audioBase64: b64, mimeType: blob.type || 'audio/webm' }),
          });
          const data = await up.json();
          if (up.ok && data.clipId) {
            setTaskVoiceClipId(data.clipId);
          }
        } catch (_e) {}
        setIsUploadingTaskVoice(false);
      };
      taskRecorderRef.current = rec;
      rec.start();
      setIsRecordingTaskVoice(true);
    } catch (_e) {
      setStatusBanner('Microphone access denied for real voice recording.');
    }
  };

  const stopRecordingRealTaskVoice = () => {
    if (taskRecorderRef.current && taskRecorderRef.current.state !== 'inactive') {
      taskRecorderRef.current.stop();
    }
    setIsRecordingTaskVoice(false);
  };

  // Sync Campaign Progress to Linked Board Sticky Note
  const syncCampaignProgressToBoard = (camp: VoiceCampaign) => {
    if (!camp.boardObjectId) return;
    const total = camp.contacts.length;
    const confirmedCount = camp.contacts.filter((c) => c.status === 'confirmed').length;
    const blockedCount = camp.contacts.filter((c) => c.status === 'blocked').length;
    const pendingCount = total - confirmedCount - blockedCount;

    const color: BoardColorKey =
      confirmedCount === total ? 'emerald' : blockedCount > 0 ? 'rose' : 'orange';
    const summaryLine = `[Cloud Campaign]: ${confirmedCount}/${total} Confirmed | ${pendingCount} in ${camp.intervalMinutes}m Loop`;
    onApplyOutcomeToSticky(camp.boardObjectId, color, summaryLine);
  };

  // Launch 10+ Person Campaign & Start Hourly Auto-Followup Loop on Cloud
  const handleCreateCampaign = async () => {
    setStatusBanner(null);
    const parsedContacts = contactsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, i) => {
        const parts = line.split(/[,|\t-]+/);
        if (parts.length >= 2) {
          const phonePart = parts[parts.length - 1].trim();
          const namePart = parts.slice(0, -1).join(' ').trim();
          return { name: namePart || `Person ${i + 1}`, phone: phonePart };
        }
        return { name: `Person ${i + 1}`, phone: line };
      });

    if (parsedContacts.length === 0) {
      setStatusBanner('Enter at least 1 person with Name, Mobile Number.');
      return;
    }

    setIsCreatingCampaign(true);
    try {
      const resp = await fetch('/api/voice-desk/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskTitle: campaignTask.trim(),
          ownerName,
          boardObjectId: selectedObjectId || undefined,
          intervalMinutes,
          maxAttempts,
          cloudProvider: 'auto',
          customOpeningClipId: taskVoiceClipId || undefined,
          contacts: parsedContacts,
          bolnaApiKey: bolnaApiKey.trim(),
          bolnaAgentId: bolnaAgentId.trim(),
          twilioAccountSid: twilioAccountSid.trim(),
          twilioAuthToken: twilioAuthToken.trim(),
          twilioFromNumber: twilioFromNumber.trim() || ownerMobile.trim(),
          publicBaseUrl: window.location.origin,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setStatusBanner(data.error || 'Could not start campaign.');
        return;
      }

      setCampaigns(data.campaigns || []);
      if (data.campaign?.id) {
        setActiveCampaignId(data.campaign.id);
        const firstPerson = data.campaign.contacts?.[0]?.name || 'भाई';
        const sampleOpening = `अरे हाँ ${firstPerson}, ${ownerName} के ऑफिस डेस्क से कॉल था... सुनो यार, आज ना — ${data.campaign.taskTitle}... ये एक बार करके अपडेट कन्फर्म कर देना यार।`;
        setLastSpokenPreview(sampleOpening);
        if (taskVoiceUrl) {
          const audio = new Audio(taskVoiceUrl);
          audio.play().catch(() => {});
        } else {
          speakHinglishText(sampleOpening);
        }
      }
    } catch (err: any) {
      setStatusBanner(err?.message || 'Error launching campaign.');
    } finally {
      setIsCreatingCampaign(false);
    }
  };

  // Trigger Next Hourly Follow-Up Round ("Kar liya kya?") for all unconfirmed contacts
  const handleRunHourlyRoundNow = async (camp: VoiceCampaign) => {
    setIsRunningRound(true);
    setStatusBanner(null);
    try {
      const resp = await fetch(`/api/voice-desk/campaigns/${camp.id}/run-followup-round`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bolnaApiKey: bolnaApiKey.trim(),
          bolnaAgentId: bolnaAgentId.trim(),
          twilioAccountSid: twilioAccountSid.trim(),
          twilioAuthToken: twilioAuthToken.trim(),
          twilioFromNumber: twilioFromNumber.trim() || ownerMobile.trim(),
          publicBaseUrl: window.location.origin,
        }),
      });
      const data = await resp.json();
      if (resp.ok) {
        setCampaigns(data.campaigns || []);
        const pendingFirst = data.campaign?.contacts?.find(
          (c: any) => c.status !== 'confirmed' && c.status !== 'opted_out'
        );
        if (pendingFirst) {
          const followupLine = `Haan ${pendingFirst.name}, ${ownerName} ke desk se Round ${pendingFirst.attempts} follow-up call hai — "${camp.taskTitle}" wala kaam kar liya kya?`;
          setLastSpokenPreview(followupLine);
          speakHinglishText(followupLine);
        }
      } else {
        setStatusBanner(data.error || 'Could not trigger follow-up round.');
      }
    } catch (err: any) {
      setStatusBanner(err?.message || 'Follow-up round error.');
    } finally {
      setIsRunningRound(false);
    }
  };

  // Process a person's reply in the 10-person campaign ("Haan kar liya" vs "Abhi nahi hua")
  const handleCampaignContactReply = async (
    campId: string,
    contactId: string,
    utterance: string
  ) => {
    try {
      const resp = await fetch(
        `/api/voice-desk/campaigns/${campId}/contact/${contactId}/reply`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userUtterance: utterance,
            geminiApiKey: geminiApiKey.trim(),
            preferOfflineEco,
          }),
        }
      );
      const data = await resp.json();
      if (!resp.ok) {
        setStatusBanner(data.error || 'Failed to update contact status.');
        return;
      }
      setCampaigns(data.campaigns || []);
      if (data.decisionPayload?.replyHinglish) {
        setLastSpokenPreview(data.decisionPayload.replyHinglish);
        speakHinglishText(data.decisionPayload.replyHinglish);
      }
      if (data.campaign) {
        syncCampaignProgressToBoard(data.campaign);
      }
    } catch (_err) {}
  };

  const handleToggleOrDeleteCampaign = async (campId: string, action?: 'delete') => {
    try {
      const resp = await fetch(`/api/voice-desk/campaigns/${campId}/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const data = await resp.json();
      if (resp.ok) {
        const nextList: VoiceCampaign[] = data.campaigns || [];
        setCampaigns(nextList);
        if (action === 'delete' && activeCampaignId === campId) {
          setActiveCampaignId(nextList[0]?.id || '');
        }
      }
    } catch (_e) {}
  };

  // Request Twilio OTP Caller ID Verification Call to Owner's Mobile
  const handleRequestOtpCallerId = async () => {
    setIsRequestingOtp(true);
    setOtpStatusMsg(null);
    setOtpValidationCode(null);
    try {
      const resp = await fetch('/api/voice-desk/twilio/verify-caller-id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: ownerMobile,
          friendlyName: `${ownerName} Cloud Desk`,
          twilioAccountSid: twilioAccountSid.trim(),
          twilioAuthToken: twilioAuthToken.trim(),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setOtpStatusMsg(data.error || 'OTP request failed.');
      } else {
        setOtpValidationCode(String(data.validationCode || ''));
        setTwilioFromNumber(data.phoneNumber || ownerMobile);
        setOtpStatusMsg(data.note);
      }
    } catch (err: any) {
      setOtpStatusMsg(err?.message || 'OTP request error.');
    } finally {
      setIsRequestingOtp(false);
    }
  };

  // 1-on-1 Simulator Functions
  const toggleMicListening = () => {
    if (isListeningMic) {
      speechRecRef.current?.stop?.();
      speechRecRef.current = null;
      setIsListeningMic(false);
      return;
    }
    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      setStatusBanner('Use Chrome/Edge for live mic STT, or click any Hinglish button below.');
      return;
    }
    interruptAgentSpeech();
    const rec = new SpeechRec();
    rec.lang = 'hi-IN';
    rec.interimResults = true;
    rec.onstart = () => setIsListeningMic(true);
    rec.onresult = (ev: any) => {
      interruptAgentSpeech();
      let t = '';
      let final = false;
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        t += ev.results[i][0].transcript;
        if (ev.results[i].isFinal) final = true;
      }
      setDraftReply(t);
      if (final && t.trim()) {
        setDraftReply('');
        handleSingleRecipientReply(t.trim());
      }
    };
    rec.onerror = () => setIsListeningMic(false);
    rec.onend = () => setIsListeningMic(false);
    speechRecRef.current = rec;
    rec.start();
  };

  const startSingleCall = async () => {
    setStatusBanner(null);
    setLatestDecision(null);
    const taskText = campaignTask.trim() || 'Task Follow-Up';
    const rName = recipientName.trim() || 'Rahul';
    setCallId(`call_${Date.now()}`);
    setCallStartedAt(Date.now());
    setElapsedSeconds(0);
    setCallActive(true);

    try {
      const resp = await fetch('/api/voice-desk/opening', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerName,
          recipientName: rName,
          taskTitle: taskText,
          attemptNumber: 1,
          intervalMinutes,
        }),
      });
      const data = await resp.json();
      const openingText = data.openingHinglish;
      setTurns([
        {
          id: `t_${Date.now()}`,
          speaker: 'agent',
          text: openingText,
          timestamp: Date.now(),
        },
      ]);
      await speakHinglishText(openingText);
    } catch (_e) {}
  };

  const handleSingleRecipientReply = async (utteranceText: string) => {
    const clean = utteranceText.trim();
    if (!clean || !callActiveRef.current) return;
    interruptAgentSpeech();

    const userTurn: VoiceTurnMessage = {
      id: `u_${Date.now()}`,
      speaker: 'recipient',
      text: clean,
      timestamp: Date.now(),
    };
    const updatedTurns = [...turns, userTurn];
    setTurns(updatedTurns);
    setIsThinking(true);

    try {
      const resp = await fetch('/api/voice-desk/turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerName,
          recipientName: recipientName.trim() || 'Rahul',
          taskTitle: campaignTask.trim() || 'Pending Task',
          userUtterance: clean,
          priorTurns: updatedTurns,
          geminiApiKey: geminiApiKey.trim(),
          preferOfflineEco,
          intervalMinutes,
        }),
      });
      const decisionPayload: VoiceDecisionPayload = await resp.json();
      setLatestDecision(decisionPayload);
      const agentTurn: VoiceTurnMessage = {
        id: `a_${Date.now()}`,
        speaker: 'agent',
        text: decisionPayload.replyHinglish,
        timestamp: Date.now(),
        decisionAfterTurn: decisionPayload.decision,
      };
      const nextTurns = [...updatedTurns, agentTurn];
      setTurns(nextTurns);
      setIsThinking(false);
      await speakHinglishText(decisionPayload.replyHinglish);

      if (decisionPayload.shouldEndCall) {
        setCallActive(false);
        if (selectedObjectId && decisionPayload.decision !== 'in_progress') {
          const meta = DECISION_META[decisionPayload.decision];
          onApplyOutcomeToSticky(
            selectedObjectId,
            meta.boardColor,
            `${meta.iconPrefix} ${recipientName}: ${decisionPayload.summaryForOwner}`
          );
        }
        await fetch('/api/voice-desk/complete-call', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            record: {
              callId: callId || `call_${Date.now()}`,
              boardObjectId: selectedObjectId || undefined,
              taskTitle: campaignTask.trim(),
              recipientName,
              recipientPhone,
              transport: 'browser_simulator',
              decision: decisionPayload.decision,
              summaryForOwner: decisionPayload.summaryForOwner,
              committedEta: decisionPayload.committedEta,
              blockerReason: decisionPayload.blockerReason,
              durationSeconds: Math.max(1, elapsedSeconds),
              startedAt: callStartedAt || Date.now(),
              endedAt: Date.now(),
              turns: nextTurns,
            },
            ownerWebhookUrl,
          }),
        });
        refreshServerStatus();
      }
    } catch (_e) {
      setIsThinking(false);
    }
  };

  // Voice Clone Sample Recorder
  const startRecordingVoiceSample = async () => {
    setCloneMessage(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        setRecordedBlob(blob);
        if (recordedUrl) URL.revokeObjectURL(recordedUrl);
        setRecordedUrl(URL.createObjectURL(blob));
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecordingClone(true);
    } catch (_err) {
      setCloneMessage('Microphone access denied.');
    }
  };

  const stopRecordingVoiceSample = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecordingClone(false);
  };

  const uploadInstantVoiceClone = async () => {
    if (!recordedBlob) return;
    if (!elevenLabsKey.trim() && !hasServerElevenKey) {
      setCloneMessage('Paste your ElevenLabs API Key first.');
      return;
    }
    setIsUploadingClone(true);
    setCloneMessage(null);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(recordedBlob);
      });
      const resp = await fetch('/api/voice-desk/clone-voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          voiceName: `${ownerName} Hinglish Cloud Voice`,
          audioBase64: base64,
          mimeType: recordedBlob.type || 'audio/webm',
          elevenLabsApiKey: elevenLabsKey.trim(),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setCloneMessage(`Error: ${data.error}`);
      } else {
        setElevenLabsVoiceId(data.voiceId);
        setCloneMessage(`Cloned Voice Ready! Voice ID: ${data.voiceId}`);
      }
    } catch (err: any) {
      setCloneMessage(err?.message || 'Upload error');
    } finally {
      setIsUploadingClone(false);
    }
  };

  if (!isOpen) return null;

  const activeCampaign = campaigns.find((c) => c.id === activeCampaignId) || campaigns[0] || null;
  const usingElevenLabs = Boolean(
    (elevenLabsKey.trim() || hasServerElevenKey) && elevenLabsVoiceId.trim()
  );
  const usingGemini = Boolean((geminiApiKey.trim() || hasServerGeminiKey) && !preferOfflineEco);

  return (
    <div
      id="voice-followup-desk-modal"
      className="fixed inset-0 z-[120] bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
    >
      <div className="bg-white w-full max-w-6xl rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[93vh]">
        {/* Header */}
        <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-400/30 flex items-center justify-center text-emerald-300">
              <PhoneCall className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm sm:text-base font-semibold tracking-tight">
                  {ownerName}&apos;s 24&times;7 Cloud Voice Campaign &amp; Hourly Follow-Up System
                </h2>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-emerald-300 border border-slate-700">
                  100% Cloud (Zero Dongle)
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Calls 10+ people in your Hinglish voice, records confirmations, and auto-calls
                unconfirmed contacts every 1 hour (&ldquo;Kar liya kya?&rdquo;)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="px-5 pt-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0 flex-wrap">
          <div className="flex items-center gap-1 overflow-x-auto">
            <button
              type="button"
              onClick={() => setActiveTab('campaign')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                activeTab === 'campaign'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              <span>10+ People Hourly Campaign ({campaigns.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('single')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                activeTab === 'single'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Phone className="w-3.5 h-3.5" />
              <span>1-on-1 Live Voice Test</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('setup')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                activeTab === 'setup'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Settings2 className="w-3.5 h-3.5" />
              <span>OTP Mobile Setup &amp; Cloned Voice</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('logs');
                refreshServerStatus();
              }}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
                activeTab === 'logs'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Call History ({recentCalls.length})</span>
            </button>
          </div>

          <div className="flex items-center gap-2 pb-2 text-[11px]">
            <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-medium">
              Voice:{' '}
              {activeVoiceProvider
                ? activeVoiceProvider
                : usingElevenLabs
                  ? 'ElevenLabs Clone v2'
                  : sarvamApiKey.trim() || hasServerSarvamKey
                    ? 'Sarvam Bulbul v3'
                    : usingGemini
                      ? 'Gemini 2.5 Native Audio'
                      : 'Add Key (Tab 3)'}
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200 font-medium">
              Brain: {usingGemini ? 'Gemini 2.5 Flash' : 'Hinglish Rules'}
            </span>
            {pausedByTokenControl && (
              <span className="px-2 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-200 font-semibold">
                Paused in token-control.json
              </span>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 bg-white">
          {statusBanner && (
            <div className="mb-4 px-3.5 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
                <span>{statusBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setStatusBanner(null)}
                className="text-amber-700 font-semibold cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* TAB 1: 10+ PEOPLE BATCH CAMPAIGN & HOURLY AUTO-FOLLOWUP */}
          {activeTab === 'campaign' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Left: Create Multi-Person Campaign */}
              <div className="lg:col-span-5 bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3.5">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Assign Task to 10+ People (24&times;7 Cloud Loop)
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    System calls everyone, marks confirmed people Done, and re-calls remaining
                    people every 1 hour automatically.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    1. Link Board Sticky Note (Auto-Syncs Count)
                  </label>
                  <select
                    value={selectedObjectId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setSelectedObjectId(id);
                      const sticky = taskCandidates.find((s) => s.id === id);
                      if (sticky) {
                        const firstLine = sticky.text.split('\n')[0].trim();
                        if (firstLine) setCampaignTask(firstLine);
                      }
                    }}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                  >
                    <option value="">-- Standalone Cloud Campaign --</option>
                    {taskCandidates.map((s) => (
                      <option key={s.id} value={s.id}>
                        [{s.color.toUpperCase()}] {s.text.replace(/\s+/g, ' ').slice(0, 55)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <label className="text-xs font-semibold text-slate-700">
                      2. Kya Task / Test Karwana Hai? (Hinglish)
                    </label>
                    <button
                      type="button"
                      disabled={isPolishingTask}
                      onClick={async () => {
                        setIsPolishingTask(true);
                        try {
                          const resp = await fetch('/api/voice-desk/polish-command', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              rawDictation: campaignTask,
                              ownerName,
                              geminiApiKey: geminiApiKey.trim(),
                            }),
                          });
                          const data = await resp.json();
                          if (resp.ok && data.cleanTask) {
                            setCampaignTask(data.cleanTask);
                            if (data.smoothCallScript) {
                              setLastSpokenPreview(data.smoothCallScript);
                              speakHinglishText(data.smoothCallScript);
                            }
                          }
                        } catch (_e) {}
                        setIsPolishingTask(false);
                      }}
                      className="text-[11px] font-semibold text-emerald-700 hover:underline cursor-pointer"
                      title="Removes stutters/hesitations ('kya naam se...') and creates a smooth casual Hinglish call line"
                    >
                      {isPolishingTask ? 'Syncing...' : 'Auto-Smooth Hesitation'}
                    </button>
                  </div>
                  <input
                    type="text"
                    value={campaignTask}
                    onChange={(e) => setCampaignTask(e.target.value)}
                    placeholder="Paste rough Hindi/Hinglish dictation & click Auto-Smooth..."
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    3. People List — 1 Per Line (Name, 10-Digit Mobile)
                  </label>
                  <textarea
                    rows={6}
                    value={contactsText}
                    onChange={(e) => setContactsText(e.target.value)}
                    placeholder="Rahul, 9876543210&#10;Amit, 9811122233"
                    className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg leading-relaxed"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Repeat Follow-Up Interval
                    </label>
                    <select
                      value={intervalMinutes}
                      onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                      className="w-full px-2.5 py-2 text-xs bg-white border border-slate-300 rounded-lg font-medium"
                    >
                      <option value={60}>Every 1 Hour (60 min)</option>
                      <option value={30}>Every 30 Minutes</option>
                      <option value={15}>Every 15 Minutes</option>
                      <option value={120}>Every 2 Hours</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Max Hourly Retries
                    </label>
                    <select
                      value={maxAttempts}
                      onChange={(e) => setMaxAttempts(Number(e.target.value))}
                      className="w-full px-2.5 py-2 text-xs bg-white border border-slate-300 rounded-lg font-medium"
                    >
                      <option value={4}>Up to 4 Calls</option>
                      <option value={6}>Up to 6 Calls</option>
                      <option value={8}>Up to 8 Calls</option>
                      <option value={10}>Up to 10 Calls</option>
                    </select>
                  </div>
                </div>

                {/* Optional: Record 100% Real Human Voice for Round 1 (Zero AI Feel!) */}
                <div className="p-2.5 rounded-lg bg-white border border-emerald-200 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-emerald-900">
                      Optional: Record Your 100% Real Voice for Round 1
                    </span>
                    {!isRecordingTaskVoice ? (
                      <button
                        type="button"
                        onClick={startRecordingRealTaskVoice}
                        className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        <Mic className="w-3 h-3" /> Record Real Audio
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={stopRecordingRealTaskVoice}
                        className="px-2.5 py-1 rounded-md bg-slate-900 text-white text-[11px] font-semibold flex items-center gap-1 animate-pulse cursor-pointer"
                      >
                        <Square className="w-3 h-3" /> Stop
                      </button>
                    )}
                  </div>
                  {taskVoiceUrl && (
                    <div className="flex items-center justify-between gap-2">
                      <audio src={taskVoiceUrl} controls className="h-7 flex-1" />
                      <span className="text-[10px] font-semibold text-emerald-700 shrink-0">
                        {isUploadingTaskVoice
                          ? 'Uploading...'
                          : taskVoiceClipId
                            ? 'Real Voice Attached!'
                            : 'Ready'}
                      </span>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  disabled={isCreatingCampaign}
                  onClick={handleCreateCampaign}
                  className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <PhoneCall className="w-4 h-4" />
                  <span>
                    {isCreatingCampaign
                      ? 'Starting Cloud Campaign...'
                      : 'Start Multi-Person Call & 1-Hour Loop'}
                  </span>
                </button>
              </div>

              {/* Right: Active Campaign Tracker & Live Hourly Loop Controls */}
              <div className="lg:col-span-7 border border-slate-200 rounded-xl flex flex-col overflow-hidden bg-white">
                {!activeCampaign ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-center p-10 text-slate-500">
                    <Users className="w-9 h-9 text-slate-300 mb-2" />
                    <p className="text-sm font-semibold text-slate-700">
                      No Active Multi-Person Campaign Yet
                    </p>
                    <p className="text-xs text-slate-500 mt-1 max-w-md">
                      10 logon ki list left side mein ready hai — bas &ldquo;Start Multi-Person Call
                      &amp; 1-Hour Loop&rdquo; dabayein aur dekhein kaise jo confirm karta jaye woh
                      rukta jayega aur baaki logon ko har 1 ghante mein call jayegi!
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Campaign Selector & Summary Header */}
                    <div className="px-4 py-3 bg-slate-900 text-white flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <select
                          value={activeCampaign.id}
                          onChange={(e) => setActiveCampaignId(e.target.value)}
                          className="bg-slate-800 text-white text-xs font-semibold px-2.5 py-1.5 rounded-lg border border-slate-700 max-w-[260px]"
                        >
                          {campaigns.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.taskTitle.slice(0, 36)} ({c.contacts.length} people)
                            </option>
                          ))}
                        </select>
                        <span
                          className={`text-[10px] uppercase font-mono px-2 py-0.5 rounded ${
                            activeCampaign.status === 'completed'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : activeCampaign.status === 'paused'
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-sky-500/20 text-sky-300'
                          }`}
                        >
                          {activeCampaign.status}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isRunningRound || activeCampaign.status === 'completed'}
                          onClick={() => handleRunHourlyRoundNow(activeCampaign)}
                          title="Simulate/Trigger next 1-hour follow-up call ('Kar liya kya?') for remaining unconfirmed people right now"
                          className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Trigger Next 1h Follow-Up Now</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleOrDeleteCampaign(activeCampaign.id)}
                          className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                          title={activeCampaign.status === 'paused' ? 'Resume Loop' : 'Pause Loop'}
                        >
                          {activeCampaign.status === 'paused' ? (
                            <Play className="w-3.5 h-3.5" />
                          ) : (
                            <Pause className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleOrDeleteCampaign(activeCampaign.id, 'delete')}
                          className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-600 text-slate-300 hover:text-white cursor-pointer"
                          title="Delete Campaign"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Progress Stats Strip */}
                    {(() => {
                      const total = activeCampaign.contacts.length;
                      const confirmed = activeCampaign.contacts.filter(
                        (c) => c.status === 'confirmed'
                      ).length;
                      const pending = activeCampaign.contacts.filter(
                        (c) => c.status === 'followup_scheduled' || c.status === 'queued'
                      ).length;
                      const blocked = activeCampaign.contacts.filter(
                        (c) => c.status === 'blocked'
                      ).length;
                      const pct = total > 0 ? Math.round((confirmed / total) * 100) : 0;

                      return (
                        <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold text-slate-800">
                              Confirmed: {confirmed} / {total} ({pct}%)
                            </span>
                            <span className="text-slate-600">
                              In {activeCampaign.intervalMinutes}m Loop: <strong>{pending}</strong>{' '}
                              | Blocked: <strong>{blocked}</strong>
                            </span>
                          </div>
                          <div className="w-full h-2 rounded-full bg-slate-200 overflow-hidden">
                            <div
                              className="h-full bg-emerald-600 transition-all duration-300"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })()}

                    {/* Last Spoken Hinglish Audio Preview Bar */}
                    {lastSpokenPreview && (
                      <div className="px-4 py-2 bg-emerald-50/70 border-b border-emerald-200 text-xs text-emerald-950 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <Volume2 className="w-4 h-4 text-emerald-600 shrink-0" />
                          <span className="truncate italic">&ldquo;{lastSpokenPreview}&rdquo;</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => speakHinglishText(lastSpokenPreview)}
                          className="text-[11px] font-semibold text-emerald-700 hover:underline shrink-0 cursor-pointer"
                        >
                          Replay Voice
                        </button>
                      </div>
                    )}

                    {/* Per-Person Contact Rows */}
                    <div className="flex-1 overflow-y-auto divide-y divide-slate-100 max-h-[360px]">
                      {activeCampaign.contacts.map((ct) => {
                        const badge = CONTACT_STATUS_BADGE[ct.status];
                        return (
                          <div
                            key={ct.id}
                            className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 hover:bg-slate-50/80"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-xs font-semibold text-slate-900">
                                  {ct.name}
                                </span>
                                <span className="text-[11px] font-mono text-slate-500">
                                  {ct.phone}
                                </span>
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                                  Round {ct.attempts}
                                </span>
                                <span
                                  className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${badge.cls}`}
                                >
                                  {badge.text}
                                </span>
                              </div>
                              {ct.summaryNote && (
                                <p className="text-[11px] text-slate-500 mt-0.5 truncate">
                                  {ct.summaryNote}
                                </p>
                              )}
                            </div>

                            {/* Quick Live Reply Buttons for Testing / Manual Update */}
                            <div className="flex items-center gap-1 shrink-0">
                              {ct.status !== 'confirmed' && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleCampaignContactReply(
                                        activeCampaign.id,
                                        ct.id,
                                        'Haan bhai test kar liya hai, confirm hai!'
                                      )
                                    }
                                    className="px-2 py-1 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-semibold cursor-pointer"
                                    title="Person says: Haan kar liya! (Stops hourly calls)"
                                  >
                                    &ldquo;Kar Liya&rdquo;
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleCampaignContactReply(
                                        activeCampaign.id,
                                        ct.id,
                                        'Abhi nahi hua bhai, thodi der mein karta hoon'
                                      )
                                    }
                                    className="px-2 py-1 rounded bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-semibold cursor-pointer"
                                    title="Person says: Abhi nahi hua (Calls again in 1 hour)"
                                  >
                                    &ldquo;Abhi Nahi&rdquo;
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleCampaignContactReply(
                                        activeCampaign.id,
                                        ct.id,
                                        'Bhai stuck hoon, login OTP chahiye'
                                      )
                                    }
                                    className="px-2 py-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-800 border border-rose-200 text-[11px] font-semibold cursor-pointer"
                                    title="Person is blocked / needs help"
                                  >
                                    &ldquo;Stuck&rdquo;
                                  </button>
                                </>
                              )}
                              {ct.status === 'confirmed' && (
                                <span className="text-xs text-emerald-600 font-semibold flex items-center gap-1">
                                  <CheckCircle2 className="w-4 h-4" /> Done
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: 1-ON-1 LIVE VOICE CALL SIMULATOR */}
          {activeTab === 'single' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className="lg:col-span-5 bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3.5">
                <h3 className="text-sm font-semibold text-slate-900">
                  1-on-1 Live Hinglish Call Simulator
                </h3>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Task / Test Instruction
                  </label>
                  <input
                    type="text"
                    value={campaignTask}
                    onChange={(e) => setCampaignTask(e.target.value)}
                    disabled={callActive}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Person Name
                    </label>
                    <input
                      type="text"
                      value={recipientName}
                      onChange={(e) => setRecipientName(e.target.value)}
                      disabled={callActive}
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Mobile (+91)
                    </label>
                    <input
                      type="text"
                      value={recipientPhone}
                      onChange={(e) => setRecipientPhone(e.target.value)}
                      disabled={callActive}
                      className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                {!callActive ? (
                  <button
                    type="button"
                    onClick={startSingleCall}
                    className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <PhoneCall className="w-4 h-4" />
                    <span>Start Live Hinglish Call</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      stopAllAudioAndMic();
                      setCallActive(false);
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <PhoneOff className="w-4 h-4" />
                    <span>End Call</span>
                  </button>
                )}

                {latestDecision && (
                  <div className="p-3 rounded-xl bg-white border border-slate-200 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-slate-500">Decision</span>
                      <span
                        className={`text-[11px] font-semibold px-2 py-0.5 rounded border ${
                          DECISION_META[latestDecision.decision].badgeClass
                        }`}
                      >
                        {DECISION_META[latestDecision.decision].label}
                      </span>
                    </div>
                    <p className="text-xs text-slate-800">{latestDecision.summaryForOwner}</p>
                    {latestDecision.shouldTransferToOwner && (
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-700">
                        <PhoneForwarded className="w-3.5 h-3.5" />
                        <span>Patching {ownerName} live...</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="lg:col-span-7 border border-slate-200 rounded-xl flex flex-col overflow-hidden bg-white min-h-[390px]">
                <div className="px-4 py-2.5 bg-slate-900 text-white flex items-center justify-between text-xs">
                  <span>
                    {callActive ? `Live Call with ${recipientName}` : 'Ready to Test'}
                  </span>
                  {callActive && (
                    <button
                      type="button"
                      onClick={toggleMicListening}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1 cursor-pointer ${
                        isListeningMic ? 'bg-rose-500 text-white' : 'bg-slate-800 text-slate-200'
                      }`}
                    >
                      {isListeningMic ? (
                        <>
                          <MicOff className="w-3.5 h-3.5" /> Listening...
                        </>
                      ) : (
                        <>
                          <Mic className="w-3.5 h-3.5" /> Speak as {recipientName}
                        </>
                      )}
                    </button>
                  )}
                </div>

                <div className="flex-1 p-4 space-y-2.5 overflow-y-auto max-h-[240px] bg-slate-50/50">
                  {turns.map((t) => (
                    <div
                      key={t.id}
                      className={`flex flex-col ${
                        t.speaker === 'agent' ? 'items-start' : 'items-end'
                      }`}
                    >
                      <span className="text-[10px] text-slate-400 mb-0.5">
                        {t.speaker === 'agent' ? `${ownerName}'s Desk` : recipientName}
                      </span>
                      <div
                        className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-xs ${
                          t.speaker === 'agent'
                            ? 'bg-white border border-slate-200 text-slate-800'
                            : 'bg-emerald-600 text-white'
                        }`}
                      >
                        {t.text}
                      </div>
                    </div>
                  ))}
                  {isThinking && (
                    <div className="text-xs text-slate-400 italic">Thinking in Hinglish...</div>
                  )}
                  <div ref={transcriptEndRef} />
                </div>

                <div className="p-3 bg-white border-t border-slate-200 space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_SCENARIOS.map((sc) => (
                      <button
                        key={sc.label}
                        type="button"
                        disabled={!callActive || isThinking}
                        onClick={() => handleSingleRecipientReply(sc.utterance)}
                        className="px-2.5 py-1 text-[11px] font-medium rounded-lg border border-slate-200 bg-slate-50 hover:bg-emerald-50 disabled:opacity-40 cursor-pointer"
                      >
                        {sc.label}
                      </button>
                    ))}
                  </div>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!draftReply.trim() || !callActive) return;
                      const txt = draftReply;
                      setDraftReply('');
                      handleSingleRecipientReply(txt);
                    }}
                    className="flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={draftReply}
                      onChange={(e) => setDraftReply(e.target.value)}
                      disabled={!callActive}
                      placeholder="Speak or type Hinglish reply..."
                      className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded-lg"
                    />
                    <button
                      type="submit"
                      disabled={!callActive || !draftReply.trim()}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" /> Reply
                    </button>
                  </form>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: ZERO-DONGLE OTP MOBILE NUMBER REGISTRATION & CLONED VOICE */}
          {activeTab === 'setup' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Left: OTP Mobile Registration & 100% Cloud Telephony */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3.5">
                <div className="flex items-start gap-2">
                  <ShieldCheck className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Zero-Dongle 100% Cloud Calling &amp; OTP Mobile Verification
                    </h3>
                    <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">
                      Verify your mobile via OTP on <strong>Twilio</strong> (triggers an instant
                      6-digit verification call to your phone), or connect{' '}
                      <strong>Bolna + Exotel/Plivo</strong> for a dedicated Indian{' '}
                      <code className="font-mono">+91</code> cloud line with Truecaller Business ID.
                    </p>
                  </div>
                </div>

                <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-950 leading-relaxed">
                  <strong>Important India Telecom (TRAI) Fact:</strong> Jio/Airtel block all cloud
                  servers from masking a personal Indian SIM on domestic India-to-India calls. On
                  Indian recipients&apos; screens, cloud calls display your Twilio Cloud Number or
                  Exotel/Plivo <code className="font-mono">+91</code> office number (which you can
                  forward back to <code className="font-mono">{ownerMobile}</code>).
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Twilio Account SID
                    </label>
                    <input
                      type="text"
                      value={twilioAccountSid}
                      onChange={(e) => setTwilioAccountSid(e.target.value)}
                      placeholder="ACxxxxxxxx..."
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Twilio Auth Token
                    </label>
                    <input
                      type="password"
                      value={twilioAuthToken}
                      onChange={(e) => setTwilioAuthToken(e.target.value)}
                      placeholder="Auth token..."
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
                  <div className="sm:col-span-7">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Your Mobile for OTP Registration
                    </label>
                    <input
                      type="text"
                      value={ownerMobile}
                      onChange={(e) => setOwnerMobile(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div className="sm:col-span-5">
                    <button
                      type="button"
                      disabled={isRequestingOtp}
                      onClick={handleRequestOtpCallerId}
                      className="w-full py-1.5 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {isRequestingOtp ? 'Calling Mobile...' : 'Get OTP Call Now'}
                    </button>
                  </div>
                </div>

                {otpValidationCode && (
                  <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 space-y-1">
                    <div className="text-xs font-semibold">
                      Your 6-Digit Twilio OTP Code:{' '}
                      <span className="font-mono text-base font-bold tracking-widest ml-1">
                        {otpValidationCode}
                      </span>
                    </div>
                    <p className="text-[11px]">{otpStatusMsg}</p>
                  </div>
                )}
                {otpStatusMsg && !otpValidationCode && (
                  <div className="p-2.5 rounded-lg bg-white border border-slate-200 text-xs text-rose-700">
                    {otpStatusMsg}
                  </div>
                )}

                <div className="pt-2 border-t border-slate-200 space-y-2">
                  <div className="text-xs font-semibold text-slate-800">
                    Or Indian +91 Cloud Line (Bolna + Exotel/Plivo)
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="password"
                      value={bolnaApiKey}
                      onChange={(e) => setBolnaApiKey(e.target.value)}
                      placeholder="BOLNA_API_KEY"
                      className="px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                    <input
                      type="text"
                      value={bolnaAgentId}
                      onChange={(e) => setBolnaAgentId(e.target.value)}
                      placeholder="BOLNA_AGENT_ID"
                      className="px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>
              </div>

              {/* Right: Voice Clone Recorder + ElevenLabs & Gemini Keys */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                <h3 className="text-sm font-semibold text-slate-900">
                  Clone Your Real Hinglish Voice &amp; AI Brain Keys
                </h3>

                <div className="p-2.5 rounded-lg bg-white border border-slate-200 text-xs text-slate-700 italic leading-relaxed">
                  &ldquo;{HINGLISH_SAMPLE_SCRIPT}&rdquo;
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!isRecordingClone ? (
                    <button
                      type="button"
                      onClick={startRecordingVoiceSample}
                      className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Mic className="w-3.5 h-3.5" /> Record My Voice
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={stopRecordingVoiceSample}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center gap-1.5 animate-pulse cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" /> Stop
                    </button>
                  )}
                  {recordedUrl && (
                    <>
                      <audio src={recordedUrl} controls className="h-8 max-w-[175px]" />
                      <a
                        href={recordedUrl}
                        download="ankit-hinglish-voice.webm"
                        className="px-2 py-1.5 rounded-lg border border-slate-300 bg-white text-xs flex items-center gap-1"
                      >
                        <Download className="w-3.5 h-3.5" /> Save
                      </a>
                      <button
                        type="button"
                        disabled={isUploadingClone}
                        onClick={uploadInstantVoiceClone}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold cursor-pointer"
                      >
                        {isUploadingClone ? 'Cloning...' : 'Clone on ElevenLabs'}
                      </button>
                    </>
                  )}
                </div>

                {cloneMessage && (
                  <div className="p-2 rounded bg-white border border-slate-200 text-xs">
                    {cloneMessage}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      ElevenLabs API Key
                    </label>
                    <input
                      type="password"
                      value={elevenLabsKey}
                      onChange={(e) => setElevenLabsKey(e.target.value)}
                      placeholder="sk_..."
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Cloned Voice ID
                    </label>
                    <input
                      type="text"
                      value={elevenLabsVoiceId}
                      onChange={(e) => setElevenLabsVoiceId(e.target.value)}
                      placeholder="Voice ID..."
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Gemini API Key (Brain + Native Audio)
                    </label>
                    <input
                      type="password"
                      value={geminiApiKey}
                      onChange={(e) => setGeminiApiKey(e.target.value)}
                      placeholder="AIza... (Hinglish Brain + WAV Voice)"
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Sarvam AI Key (Native Hinglish TTS)
                    </label>
                    <input
                      type="password"
                      value={sarvamApiKey}
                      onChange={(e) => setSarvamApiKey(e.target.value)}
                      placeholder="Optional Bulbul v3 key..."
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200">
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={preferOfflineEco}
                      onChange={(e) => setPreferOfflineEco(e.target.checked)}
                    />
                    <span>Eco Rules Mode</span>
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        speakHinglishText(
                          `अरे हाँ भाई, ${ownerName} के ऑफिस डेस्क से कॉल था... यार आज Sahayak AI पे Child Secure product पे कोई भी एक सवाल पूछ के अपडेट दे देना।`
                        )
                      }
                      className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" /> Test Human Voice
                    </button>
                    <button
                      type="button"
                      disabled={isSavingCloudConfig}
                      onClick={handleSaveAllToVultrCloud}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {isSavingCloudConfig ? 'Saving...' : 'Save All 3 to Vultr Cloud'}
                    </button>
                  </div>
                </div>

                {cloudSaveMsg && (
                  <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 font-medium">
                    {cloudSaveMsg}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: CALL LOGS */}
          {activeTab === 'logs' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="border border-slate-200 rounded-xl p-4 space-y-2.5">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" />
                  <span>Scheduled Follow-Ups ({scheduledFollowups.length})</span>
                </h4>
                {scheduledFollowups.length === 0 ? (
                  <p className="text-xs text-slate-400 py-6 text-center">
                    Active multi-person hourly loops are tracked live in Tab 1.
                  </p>
                ) : (
                  scheduledFollowups.map((f) => (
                    <div
                      key={f.id}
                      className="p-2.5 rounded-lg bg-amber-50 border border-amber-200 text-xs"
                    >
                      <div className="font-semibold text-slate-900">{f.taskTitle}</div>
                      <div className="text-slate-600 flex justify-between mt-0.5">
                        <span>{f.recipientName}</span>
                        <span className="font-mono">{f.scheduledForText}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="border border-slate-200 rounded-xl p-4 space-y-2.5">
                <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Completed Call Summaries ({recentCalls.length})
                </h4>
                {recentCalls.length === 0 ? (
                  <p className="text-xs text-slate-400 py-6 text-center">No calls recorded yet.</p>
                ) : (
                  recentCalls.map((c) => (
                    <div
                      key={c.callId}
                      className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-1"
                    >
                      <div className="flex justify-between">
                        <span className="font-semibold text-slate-900">
                          {c.recipientName} — {c.taskTitle}
                        </span>
                        <span className="font-mono text-[10px]">{c.decision}</span>
                      </div>
                      <p className="text-slate-600">{c.summaryForOwner}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
