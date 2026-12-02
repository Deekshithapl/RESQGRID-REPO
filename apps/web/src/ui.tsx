import React from 'react';
import { CheckCircle2, ShieldCheck } from 'lucide-react';
import type { Incident, Level } from './types';

export const INCIDENT_TYPES = ['Flood', 'Fire', 'Medical', 'Building collapse', 'Road blockage', 'Earthquake', 'Other'];
export const PROVIDER_TYPES = ['Hospital', 'Shelter', 'NGO', 'Rescue team', 'Food and water', 'Ambulance', 'Other'];
export const RESOURCE_TYPES = ['Ambulance', 'Medical team', 'Shelter beds', 'Food kits', 'Water kits', 'Rescue team', 'Transport', 'Other'];
export const DEFAULT_CENTRE = { lat: 12.9716, lon: 77.5946 };

export const levelOf = (i: Pick<Incident, 'priorityLevel' | 'priorityOverride'>): Level | null => i.priorityOverride || i.priorityLevel;
const RANK: Record<string, number> = { Critical: 0, High: 1, Moderate: 2, Low: 3 };
export const byPriority = (a: Incident, b: Incident) => (RANK[levelOf(a) ?? 'Low'] - RANK[levelOf(b) ?? 'Low']) || ((b.priorityScore ?? 0) - (a.priorityScore ?? 0)) || b.createdAt.localeCompare(a.createdAt);
export const isOpen = (i: Incident) => !['Resolved', 'Closed', 'Rejected'].includes(i.status);

export function timeAgo(iso?: string | null) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)} min ago`; if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
export const fmt = (iso?: string | null) => iso ? new Date(iso).toLocaleString() : '—';

export function Metric({ icon, label, value, note, tone = 'blue' }: { icon: React.ReactNode; label: string; value: React.ReactNode; note: string; tone?: string }) {
  return <div className="metric-card"><span className={`metric-icon ${tone}`}>{icon}</span><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-note">{note}</div></div>;
}
export const PanelTitle = ({ title, subtitle }: { title: string; subtitle?: string }) => <div className="panel-title"><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>;
export function Empty({ icon, title, text, action }: { icon: React.ReactNode; title: string; text: string; action?: React.ReactNode }) {
  return <div className="empty-state"><span className="empty-icon">{icon}</span><h3>{title}</h3><p>{text}</p>{action}</div>;
}
export const SafetyNote = () => <div className="safety-note"><ShieldCheck size={17} /><span><b>Use caution with unverified information.</b> RESQGRID is a student prototype, not a replacement for official alerts, medical advice or emergency dispatch. In India, call <strong>112</strong> for emergencies.</span></div>;

export const PriorityBadge = ({ level, overridden }: { level: Level | null; overridden?: boolean }) =>
  level ? <span className={`badge prio-${level.toLowerCase()}`}>{level}{overridden ? ' (set by coordinator)' : ''}</span> : <span className="badge muted">Not assessed</span>;
export const VerifBadge = ({ status }: { status: string }) => <span className={`badge ver-${status.toLowerCase().replace(' ', '-')}`}>{status === 'Verified' && <CheckCircle2 size={11} />}{status}</span>;
export const ConfBadge = ({ label, score }: { label: string | null; score?: number | null }) => label ? <span className={`badge conf-${label.toLowerCase()}`}>Confidence: {label}{score != null ? ` (${score})` : ''}</span> : null;
export const StatusPill = ({ status }: { status: string }) => <span className={`badge st-${status.toLowerCase().replace(/\s+/g, '-')}`}>{status}</span>;
