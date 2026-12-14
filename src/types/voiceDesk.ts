export type VoiceCallDecision =
  | 'in_progress'
  | 'completed'
  | 'eta_committed'
  | 'blocked'
  | 'rescheduled'
  | 'escalated_to_owner'
  | 'no_answer';

export interface VoiceTurnMessage {
  id: string;
  speaker: 'agent' | 'recipient' | 'system';
  text: string;
  timestamp: number;
  decisionAfterTurn?: VoiceCallDecision;
}

export interface VoiceDecisionPayload {
  replyHinglish: string;
  decision: VoiceCallDecision;
  summaryForOwner: string;
  committedEta?: string;
  blockerReason?: string;
  proofChannel?: string;
  shouldEndCall: boolean;
  shouldTransferToOwner: boolean;
  engineUsed: 'gemini-2.5-flash' | 'offline-hinglish-rules';
}

export interface VoiceCallRecord {
  callId: string;
  campaignId?: string;
  contactId?: string;
  boardObjectId?: string;
  taskTitle: string;
  recipientName: string;
  recipientPhone: string;
  transport: 'browser_simulator' | 'vultr_cloud_telephony' | 'twilio_cloud' | 'sim7600_gateway';
  decision: VoiceCallDecision;
  summaryForOwner: string;
  committedEta?: string;
  blockerReason?: string;
  proofChannel?: string;
  durationSeconds: number;
  startedAt: number;
  endedAt?: number;
  turns: VoiceTurnMessage[];
}

export type CampaignContactStatus =
  | 'queued'
  | 'calling'
  | 'confirmed'
  | 'followup_scheduled'
  | 'blocked'
  | 'opted_out'
  | 'max_attempts_reached';

export interface CampaignContact {
  id: string;
  name: string;
  phone: string;
  status: CampaignContactStatus;
  attempts: number;
  lastCalledAt?: number;
  nextFollowupAt?: number;
  lastReply?: string;
  summaryNote?: string;
  confirmedAt?: number;
}

export interface VoiceCampaign {
  id: string;
  taskTitle: string;
  ownerName: string;
  boardObjectId?: string;
  intervalMinutes: number;
  maxAttempts: number;
  status: 'active' | 'paused' | 'completed';
  cloudProvider: 'auto' | 'bolna_india' | 'twilio_cloud' | 'simulator';
  customOpeningClipId?: string;
  createdAt: number;
  updatedAt: number;
  contacts: CampaignContact[];
}

export interface ScheduledFollowupItem {
  id: string;
  boardObjectId?: string;
  taskTitle: string;
  recipientName: string;
  recipientPhone: string;
  scheduledForText: string;
  createdAt: number;
  status: 'scheduled' | 'completed' | 'cancelled';
}

export interface SimGatewayStatus {
  connected: boolean;
  deviceModel?: string;
  signalRssi?: string;
  lastHeartbeatAt?: number;
  callsToday: number;
  dailyCallLimit: number;
  withinCallingHoursIst: boolean;
  currentIstTime: string;
}
