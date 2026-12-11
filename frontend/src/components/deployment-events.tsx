import { ActivityTimeline } from '@/components/activity-timeline';
import { deploymentModelDownloadScope } from '@/lib/model-downloads';
import type {
  Deployment,
  DeploymentSet,
  Job,
  OperationEvent,
  Registry,
} from '@/types';

export function DeploymentEvents({
  scopeId,
  members,
  pool,
  data,
  events,
  request,
  filterType,
  filterOutcome,
  refresh,
}: {
  scopeId: string;
  members: readonly Deployment[];
  pool?: DeploymentSet;
  data: Registry;
  events: OperationEvent[];
  request?: string;
  filterType?: string;
  filterOutcome?: string;
  refresh: () => void;
}) {
  const memberIds = members.map((member) => member.id);
  const ids = new Set([scopeId, ...memberIds]);
  const scopedEvents = new Map<number, OperationEvent>();
  const scopedJobs = new Map<string, Job>();
  for (const event of events)
    if (event.deployment_id && ids.has(event.deployment_id))
      scopedEvents.set(event.seq, event);
  for (const member of members) {
    const origin = deploymentModelDownloadScope(
      member,
      data.models,
      data.jobs,
      events,
    );
    for (const job of origin.jobs) scopedJobs.set(job.id, job);
    for (const event of origin.events) scopedEvents.set(event.seq, event);
  }
  return (
    <ActivityTimeline
      events={[...scopedEvents.values()]}
      deployments={pool ? [...data.deployments, pool] : data.deployments}
      jobs={[...scopedJobs.values()]}
      scopeLabel="Deployment events"
      includeRequests={memberIds.length > 0}
      requestDeploymentId={scopeId}
      requestMemberIds={memberIds}
      requestTimelinePath={`deployments/${encodeURIComponent(scopeId)}/events`}
      omitRequestSubject={!pool}
      request={request}
      filters
      filterCategories={
        memberIds.length
          ? ['request', 'download', 'deployment']
          : ['deployment']
      }
      filterType={filterType}
      filterOutcome={filterOutcome}
      refresh={refresh}
    />
  );
}
