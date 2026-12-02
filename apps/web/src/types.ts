export type Role = 'public' | 'provider' | 'coordinator';
export type User = { id: string; name: string; email: string; role: Role; providerId: string | null };
export type Level = 'Critical' | 'High' | 'Moderate' | 'Low';
export type Factor = { key: string; label: string; points: number; max: number; detail: string; met: boolean };
export type Incident = {
  id: string; title: string; description: string; incidentType: string; status: string; urgency: number; peopleAffected: number;
  locationLabel: string; lat: number; lon: number; sourceMode?: string; verified: boolean; verificationStatus: 'Unverified' | 'Under review' | 'Verified' | 'Rejected';
  priorityScore: number | null; priorityLevel: Level | null; priorityOverride: Level | null; confidence: number | null; confidenceLabel: 'Low' | 'Medium' | 'High' | null;
  reviewStatus: string; createdAt: string; reportedAt: string; updatedAt: string; possibleDuplicateOf: string | null; mine: boolean;
  confirmations: number; disputes: number; evidenceCount: number;
  priorityFactors?: Factor[]; confidenceReasons?: string[]; missingInfo?: string[]; aiSummary?: Analysis | null; aiMode?: string | null;
  reviewNote?: string | null; reviewedAt?: string | null; reporterName?: string | null; peopleVerified?: boolean; assessedAt?: string | null;
};
export type Analysis = {
  category: string | null; summary: string; immediateNeeds: string[]; peopleAffected: number | null; missingInformation: string[];
  followUpQuestions: string[]; urgencyHint: 'low' | 'medium' | 'high' | null; mode: 'RULE_BASED' | 'GEMINI_ASSISTED'; note: string;
};
export type ResourceLine = { id: string; resourceType: string; quantityTotal: number; quantityAvailable: number; quantityReserved: number; status: string; lastVerifiedAt: string | null; updatedAt: string };
export type Provider = { id: string; name: string; providerType: string; lat: number; lon: number; verified: boolean; sourceMode: string; updatedAt: string; verifiedAt?: string | null; contactName?: string | null; contactPhone?: string | null; resources: ResourceLine[] };
export type Allocation = {
  id: string; incidentId: string; resourceId: string; providerId: string; providerName: string; providerVerified: boolean; resourceType: string; quantity: number; status: string;
  score: number | null; rationale: any; reserved: boolean; approvedBy: string | null; approvedAt: string | null; declineReason: string | null; createdAt: string; updatedAt: string;
  incidentTitle?: string; incidentType?: string; locationLabel?: string; incidentLat?: number; incidentLon?: number; urgency?: number; peopleAffected?: number; priorityLevel?: Level | null;
};
export type Requirement = { resourceType: string; needed: number; committed: number; planned: number; unmet: number; availableNearby: number; candidates: number; source: string };
export type Plan = { requirements: Requirement[]; unmet: { resourceType: string; quantity: number }[]; allocations: Allocation[] };
export type Notification = { id: string; type: string; title: string; body: string; incidentId: string | null; allocationId: string | null; readAt: string | null; createdAt: string };
export type Overview = Record<string, number | string | boolean>;
export type Announcement = { id: string; title: string; body: string; areaLabel: string; lat: number | null; lon: number | null; radiusKm: number | null; createdAt: string; expiresAt: string | null };

export type ReportPayload = { title: string; description: string; incidentType: string; urgency: number; peopleAffected: number; locationLabel: string; lat: number; lon: number };
export type Ctx = {
  user: User; incidents: Incident[]; providers: Provider[]; overview: Overview; online: boolean; stale: string | null;
  refresh: () => Promise<void>; say: (m: string) => void; fail: (m: string) => void; go: (page: string) => void; openIncident: (id: string) => void;
  outboxCount: number; syncNow: () => Promise<void>; bumpOutbox: () => void;
};
