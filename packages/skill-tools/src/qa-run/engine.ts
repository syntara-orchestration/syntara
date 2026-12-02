import type { Leg, QaEvent, QaExecution, QaResult } from './contracts.js';
import { QaTimingSummarySchema } from './contracts.js';

export const viewports = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };
const priority = ['fail', 'blocked', 'needs-human', 'pass'] as const;
type Result = Omit<QaResult, 'type'>;
type Event<T extends QaEvent['type']> = Extract<QaEvent, { type: T }>;
const key = (checkId: string, leg: Leg) => `${checkId}/${leg}`;

export function createQaRun(initial: QaExecution, headSha: string) {
  let execution = initial;
  const supplemented = new Set<string>();
  const prerequisites = new Map<string, Event<'prerequisite'>>();
  const results = new Map<string, QaResult>();
  const reviewed = new Map<string, Event<'review'>>();
  const coverage = new Map<string, Event<'coverage'>>();
  const media = new Map<string, Event<'asset'>>();
  const publication = new Map<string, Event<'publication'>>();
  const selectedPublicationTargets = new Map<string, { readonly targetId: string; readonly targetIdentity: string }>();
  const timings: Event<'timing'>[] = [];
  let recommendations = '';
  let bundleSha256: string | undefined;

  function required(checkId: string): readonly Leg[] {
    const check = Object.hasOwn(execution.checks, checkId) ? execution.checks[checkId] : undefined;
    if (check === undefined) throw new Error(`Unknown check: ${checkId}`);
    return check.kind === 'ui' ? ['desktop', 'phone'] : ['backend'];
  }

  function checkLeg(checkId: string, leg: Leg) {
    if (!required(checkId).includes(leg)) throw new Error(`Unexpected leg: ${checkId}/${leg}`);
  }

  function missingDependencies(checkId: string) {
    return (execution.checks[checkId]?.prerequisites ?? []).filter((id) => prerequisites.get(id)?.outcome !== 'ready');
  }

  function getResult(checkId: string, leg: Leg): Result | undefined {
    const failed = missingDependencies(checkId).filter((id) => prerequisites.has(id));
    if (failed.length > 0) {
      return {
        checkId,
        leg,
        viewport: null,
        evidenceIds: [],
        verdict: 'blocked',
        observation: failed.map((id) => `${id}: ${prerequisites.get(id)?.evidence ?? ''}`).join('; '),
      };
    }
    return results.get(key(checkId, leg));
  }

  function resultsFor(checkId: string) {
    return required(checkId).flatMap((leg) => {
      const result = getResult(checkId, leg);
      return result === undefined ? [] : [result];
    });
  }

  function combined(checkId: string) {
    const legs = resultsFor(checkId);
    const verdict = priority.find((candidate) => legs.some((result) => result.verdict === candidate));
    const notes = legs
      .map((result) => `${result.leg}: ${result.verdict.toUpperCase()} — ${result.observation}`)
      .join('\n');
    return { verdict: legs.length === required(checkId).length ? (verdict ?? '') : '', notes };
  }

  function apply(event: QaEvent, persist: () => void) {
    const qaChanged = !['export', 'timing', 'publication', 'publication-selection'].includes(event.type);
    if (qaChanged && publication.size > 0) throw new Error('Published or attempted evidence is frozen for this run.');
    switch (event.type) {
      case 'prerequisite': {
        if (!Object.hasOwn(execution.prerequisites, event.id)) throw new Error(`Unknown prerequisite: ${event.id}`);
        const previous = prerequisites.get(event.id);
        if (previous?.outcome === event.outcome && previous.evidence === event.evidence) return;
        persist();
        prerequisites.set(event.id, event);
        for (const [id, check] of Object.entries(execution.checks)) {
          if (!check.prerequisites.includes(event.id)) continue;
          for (const leg of required(id)) {
            results.delete(key(id, leg));
            reviewed.delete(key(id, leg));
          }
        }
        break;
      }
      case 'result': {
        const { checkId, leg, viewport, evidenceIds, verdict } = event;
        checkLeg(checkId, leg);
        const unrun =
          viewport === null && evidenceIds.length === 0 && (verdict === 'blocked' || verdict === 'needs-human');
        if (missingDependencies(checkId).length > 0 && !unrun) {
          throw new Error('Resolve the shared prerequisite before recording individual evidence.');
        }
        if (
          leg === 'backend'
            ? viewport !== null
            : viewport === null
              ? !['blocked', 'needs-human'].includes(verdict)
              : viewport.width !== viewports[leg].width || viewport.height !== viewports[leg].height
        ) {
          throw new Error(`Invalid observed viewport for ${checkId}/${leg}`);
        }
        if (
          evidenceIds.some((id) => {
            const asset = media.get(id);
            return asset?.checkId !== checkId || asset.leg !== leg;
          })
        )
          throw new Error('Evidence must belong to this check leg and run.');
        persist();
        results.set(key(checkId, leg), event);
        reviewed.delete(key(checkId, leg));
        break;
      }
      case 'review':
        for (const finding of event.findings) {
          checkLeg(finding.checkId, finding.leg);
          const observed = getResult(finding.checkId, finding.leg);
          if (
            observed?.verdict !== finding.verdict ||
            observed.observation !== finding.observation ||
            !['blocked', 'needs-human'].includes(finding.verdict)
          ) {
            throw new Error('Fresh-eyes review must identify the current blocked or needs-human result.');
          }
        }
        persist();
        for (const finding of event.findings) reviewed.set(key(finding.checkId, finding.leg), event);
        break;
      case 'supplement': {
        const requirement = Object.hasOwn(execution.requirements, event.requirementId)
          ? execution.requirements[event.requirementId]
          : undefined;
        if (
          requirement === undefined ||
          supplemented.has(event.requirementId) ||
          Object.hasOwn(execution.checks, event.check.id) ||
          event.check.criteriaMapping.length !== 1 ||
          event.check.criteriaMapping[0] !== event.requirementId ||
          event.prerequisites.some((id) => !Object.hasOwn(execution.prerequisites, id))
        ) {
          throw new Error('A follow-up requires a unique check ID, one known criterion, and declared prerequisites.');
        }
        persist();
        supplemented.add(event.requirementId);
        coverage.delete(event.requirementId);
        execution = {
          ...execution,
          checks: { ...execution.checks, [event.check.id]: { kind: event.kind, prerequisites: event.prerequisites } },
          requirements: {
            ...execution.requirements,
            [event.requirementId]: { ...requirement, checkIds: [...requirement.checkIds, event.check.id] },
          },
        };
        break;
      }
      case 'coverage': {
        const requirement = Object.hasOwn(execution.requirements, event.requirementId)
          ? execution.requirements[event.requirementId]
          : undefined;
        if (requirement === undefined) throw new Error('Unknown acceptance requirement.');
        const decision = event.decision;
        if (decision.kind === 'ci' && decision.headSha !== headSha)
          throw new Error('CI evidence is for a different PR revision.');
        if (decision.kind === 'checks') {
          for (const id of decision.checkIds) required(id);
        }
        persist();
        coverage.set(event.requirementId, event);
        break;
      }
      case 'asset':
        if (event.leg === null) required(event.checkId);
        else checkLeg(event.checkId, event.leg);
        if (media.has(event.id)) throw new Error('Evidence ID already exists.');
        persist();
        media.set(event.id, event);
        break;
      case 'remove-asset':
        if (!media.has(event.id) || [...results.values()].some((result) => result.evidenceIds.includes(event.id))) {
          throw new Error('Evidence is in use or is missing.');
        }
        persist();
        media.delete(event.id);
        break;
      case 'timing':
        if (event.checkId !== undefined) {
          if (event.leg !== undefined) checkLeg(event.checkId, event.leg);
          else required(event.checkId);
        } else if (event.leg !== undefined) {
          throw new Error('A timing leg requires a stable check ID.');
        }
        persist();
        timings.push(event);
        break;
      case 'recommendations':
        persist();
        recommendations = event.text;
        break;
      case 'export':
        assertComplete();
        if (bundleSha256 !== undefined && bundleSha256 !== event.bundleSha256)
          throw new Error('The current checkpoint already has an export.');
        persist();
        bundleSha256 = event.bundleSha256;
        break;
      case 'publication':
        if (bundleSha256 !== event.bundleSha256)
          throw new Error('Publication receipt must match the current exported bundle.');
        if (selectedPublicationTargets.get(event.targetId)?.targetIdentity !== event.targetIdentity) {
          throw new Error('Publication target was not selected for this bundle.');
        }
        if (publication.get(event.targetId)?.result.outcome === 'verified')
          throw new Error('Publication target is already verified.');
        persist();
        publication.set(event.targetId, event);
        break;
      case 'publication-selection':
        if (bundleSha256 !== event.bundleSha256)
          throw new Error('Publication selection must match the current exported bundle.');
        if (publication.size > 0) throw new Error('Publication targets are frozen after a write attempt.');
        persist();
        selectedPublicationTargets.clear();
        for (const target of event.targets) selectedPublicationTargets.set(target.targetId, target);
        break;
    }
    if (qaChanged) {
      bundleSha256 = undefined;
      selectedPublicationTargets.clear();
    }
  }

  function audit() {
    return Object.entries(execution.requirements).map(([id, requirement]) => {
      const decision = coverage.get(id)?.decision;
      const ids = decision?.kind === 'checks' ? decision.checkIds : requirement.checkIds;
      let status: string = 'unreviewed';
      if (decision?.kind === 'gap') status = 'gap';
      if (decision?.kind === 'ci') status = 'pass';
      if (decision?.kind === 'checks') {
        const verdicts = ids.map((id) => combined(id).verdict);
        status = verdicts.includes('') ? 'pending' : (priority.find((value) => verdicts.includes(value)) ?? 'gap');
      }
      return { id, ...requirement, checkIds: ids, status, decision };
    });
  }

  function assertComplete() {
    for (const id of Object.keys(execution.checks)) {
      for (const leg of required(id)) {
        const result = getResult(id, leg);
        if (result === undefined) throw new Error(`Pending check: ${id}/${leg}`);
        if ((result.verdict === 'blocked' || result.verdict === 'needs-human') && !reviewed.has(key(id, leg))) {
          throw new Error(`Fresh-eyes review required: ${id}/${leg}`);
        }
      }
    }
    const unreviewed = audit().filter((item) => item.status === 'unreviewed');
    if (unreviewed.length > 0) throw new Error(`Audit coverage for: ${unreviewed.map((item) => item.id).join(', ')}`);
  }

  function publicationStatus() {
    const statuses = [...publication.values()].map((receipt) => receipt.result.outcome);
    if (selectedPublicationTargets.size === 0) return 'local-only';
    if (statuses.length === 0) return 'not-started';
    if (statuses.includes('unknown')) return 'unknown';
    const verified = statuses.filter((status) => status === 'verified').length;
    if (publication.size < selectedPublicationTargets.size) return 'partial';
    if (verified === selectedPublicationTargets.size) return 'complete';
    return verified === 0 ? 'blocked' : 'partial';
  }

  function snapshot() {
    return {
      results: Object.fromEntries(
        Object.keys(execution.checks).map((id) => [
          id,
          resultsFor(id).map(({ checkId, leg, verdict, viewport, evidenceIds, observation }) => ({
            checkId,
            leg,
            verdict,
            viewport,
            evidenceIds,
            observation,
            reviewed: reviewed.has(key(checkId, leg)),
          })),
        ]),
      ),
      prerequisites: Object.fromEntries(prerequisites),
      reviews: [...new Set(reviewed.values())].map((review) => ({
        ...review,
        findings: review.findings.filter((finding) => reviewed.get(key(finding.checkId, finding.leg)) === review),
      })),
      recommendations,
      assets: [...media.values()],
      coverage: audit(),
      sourceGaps: execution.sourceGaps,
      bundleSha256,
      publication: {
        status: publicationStatus(),
        selectedTargets: [...selectedPublicationTargets.values()],
        receipts: Object.fromEntries(publication),
      },
    };
  }

  function summary(runId: string, createdAt: string, now: string) {
    const phases = new Map<string, { calls: number; durationMs: number }>();
    const active: [number, number][] = [];
    const approval: [number, number][] = [];
    let timeoutMs = 0;
    let retryMs = 0;
    for (const event of timings) {
      const phase = phases.get(event.phase) ?? { calls: 0, durationMs: 0 };
      phases.set(event.phase, { calls: phase.calls + 1, durationMs: phase.durationMs + event.durationMs });
      const interval: [number, number] = [Date.parse(event.startedAt), Date.parse(event.endedAt)];
      if (event.phase === 'approval') approval.push(interval);
      else active.push(interval);
      if (event.outcome === 'timeout') timeoutMs += event.durationMs;
      if (event.outcome === 'retry') retryMs += event.durationMs;
    }
    const startedAt = timings.reduce(
      (first, event) => Math.min(first, Date.parse(event.startedAt)),
      Date.parse(createdAt),
    );
    const lastMeasured = timings.reduce(
      (last, event) => Math.max(last, Date.parse(event.endedAt)),
      Date.parse(createdAt),
    );
    const endedAt = bundleSha256 === undefined ? Date.parse(now) : lastMeasured;
    const measuredActiveMs = unionDuration(active);
    return QaTimingSummarySchema.parse({
      schemaVersion: 1,
      runId,
      elapsedMs: Math.max(0, endedAt - startedAt),
      measuredActiveMs,
      overlappingPhaseMs: active.reduce((sum, [start, end]) => sum + end - start, 0) - measuredActiveMs,
      humanApprovalMs: unionDuration(approval),
      timeoutMs,
      retryMs,
      phases: Object.fromEntries(phases),
      completedCheckLegs: Object.keys(execution.checks).reduce((sum, id) => sum + resultsFor(id).length, 0),
    });
  }
  return { apply, snapshot, summary, assertComplete, combined };
}

function unionDuration(intervals: [number, number][]) {
  let total = 0;
  let end = 0;
  for (const [start, next] of intervals.sort(([left], [right]) => left - right)) {
    total += Math.max(0, next - Math.max(end, start));
    end = Math.max(end, next);
  }
  return total;
}
