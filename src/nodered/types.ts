export interface NodeRedNode {
  id: string;
  type: string;
  z?: string;
  [key: string]: unknown;
}

export interface NodeRedFlow {
  id: string;
  label?: string;
  disabled?: boolean;
  nodes?: NodeRedNode[];
  configs?: NodeRedNode[];
  [key: string]: unknown;
}

export interface FlowsResponse {
  rev: string;
  flows: NodeRedNode[];
}

export type DeploymentType = "nodes" | "flows" | "full" | "reload";

export interface PostFlowsRequest {
  flows: NodeRedNode[];
  rev: string;
  deploymentType?: DeploymentType;
}

export interface PostFlowsResult {
  rev: string;
}

export interface NodeSetInfo {
  id: string;
  module?: string;
  name?: string;
  enabled?: boolean;
  types?: string[];
  [key: string]: unknown;
}

export type ContextScope = "global" | "flow" | "node";
export type ContextValue = unknown;

export type NodeRedSettings = Record<string, unknown>;

export interface DiagnosticsReport {
  version?: string;
  nodejs?: string;
  [key: string]: unknown;
}

export type RuntimeState = "start" | "stop" | "safe";

export interface RuntimeStateResponse {
  state: RuntimeState;
  [key: string]: unknown;
}

export interface ModuleInstallResult {
  module?: string;
  version?: string;
  [key: string]: unknown;
}

export type NodePatch = Record<string, unknown>;

export interface ProbeEvent {
  type: string;
  msgid: string;
  from: string | null;
  to: string | null;
  port: number | null;
  ts: number;
  summary: string;
}
export interface ProbeEventsQuery {
  msg_id?: string;
  node_id?: string;
  limit?: number;
}
export interface ProbeEventsResponse {
  events: ProbeEvent[];
  count: number;
  capacity: number;
}
