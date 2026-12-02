import { AlertTriangle, CheckCircle2, Circle, Eye } from 'lucide-react';
import type { Incident } from './types';
import { ConfBadge, PriorityBadge, VerifBadge, levelOf } from './ui';

/** Explainable assessment: shows WHY an incident has its priority and what still needs verifying. */
export default function AssessmentPanel({ incident: i, coordinator }: { incident: Incident; coordinator?: boolean }) {
  const level = levelOf(i);
  return <section className="panel assessment">
    <div className="assess-head"><span className="eyebrow">INCIDENT ASSESSMENT</span><div className="assess-badges"><PriorityBadge level={level} overridden={Boolean(i.priorityOverride)} /><VerifBadge status={i.verificationStatus} /><ConfBadge label={i.confidenceLabel} score={i.confidence} /></div></div>
    {i.priorityOverride && <p className="muted-line">Calculated priority was <b>{i.priorityLevel}</b>; a coordinator set it to <b>{i.priorityOverride}</b>.</p>}
    {i.priorityFactors?.length ? <>
      <h4>Assessment factors</h4>
      <ul className="factor-list">{i.priorityFactors.map(f => <li key={f.key} className={f.met ? 'met' : ''}>{f.met ? <CheckCircle2 size={15} /> : <Circle size={15} />}<div><b>{f.label}</b><small>{f.detail}</small></div>{coordinator && <span className="pts">{f.points}/{f.max}</span>}</li>)}</ul>
      {coordinator && i.priorityScore != null && <p className="muted-line">Experimental score: <b>{i.priorityScore}/100</b>. It helps order the queue only; it never decides who receives help.</p>}
    </> : <p className="muted-line">Priority is assessed automatically and reviewed by a coordinator.</p>}
    {i.confidenceReasons?.length ? <details><summary>Why this confidence level?</summary><ul className="plain-list">{i.confidenceReasons.map((r, k) => <li key={k}>{r}</li>)}</ul></details> : null}
    {i.missingInfo?.length ? <><h4>Information requiring verification</h4><ul className="warn-list">{i.missingInfo.map((m, k) => <li key={k}><AlertTriangle size={14} />{m}</li>)}</ul></> : null}
    <div className="review-banner"><Eye size={16} /><span><b>Recommendation:</b> {i.reviewStatus === 'Reviewed' ? 'Reviewed by a coordinator.' : 'Coordinator review required.'} Scores are experimental and never allocate resources on their own.</span></div>
  </section>;
}
