import type { components, operations } from "./management-api.generated";

type Deployment = components["schemas"]["Deployment"];
type Approval = components["schemas"]["Approval"];
type Operation = components["schemas"]["Operation"];
type Failure = components["schemas"]["Error"];

// These accesses fail compilation if wire fields or operation spellings drift.
export function reviewedStart(
  deployment: Deployment,
  approval: Approval,
  key: string,
): {
  path: operations["startDeployment"]["parameters"]["path"];
  query: operations["startDeployment"]["parameters"]["query"];
  header: operations["startDeployment"]["parameters"]["header"];
  body: operations["startDeployment"]["requestBody"]["content"]["application/json"];
} {
  return {
    path: { deployment_id: deployment.deployment_id },
    query: { node_id: deployment.node_id },
    header: {
      "If-Match": `"${deployment.node_id}/${deployment.deployment_id}/${deployment.revision}"`,
      "Idempotency-Key": key,
    },
    body: approval,
  };
}

export function accepted(
  response: operations["startDeployment"]["responses"][202]["content"]["application/json"],
): Operation {
  return response;
}

export function revisionFailure(
  response: operations["proposeDeployment"]["responses"][412]["content"]["application/json"],
): string | null {
  return response.error.current_revision;
}

export function recovery(error: Failure): "refresh" | "review" | "deny" | "inspect" {
  switch (error.error.code) {
    case "revision_conflict":
    case "cursor_expired":
      return "refresh";
    case "plan_invalid":
    case "plan_expired":
      return "review";
    case "scope_denied":
    case "unauthenticated":
      return "deny";
    default:
      return "inspect";
  }
}

export function terminalTransfer(job: components["schemas"]["Job"]): boolean {
  return job.state === "cancelled" && job.result?.cleanup_confirmed === true;
}

const noNumericRevision: components["schemas"]["Revision"] = "18446744073709551615";
// @ts-expect-error Revisions must never lose precision through JavaScript numbers.
const numericRevision: components["schemas"]["Revision"] = 7;
// @ts-expect-error An inference credential is not a management approval payload.
const invalidApproval: Approval = { inference_token: "example-only" };
void noNumericRevision;
void numericRevision;
void invalidApproval;
