import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  History,
  Mic,
  MicOff,
  Phone,
  PhoneCall,
  PhoneForwarded,
  PhoneOff,
  Play,
  Radio,
  Send,
  Settings2,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import type { BoardColorKey, BoardObject, StickyNoteObject } from '../types/board';
import type {
  ScheduledFollowupItem,
  SimGatewayStatus,
  VoiceCallDecision,
  VoiceCallRecord,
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

const HINGLISH_SAMPLE_SCRIPT =
  'Haan bhai, Ankit ke desk se automated follow-up call hai. Board pe jo pending task chal raha hai uska exact status bata do — agar complete ho gaya hai toh confirm kar do WhatsApp pe bheja ya mail kiya, aur agar kahin OTP ya file ki wajah se stuck ho toh batao main turant check kar leta hoon. Achha theek hai, shaam paanch baje lock kar raha hoon!';

const QUICK_SCENARIOS = [
  {
    label: 'Done on WhatsApp',
    utterance: 'Haan bhai complete ho gaya, abhi 10 minute pehle WhatsApp pe file bhej diya hai.',
  },
  {
    label: 'Commit 5 PM ETA',
    utterance: 'Abhi kaam chal raha hai, aaj shaam 5 baje tak pakka mail kar dunga.',
  },
  {
    label: 'Blocked (Need OTP)',
    utterance: 'Bhai stuck hoon, GST portal ka OTP nahi mila Ankit se abhi tak.',
  },
  {
    label: 'In Meeting (Later)',
    utterance: 'Abhi client meeting mein hoon, 2 ghante baad call back karo.',
  },
  {
    label: 'Identity Check',
    utterance: 'Arre asli Ankit bol rahe ho ya AI system call kar raha hai?',
  },
  {
    label: 'Live Patch Ankit',
    utterance: 'Urgent issue hai, abhi turant Ankit se live baat karao.',
  },
];

const DECISION_META: Record<
  VoiceCallDecision,
  { label: string; badgeClass: string; boardColor: BoardColorKey; iconPrefix: string }
> = {
  in_progress: {
    label: 'In Live Conversation',
    badgeClass: 'bg-sky-50 text-sky-800 border-sky-200',
    boardColor: 'blue',
    iconPrefix: '[Call Active]',
  },
  completed: {
    label: 'Task Completed',
    badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    boardColor: 'emerald',
    iconPrefix: '[Done via Voice Desk]',
  },
  eta_committed: {
    label: 'Deadline Locked',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    boardColor: 'orange',
    iconPrefix: '[ETA Locked]',
  },
  blocked: {
    label: 'Blocked — Needs Ankit',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    boardColor: 'rose',
    iconPrefix: '[Blocker Flagged]',
  },
  rescheduled: {
    label: 'Callback Rescheduled',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    boardColor: 'yellow',
    iconPrefix: '[Rescheduled]',
  },
  escalated_to_owner: {
    label: 'Live Transfer to Ankit',
    badgeClass: 'bg-rose-50 text-rose-800 border-rose-200',
    boardColor: 'rose',
    iconPrefix: '[Urgent Escalation]',
  },
  no_answer: {
    label: 'No Answer / Retry Set',
    badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    boardColor: 'slate',
    iconPrefix: '[No Answer]',
  },
};

export const VoiceFollowupModal: React.FC<VoiceFollowupModalProps> = ({
  isOpen,
  onClose,
  boardObjects,
  initialBoardObjectId,
  onApplyOutcomeToSticky,
}) => {
  const [activeTab, setActiveTab] = useState<'call' | 'voice' | 'logs'>('call');

  // Saved Owner & Voice Configuration
  const [ownerName, setOwnerName] = useState(
    () => localStorage.getItem('mwb_voice_owner') || 'Ankit'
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
  const [ownerWebhookUrl, setOwnerWebhookUrl] = useState(
    () => localStorage.getItem('mwb_voice_webhook') || ''
  );
  const [preferOfflineEco, setPreferOfflineEco] = useState(false);

  // Server Status & Logs
  const [pausedByTokenControl, setPausedByTokenControl] = useState(false);
  const [hasServerGeminiKey, setHasServerGeminiKey] = useState(false);
  const [hasServerElevenKey, setHasServerElevenKey] = useState(false);
  const [simStatus, setSimStatus] = useState<SimGatewayStatus | null>(null);
  const [recentCalls, setRecentCalls] = useState<VoiceCallRecord[]>([]);
  const [scheduledFollowups, setScheduledFollowups] = useState<ScheduledFollowupItem[]>([]);

  // Call Target Inputs
  const taskCandidates = useMemo(() => {
    return boardObjects.filter(
      (o): o is StickyNoteObject =>
        o.type === 'sticky' && typeof o.text === 'string' && o.text.trim().length > 0
    );
  }, [boardObjects]);

  const [selectedObjectId, setSelectedObjectId] = useState<string>('');
  const [customTaskTitle, setCustomTaskTitle] = useState<string>('GST March Filing & Invoice Upload');
  const [recipientName, setRecipientName] = useState<string>('Rahul');
  const [recipientPhone, setRecipientPhone] = useState<string>('+91 9876543210');
  const [transportMode, setTransportMode] = useState<
    'browser_simulator' | 'vultr_cloud_telephony' | 'sim7600_gateway'
  >('browser_simulator');

  // Active Live Call State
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
  const [boardSyncedForCall, setBoardSyncedForCall] = useState(false);

  // Voice Clone Recorder State
  const [isRecordingClone, setIsRecordingClone] = useState(false);
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const [isUploadingClone, setIsUploadingClone] = useState(false);
  const [cloneMessage, setCloneMessage] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const speechRecRef = useRef<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const callActiveRef = useRef(false);

  useEffect(() => {
    callActiveRef.current = callActive;
  }, [callActive]);

  // Persist local settings
  useEffect(() => {
    localStorage.setItem('mwb_voice_owner', ownerName);
    localStorage.setItem('mwb_eleven_key', elevenLabsKey);
    localStorage.setItem('mwb_eleven_voice_id', elevenLabsVoiceId);
    localStorage.setItem('mwb_gemini_key', geminiApiKey);
    localStorage.setItem('mwb_voice_webhook', ownerWebhookUrl);
  }, [ownerName, elevenLabsKey, elevenLabsVoiceId, geminiApiKey, ownerWebhookUrl]);

  // Sync selected sticky note when modal opens
  useEffect(() => {
    if (!isOpen) return;
    refreshServerStatus();
    if (initialBoardObjectId) {
      setSelectedObjectId(initialBoardObjectId);
      const found = boardObjects.find((o) => o.id === initialBoardObjectId);
      if (found && 'text' in found && found.text) {
        const firstLine = found.text.split('\n')[0].trim();
        if (firstLine) setCustomTaskTitle(firstLine);
      }
    } else if (taskCandidates.length > 0 && !selectedObjectId) {
      setSelectedObjectId(taskCandidates[0].id);
      const firstLine = taskCandidates[0].text.split('\n')[0].trim();
      if (firstLine) setCustomTaskTitle(firstLine);
    }
  }, [isOpen, initialBoardObjectId]);

  // Call Timer
  useEffect(() => {
    if (!callActive || !callStartedAt) return;
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - callStartedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callActive, callStartedAt]);

  // Auto-scroll transcript
  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns, isThinking]);

  // Cleanup audio & mic when modal closes
  useEffect(() => {
    if (!isOpen) {
      stopAllAudioAndMic();
      setCallActive(false);
    }
  }, [isOpen]);

  const refreshServerStatus = async () => {
    try {
      const resp = await fetch('/api/voice-desk/status');
      if (!resp.ok) return;
      const data = await resp.json();
      setPausedByTokenControl(Boolean(data.pausedByTokenControl));
      setHasServerGeminiKey(Boolean(data.hasServerGeminiKey));
      setHasServerElevenKey(Boolean(data.hasServerElevenLabsKey));
      if (data.defaultVoiceId && !elevenLabsVoiceId) {
        setElevenLabsVoiceId(data.defaultVoiceId);
      }
      setSimStatus(data.simGateway || null);
      setRecentCalls(Array.isArray(data.recentCalls) ? data.recentCalls : []);
      setScheduledFollowups(Array.isArray(data.scheduledFollowups) ? data.scheduledFollowups : []);
    } catch (_err) {
      // ignore offline check error
    }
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
      } catch (_e) {
        // ignore
      }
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

    const canUseEleven = (elevenLabsKey.trim() || hasServerElevenKey) && elevenLabsVoiceId.trim();
    if (canUseEleven) {
      try {
        const resp = await fetch('/api/voice-desk/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text,
            elevenLabsApiKey: elevenLabsKey.trim(),
            voiceId: elevenLabsVoiceId.trim(),
          }),
        });
        if (resp.ok) {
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
      } catch (_e) {
        // fallback to browser TTS below
      }
    }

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
      utter.rate = 1.03;
      utter.onend = () => setIsSpeaking(false);
      utter.onerror = () => setIsSpeaking(false);
      window.speechSynthesis.speak(utter);
    } else {
      setIsSpeaking(false);
    }
  };

  const toggleMicListening = () => {
    if (isListeningMic) {
      if (speechRecRef.current) {
        try {
          speechRecRef.current.stop();
        } catch (_e) {}
        speechRecRef.current = null;
      }
      setIsListeningMic(false);
      return;
    }

    const SpeechRec =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      setStatusBanner(
        'Browser SpeechRecognition is unavailable here (use Chrome/Edge for live mic STT, or click/type any Hinglish reply below).'
      );
      return;
    }

    // Barge-in: immediately interrupt agent audio when user presses mic to speak
    interruptAgentSpeech();

    const rec = new SpeechRec();
    rec.lang = 'hi-IN';
    rec.interimResults = true;
    rec.continuous = false;

    rec.onstart = () => {
      setIsListeningMic(true);
      setStatusBanner(null);
    };

    rec.onresult = (ev: any) => {
      interruptAgentSpeech();
      let transcript = '';
      let isFinal = false;
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        transcript += ev.results[i][0].transcript;
        if (ev.results[i].isFinal) isFinal = true;
      }
      setDraftReply(transcript);
      if (isFinal && transcript.trim()) {
        setDraftReply('');
        handleRecipientReply(transcript.trim());
      }
    };

    rec.onerror = () => {
      setIsListeningMic(false);
    };

    rec.onend = () => {
      setIsListeningMic(false);
    };

    speechRecRef.current = rec;
    rec.start();
  };

  const startCall = async () => {
    setStatusBanner(null);
    setBoardSyncedForCall(false);
    setLatestDecision(null);

    const taskText = customTaskTitle.trim() || 'Pending Task Follow-Up';
    const rName = recipientName.trim() || 'Rahul';

    if (transportMode === 'vultr_cloud_telephony') {
      try {
        const resp = await fetch('/api/voice-desk/cloud-dial', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipientPhone,
            recipientName: rName,
            taskTitle: taskText,
            ownerName,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          setStatusBanner(data.error || 'Could not trigger Vultr Cloud Telephony call.');
          return;
        }
        setStatusBanner(
          `100% Cloud Call Launched from Vultr! Dialing ${recipientPhone} (${data.callId})...`
        );
        return;
      } catch (err: any) {
        setStatusBanner(err?.message || 'Failed to dispatch Vultr cloud call.');
        return;
      }
    }

    if (transportMode === 'sim7600_gateway') {
      try {
        const resp = await fetch('/api/voice-desk/sim-dial', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipientPhone,
            recipientName: rName,
            taskTitle: taskText,
            boardObjectId: selectedObjectId || undefined,
            ownerName,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          setStatusBanner(data.error || 'Could not dial SIM7600G-H gateway.');
          return;
        }
        setStatusBanner(
          `Outbound VoLTE call dispatched to ${data.dispatchedTo}! Dialing ${recipientPhone}...`
        );
      } catch (err: any) {
        setStatusBanner(err?.message || 'Failed to dispatch SIM gateway call.');
        return;
      }
    }

    const newCallId = `call_${Date.now()}`;
    setCallId(newCallId);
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
        }),
      });
      const data = await resp.json();
      const openingText =
        data.openingHinglish ||
        `Haan ${rName}, ${ownerName} ke desk se automated follow-up call hai "${taskText}" ke liye.`;

      const firstTurn: VoiceTurnMessage = {
        id: `t_${Date.now()}`,
        speaker: 'agent',
        text: openingText,
        timestamp: Date.now(),
        decisionAfterTurn: 'in_progress',
      };
      setTurns([firstTurn]);
      await speakHinglishText(openingText);
    } catch (_err) {
      setStatusBanner('Started local call session.');
    }
  };

  const applyDecisionToBoardAndSaveLog = async (
    finalTurns: VoiceTurnMessage[],
    decisionObj: VoiceDecisionPayload | null,
    explicitDecision?: VoiceCallDecision
  ) => {
    const resolvedDecision: VoiceCallDecision =
      explicitDecision || decisionObj?.decision || 'in_progress';
    const duration = callStartedAt ? Math.max(1, Math.floor((Date.now() - callStartedAt) / 1000)) : 0;

    const summary =
      decisionObj?.summaryForOwner ||
      `Call finished with ${recipientName} (${DECISION_META[resolvedDecision].label}).`;

    // Sync to MY-WORK-BOARD Sticky Note if a sticky note is linked and decision is actionable
    if (selectedObjectId && resolvedDecision !== 'in_progress' && !boardSyncedForCall) {
      const meta = DECISION_META[resolvedDecision];
      const detail =
        decisionObj?.committedEta
          ? `ETA: ${decisionObj.committedEta}`
          : decisionObj?.blockerReason
            ? `Blocker: ${decisionObj.blockerReason}`
            : decisionObj?.proofChannel
              ? `Via: ${decisionObj.proofChannel}`
              : summary;
      onApplyOutcomeToSticky(
        selectedObjectId,
        meta.boardColor,
        `${meta.iconPrefix} ${recipientName}: ${detail}`
      );
      setBoardSyncedForCall(true);
    }

    const record: VoiceCallRecord = {
      callId: callId || `call_${Date.now()}`,
      boardObjectId: selectedObjectId || undefined,
      taskTitle: customTaskTitle.trim() || 'Task Follow-Up',
      recipientName: recipientName.trim() || 'Teammate',
      recipientPhone: recipientPhone.trim(),
      transport: transportMode,
      decision: resolvedDecision,
      summaryForOwner: summary,
      committedEta: decisionObj?.committedEta,
      blockerReason: decisionObj?.blockerReason,
      proofChannel: decisionObj?.proofChannel,
      durationSeconds: duration,
      startedAt: callStartedAt || Date.now(),
      endedAt: Date.now(),
      turns: finalTurns,
    };

    try {
      const resp = await fetch('/api/voice-desk/complete-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ record, ownerWebhookUrl }),
      });
      if (resp.ok) {
        const data = await resp.json();
        setRecentCalls(data.recentCalls || []);
        setScheduledFollowups(data.scheduledFollowups || []);
      }
    } catch (_e) {
      // ignore
    }
  };

  const endCallManually = async () => {
    stopAllAudioAndMic();
    setCallActive(false);
    await applyDecisionToBoardAndSaveLog(turns, latestDecision);
  };

  const handleRecipientReply = async (utteranceText: string) => {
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
          taskTitle: customTaskTitle.trim() || 'Pending Task',
          userUtterance: clean,
          priorTurns: updatedTurns,
          geminiApiKey: geminiApiKey.trim(),
          preferOfflineEco,
        }),
      });

      const data = await resp.json();
      if (!resp.ok) {
        setStatusBanner(data.error || 'Voice turn failed.');
        setIsThinking(false);
        return;
      }

      const decisionPayload = data as VoiceDecisionPayload;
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
        await applyDecisionToBoardAndSaveLog(nextTurns, decisionPayload);
      }
    } catch (err: any) {
      setIsThinking(false);
      setStatusBanner(err?.message || 'Error processing Hinglish response.');
    }
  };

  // Hinglish Voice Recorder for Instant Voice Cloning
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
      setCloneMessage('Microphone permission denied or no mic available.');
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
      setCloneMessage('Paste your ElevenLabs API Key below before creating an Instant Voice Clone.');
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
          voiceName: `${ownerName} Hinglish Desk`,
          audioBase64: base64,
          mimeType: recordedBlob.type || 'audio/webm',
          elevenLabsApiKey: elevenLabsKey.trim(),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setCloneMessage(`Clone Error: ${data.error || 'Failed to clone voice'}`);
      } else {
        setElevenLabsVoiceId(data.voiceId);
        setCloneMessage(`Cloned Voice Created! Active Voice ID: ${data.voiceId}`);
      }
    } catch (err: any) {
      setCloneMessage(err?.message || 'Upload failed');
    } finally {
      setIsUploadingClone(false);
    }
  };

  if (!isOpen) return null;

  const formatTimer = (sec: number) => {
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return `${m}:${s}`;
  };

  const usingElevenLabs = Boolean(
    (elevenLabsKey.trim() || hasServerElevenKey) && elevenLabsVoiceId.trim()
  );
  const usingGemini = Boolean((geminiApiKey.trim() || hasServerGeminiKey) && !preferOfflineEco);
  const bridgeCommand = `BOARD_URL="${window.location.origin}" SERIAL_AT_PORT="/dev/ttyUSB2" node deploy/sim7600-local-bridge.mjs`;

  return (
    <div
      id="voice-followup-desk-modal"
      className="fixed inset-0 z-[120] bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
    >
      <div className="bg-white w-full max-w-5xl rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/20 border border-emerald-400/30 flex items-center justify-center text-emerald-300">
              <PhoneCall className="w-4 h-4" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm sm:text-base font-semibold tracking-tight">
                  {ownerName}&apos;s Hinglish Voice Follow-Up Desk
                </h2>
                <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-emerald-300 border border-slate-700">
                  {usingElevenLabs ? 'Cloned Voice Ready' : 'Browser Hindi/IN TTS'}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Autonomous Hindi + English (Hinglish) task follow-up calls synced directly to
                MY-WORK-BOARD
              </p>
            </div>
          </div>

          <button
            id="voice-desk-close-btn"
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="px-5 pt-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0 flex-wrap">
          <div className="flex items-center gap-1">
            <button
              id="voice-tab-call"
              type="button"
              onClick={() => setActiveTab('call')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'call'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Phone className="w-3.5 h-3.5" />
              <span>Live Call &amp; Simulator</span>
            </button>
            <button
              id="voice-tab-clone"
              type="button"
              onClick={() => setActiveTab('voice')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'voice'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Settings2 className="w-3.5 h-3.5" />
              <span>My Cloned Voice &amp; Keys</span>
            </button>
            <button
              id="voice-tab-logs"
              type="button"
              onClick={() => {
                setActiveTab('logs');
                refreshServerStatus();
              }}
              className={`px-3.5 py-2 text-xs font-semibold rounded-t-lg border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'logs'
                  ? 'border-emerald-600 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>SIM7600 Bridge &amp; Logs ({recentCalls.length})</span>
            </button>
          </div>

          <div className="flex items-center gap-2 pb-2 text-[11px]">
            <span
              className={`px-2 py-0.5 rounded font-medium border ${
                usingGemini
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-slate-100 text-slate-700 border-slate-200'
              }`}
            >
              Brain: {usingGemini ? 'Gemini 2.5 Flash' : 'Smart Hinglish Rules (0 Tokens)'}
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
                className="text-amber-700 hover:text-amber-950 font-semibold cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* TAB 1: LIVE CALL & SIMULATOR */}
          {activeTab === 'call' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Left Column: Task & Recipient Setup */}
              <div className="lg:col-span-5 space-y-4 bg-slate-50 p-4 rounded-xl border border-slate-200">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    1. Link Board Sticky Note (Auto-Updates Color &amp; Note)
                  </label>
                  <select
                    id="voice-select-sticky"
                    value={selectedObjectId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setSelectedObjectId(id);
                      const sticky = taskCandidates.find((s) => s.id === id);
                      if (sticky) {
                        const firstLine = sticky.text.split('\n')[0].trim();
                        if (firstLine) setCustomTaskTitle(firstLine);
                      }
                    }}
                    disabled={callActive}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-600"
                  >
                    <option value="">-- Custom Task (Not linked to a sticky) --</option>
                    {taskCandidates.map((s) => (
                      <option key={s.id} value={s.id}>
                        [{s.color.toUpperCase()}] {s.text.replace(/\s+/g, ' ').slice(0, 58)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    2. Task to Follow Up On (Spoken in Hinglish)
                  </label>
                  <input
                    id="voice-task-input"
                    type="text"
                    value={customTaskTitle}
                    onChange={(e) => setCustomTaskTitle(e.target.value)}
                    disabled={callActive}
                    placeholder="e.g. GST March filing aur client invoice upload"
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-600"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Person&apos;s Name
                    </label>
                    <input
                      id="voice-recipient-name"
                      type="text"
                      value={recipientName}
                      onChange={(e) => setRecipientName(e.target.value)}
                      disabled={callActive}
                      placeholder="Rahul"
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-600"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Indian Mobile (+91)
                    </label>
                    <input
                      id="voice-recipient-phone"
                      type="text"
                      value={recipientPhone}
                      onChange={(e) => setRecipientPhone(e.target.value)}
                      disabled={callActive}
                      placeholder="+91 98XXXXXXXX"
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-600 font-mono"
                    />
                  </div>
                </div>

                {/* Transport Selector */}
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    3. Call Channel (Runs on Vultr :8083)
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      disabled={callActive}
                      onClick={() => setTransportMode('browser_simulator')}
                      className={`px-2.5 py-2 rounded-lg border text-left transition-colors cursor-pointer ${
                        transportMode === 'browser_simulator'
                          ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <div className="text-[11px] font-semibold">Browser Mic</div>
                      <div className="text-[10px] text-slate-500">Live Hinglish test</div>
                    </button>
                    <button
                      type="button"
                      disabled={callActive}
                      onClick={() => setTransportMode('vultr_cloud_telephony')}
                      className={`px-2.5 py-2 rounded-lg border text-left transition-colors cursor-pointer ${
                        transportMode === 'vultr_cloud_telephony'
                          ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <div className="text-[11px] font-semibold">Vultr Cloud</div>
                      <div className="text-[10px] text-slate-500">100% Cloud +91</div>
                    </button>
                    <button
                      type="button"
                      disabled={callActive}
                      onClick={() => setTransportMode('sim7600_gateway')}
                      className={`px-2.5 py-2 rounded-lg border text-left transition-colors cursor-pointer ${
                        transportMode === 'sim7600_gateway'
                          ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <div className="text-[11px] font-semibold flex items-center justify-between">
                        <span>SIM7600</span>
                        <span
                          className={`w-2 h-2 rounded-full ${
                            simStatus?.connected ? 'bg-emerald-500' : 'bg-slate-300'
                          }`}
                        />
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {simStatus?.connected
                          ? `${simStatus.callsToday}/${simStatus.dailyCallLimit} today`
                          : 'Local SIM USB'}
                      </div>
                    </button>
                  </div>
                </div>

                {/* Call Trigger Button */}
                {!callActive ? (
                  <button
                    id="voice-start-call-btn"
                    type="button"
                    onClick={startCall}
                    className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs sm:text-sm shadow-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <PhoneCall className="w-4 h-4" />
                    <span>Start Live Hinglish Follow-Up Call</span>
                  </button>
                ) : (
                  <button
                    id="voice-end-call-btn"
                    type="button"
                    onClick={endCallManually}
                    className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-semibold text-xs sm:text-sm shadow-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <PhoneOff className="w-4 h-4" />
                    <span>End Call &amp; Save to Board ({formatTimer(elapsedSeconds)})</span>
                  </button>
                )}

                {/* Autonomous Decision Outcome Box */}
                {latestDecision && (
                  <div className="p-3.5 rounded-xl bg-white border border-slate-200 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        Live Autonomous Decision
                      </span>
                      <span
                        className={`text-[11px] font-semibold px-2 py-0.5 rounded-md border ${
                          DECISION_META[latestDecision.decision].badgeClass
                        }`}
                      >
                        {DECISION_META[latestDecision.decision].label}
                      </span>
                    </div>
                    <p className="text-xs text-slate-800 leading-relaxed">
                      {latestDecision.summaryForOwner}
                    </p>
                    {latestDecision.shouldTransferToOwner && (
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-700 bg-rose-50 px-2.5 py-1.5 rounded-lg border border-rose-200">
                        <PhoneForwarded className="w-3.5 h-3.5 shrink-0" />
                        <span>Live Handoff Triggered — Bridging {ownerName}&apos;s Line</span>
                      </div>
                    )}
                    {boardSyncedForCall && selectedObjectId && (
                      <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-700">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Sticky note color &amp; status updated on MY-WORK-BOARD!</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Right Column: Live Transcript, Barge-In Mic & Quick Hinglish Scenarios */}
              <div className="lg:col-span-7 flex flex-col border border-slate-200 rounded-xl overflow-hidden bg-white min-h-[430px]">
                {/* Phone Call Top Status Bar */}
                <div className="px-4 py-2.5 bg-slate-900 text-white flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2.5 h-2.5 rounded-full ${
                        callActive ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
                      }`}
                    />
                    <span className="font-medium">
                      {callActive
                        ? `Connected: ${recipientName} (${formatTimer(elapsedSeconds)})`
                        : 'Ready to Dial'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {isSpeaking && (
                      <span className="flex items-center gap-1 text-emerald-300 text-[11px]">
                        <Volume2 className="w-3.5 h-3.5" />
                        Speaking Hinglish...
                      </span>
                    )}
                    {callActive && (
                      <button
                        id="voice-bargein-mic-btn"
                        type="button"
                        onClick={toggleMicListening}
                        className={`px-2.5 py-1 rounded-lg font-semibold text-[11px] flex items-center gap-1 transition-colors cursor-pointer ${
                          isListeningMic
                            ? 'bg-rose-500 text-white'
                            : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700'
                        }`}
                      >
                        {isListeningMic ? (
                          <>
                            <MicOff className="w-3.5 h-3.5" />
                            <span>Listening (Speak Hinglish)...</span>
                          </>
                        ) : (
                          <>
                            <Mic className="w-3.5 h-3.5" />
                            <span>Speak as {recipientName}</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>

                {/* Transcript Window */}
                <div className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[270px] bg-slate-50/60">
                  {turns.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center text-center py-10 px-4 text-slate-500">
                      <Radio className="w-8 h-8 text-slate-300 mb-2" />
                      <p className="text-xs font-medium text-slate-700">
                        Click &ldquo;Start Live Hinglish Follow-Up Call&rdquo; to hear your
                        automated desk open the call
                      </p>
                      <p className="text-[11px] text-slate-500 mt-1 max-w-md">
                        Then speak into your mic in Hindi, English, or Hinglish (or click any
                        1-click scenario chip below) to test how it decides and updates the board.
                      </p>
                    </div>
                  ) : (
                    turns.map((turn) => (
                      <div
                        key={turn.id}
                        className={`flex flex-col ${
                          turn.speaker === 'agent' ? 'items-start' : 'items-end'
                        }`}
                      >
                        <span className="text-[10px] font-semibold text-slate-400 mb-0.5 px-1">
                          {turn.speaker === 'agent'
                            ? `${ownerName}'s Desk (Your Voice)`
                            : `${recipientName} (Recipient)`}
                        </span>
                        <div
                          className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed shadow-2xs ${
                            turn.speaker === 'agent'
                              ? 'bg-white border border-slate-200 text-slate-800 rounded-tl-xs'
                              : 'bg-emerald-600 text-white rounded-tr-xs'
                          }`}
                        >
                          {turn.text}
                        </div>
                      </div>
                    ))
                  )}
                  {isThinking && (
                    <div className="text-xs text-slate-500 italic px-2">
                      Deciding live Hinglish response...
                    </div>
                  )}
                  <div ref={transcriptEndRef} />
                </div>

                {/* 1-Click Hinglish Test Replies */}
                <div className="px-3.5 py-2.5 bg-white border-t border-slate-200">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                    1-Click Live Hinglish Scenarios (Simulate {recipientName}&apos;s Reply):
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_SCENARIOS.map((sc) => (
                      <button
                        key={sc.label}
                        type="button"
                        disabled={!callActive || isThinking}
                        onClick={() => handleRecipientReply(sc.utterance)}
                        title={sc.utterance}
                        className="px-2.5 py-1 text-[11px] font-medium rounded-lg border border-slate-200 bg-slate-50 hover:bg-emerald-50 hover:border-emerald-300 hover:text-emerald-900 disabled:opacity-45 disabled:pointer-events-none transition-colors cursor-pointer"
                      >
                        {sc.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Manual Hinglish Utterance Input */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!draftReply.trim() || !callActive) return;
                    const text = draftReply;
                    setDraftReply('');
                    handleRecipientReply(text);
                  }}
                  className="p-2.5 bg-slate-50 border-t border-slate-200 flex items-center gap-2"
                >
                  <input
                    id="voice-manual-utterance-input"
                    type="text"
                    value={draftReply}
                    onChange={(e) => setDraftReply(e.target.value)}
                    disabled={!callActive}
                    placeholder={
                      callActive
                        ? `Type or speak what ${recipientName} says in Hindi / English / Hinglish...`
                        : 'Start the call first to reply...'
                    }
                    className="flex-1 px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-emerald-600 disabled:bg-slate-100"
                  />
                  <button
                    id="voice-send-utterance-btn"
                    type="submit"
                    disabled={!callActive || !draftReply.trim() || isThinking}
                    className="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Reply</span>
                  </button>
                </form>
              </div>
            </div>
          )}

          {/* TAB 2: MY CLONED VOICE & KEYS */}
          {activeTab === 'voice' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Left: Record Hinglish Sample & Instant Clone */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3.5">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Step 1: Record Your Real Hinglish Voice Sample
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    Read this natural Hinglish paragraph in your normal phone-call tone (or speak
                    freely for 30–60 seconds) so your cloned voice captures authentic Hindi-English
                    rhythm:
                  </p>
                </div>

                <div className="p-3 rounded-lg bg-white border border-slate-200 text-xs text-slate-800 leading-relaxed italic">
                  &ldquo;{HINGLISH_SAMPLE_SCRIPT}&rdquo;
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!isRecordingClone ? (
                    <button
                      type="button"
                      onClick={startRecordingVoiceSample}
                      className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Mic className="w-3.5 h-3.5" />
                      <span>Record My Hinglish Voice</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={stopRecordingVoiceSample}
                      className="px-3.5 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold flex items-center gap-1.5 animate-pulse cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" />
                      <span>Stop Recording</span>
                    </button>
                  )}

                  {recordedUrl && (
                    <>
                      <audio src={recordedUrl} controls className="h-8 max-w-[200px]" />
                      <a
                        href={recordedUrl}
                        download="ankit-hinglish-voice-sample.webm"
                        className="px-2.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-medium text-slate-700 flex items-center gap-1"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Save Sample</span>
                      </a>
                      <button
                        type="button"
                        disabled={isUploadingClone}
                        onClick={uploadInstantVoiceClone}
                        className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                      >
                        {isUploadingClone
                          ? 'Cloning on ElevenLabs...'
                          : '1-Click Clone on ElevenLabs'}
                      </button>
                    </>
                  )}
                </div>

                {cloneMessage && (
                  <div className="p-2.5 rounded-lg bg-white border border-slate-200 text-xs text-slate-800">
                    {cloneMessage}
                  </div>
                )}

                <div className="text-[11px] text-slate-500 leading-relaxed pt-1 border-t border-slate-200">
                  <strong>Pro Tip for 100% Indistinguishable Voice:</strong> In your ElevenLabs
                  dashboard, use <em>Professional Voice Cloning (PVC)</em> with 30 mins of casual
                  Hinglish phone audio and paste the resulting Voice ID on the right. Our engine
                  uses <code className="font-mono">eleven_flash_v2_5</code> (~75ms latency).
                </div>
              </div>

              {/* Right: API Keys & Voice Test */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                <h3 className="text-sm font-semibold text-slate-900">
                  Step 2: Voice Clone ID, Gemini Brain &amp; Owner Alert
                </h3>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Your Name (Caller Desk)
                    </label>
                    <input
                      type="text"
                      value={ownerName}
                      onChange={(e) => setOwnerName(e.target.value)}
                      className="w-full px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      ElevenLabs Cloned Voice ID
                    </label>
                    <input
                      type="text"
                      value={elevenLabsVoiceId}
                      onChange={(e) => setElevenLabsVoiceId(e.target.value)}
                      placeholder="e.g. JBFqnCBsd6RMkjVDRZzb"
                      className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    ElevenLabs API Key {hasServerElevenKey && '(Configured on Server)'}
                  </label>
                  <input
                    type="password"
                    value={elevenLabsKey}
                    onChange={(e) => setElevenLabsKey(e.target.value)}
                    placeholder="sk_... (stored locally in browser)"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Gemini API Key for Live Reasoning {hasServerGeminiKey && '(Configured on Server)'}
                  </label>
                  <input
                    type="password"
                    value={geminiApiKey}
                    onChange={(e) => setGeminiApiKey(e.target.value)}
                    placeholder="AIza... (optional — works offline with Hinglish rules if blank)"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Owner Confirmation Webhook URL (Optional WhatsApp / Telegram / n8n)
                  </label>
                  <input
                    type="url"
                    value={ownerWebhookUrl}
                    onChange={(e) => setOwnerWebhookUrl(e.target.value)}
                    placeholder="https://... (receives JSON summary after every call)"
                    className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="flex items-center justify-between pt-2">
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={preferOfflineEco}
                      onChange={(e) => setPreferOfflineEco(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    <span>Force Zero-Token Eco Hinglish Engine</span>
                  </label>

                  <button
                    type="button"
                    onClick={() =>
                      speakHinglishText(
                        `Haan Rahul, ${ownerName} ke desk se automated follow-up call hai — batao GST filing wala kaam complete ho gaya kya?`
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Test Voice Output</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: SIM7600 BRIDGE & CALL LOGS */}
          {activeTab === 'logs' && (
            <div className="space-y-5">
              {/* Local SIM7600G-H Setup Card */}
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Local Indian SIM Hardware Bridge (SIM7600G-H 4G VoLTE USB Dongle)
                    </h3>
                    <p className="text-xs text-slate-600">
                      Plug your SIM into a SIM7600G-H USB dongle on your PC/Pi and run this command
                      to bridge real domestic +91 calls to MY-WORK-BOARD (:8083):
                    </p>
                  </div>
                  <span
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold border ${
                      simStatus?.connected
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-white text-slate-600 border-slate-200'
                    }`}
                  >
                    {simStatus?.connected
                      ? `Online: ${simStatus.deviceModel}`
                      : 'USB Modem Offline'}
                  </span>
                </div>

                <div className="flex items-center gap-2 bg-slate-900 text-emerald-300 px-3 py-2 rounded-lg font-mono text-[11px] overflow-x-auto">
                  <code className="flex-1 whitespace-nowrap">{bridgeCommand}</code>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(bridgeCommand);
                      setCopiedCmd(true);
                      setTimeout(() => setCopiedCmd(false), 2000);
                    }}
                    className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-white text-[10px] flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>

              {/* Scheduled Auto-Followups & Recent Call Logs */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                <div className="lg:col-span-5 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5" />
                    <span>Auto-Scheduled Follow-Ups ({scheduledFollowups.length})</span>
                  </h4>
                  {scheduledFollowups.length === 0 ? (
                    <p className="text-xs text-slate-400 py-4 text-center">
                      When someone commits to a deadline (e.g. &ldquo;shaam 5 baje&rdquo;),
                      follow-up timers appear here automatically.
                    </p>
                  ) : (
                    <div className="space-y-2 max-h-60 overflow-y-auto">
                      {scheduledFollowups.map((f) => (
                        <div
                          key={f.id}
                          className="p-2.5 rounded-lg bg-amber-50/70 border border-amber-200 text-xs"
                        >
                          <div className="font-semibold text-slate-900">{f.taskTitle}</div>
                          <div className="text-slate-600 flex items-center justify-between mt-0.5">
                            <span>
                              {f.recipientName} ({f.recipientPhone})
                            </span>
                            <span className="font-mono font-semibold text-amber-800">
                              ETA: {f.scheduledForText}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="lg:col-span-7 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                    Recent Call Confirmations ({recentCalls.length})
                  </h4>
                  {recentCalls.length === 0 ? (
                    <p className="text-xs text-slate-400 py-4 text-center">
                      No calls logged yet. Run a quick simulator call in Tab 1!
                    </p>
                  ) : (
                    <div className="space-y-2 max-h-60 overflow-y-auto">
                      {recentCalls.map((c) => (
                        <div
                          key={c.callId}
                          className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900">
                              {c.recipientName} — {c.taskTitle}
                            </span>
                            <span
                              className={`text-[10px] font-semibold px-2 py-0.5 rounded border ${
                                DECISION_META[c.decision]?.badgeClass || ''
                              }`}
                            >
                              {DECISION_META[c.decision]?.label || c.decision}
                            </span>
                          </div>
                          <p className="text-slate-600">{c.summaryForOwner}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
