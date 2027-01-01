import type { Draft } from "../draft/types.js";
import type { ErrorCode } from "../errors.js";
import type { NodeRedNode } from "../nodered/types.js";

/** Minimal palette schema shape consumed by the validator (mirrors src/palette/extractor.ts). */
export interface SchemaDefault {
  value?: unknown;
  type?: string;
  required?: boolean;
  config_type?: string;
}

export interface NodeSchemaLike {
  type?: string;
  category?: string;
  defaults?: Record<string, SchemaDefault | undefined>;
  credentials?: string[];
  inputs?: number;
  outputs?: { dynamic?: boolean; count?: number; min?: number } | number;
}

export type SchemaSource =
  | Map<string, NodeSchemaLike>
  | Record<string, NodeSchemaLike>
  | NodeSchemaLike[]
  | ((type: string) => NodeSchemaLike | undefined)
  | { get(type: string): NodeSchemaLike | undefined };

export type ProtectedFlowSpec = { ids?: Iterable<string>; labels?: Iterable<string> } | Iterable<string>;

export interface ValidateOptions {
  schemas?: SchemaSource;
  /** Previous live flows: enables delete+recreate credential detection and a base diff. */
  base_flows?: NodeRedNode[];
  touched?: string[];
  protectedFlows?: ProtectedFlowSpec;
  context_stores?: string[] | { global?: string[]; flow?: string[] };
  multiple_context_stores?: boolean;
}

export type WarningCode =
  | "unreachable_node"
  | "function_missing_return"
  | "context_store_unqualified"
  | "hardware_tab_missing_catch"
  | "overlapping_coords"
  | "duplicate_mqtt_subscription"
  | "pre_existing_error"
  | "baseline_unavailable"
  | "palette_unavailable";

export interface ValidationError {
  code: ErrorCode;
  message: string;
  node_id?: string;
  node_ids?: string[];
  tab_id?: string;
  field?: string;
  line?: number;
  column?: number;
  [key: string]: unknown;
}

export interface ValidationWarning {
  code: WarningCode;
  message: string;
  node_id?: string;
  node_ids?: string[];
  tab_id?: string;
  field?: string;
  [key: string]: unknown;
}

export interface SubflowInstance {
  id: string;
  z: string;
  tab_label?: string;
}

export interface SubflowFanout {
  subflow_id: string;
  subflow_label?: string;
  instances: SubflowInstance[];
  tabs: { id: string; label?: string }[];
}

export interface BlastRadius {
  touched_node_ids: string[];
  touched_tab_ids: string[];
  touched_tabs: { id: string; label?: string }[];
  touched_tab_labels: string[];
  restart_scope: "nodes" | "flows" | "full";
  subflow_fanout: SubflowFanout[];
  protected_flow: boolean;
  protected_tabs: string[];
}

export interface ValidateResult {
  ok: boolean;
  errors: ValidationError[];
  warnings: ValidationWarning[];
  blast_radius: BlastRadius;
}

export type DraftInput = Pick<Draft, "flows" | "ops"> & Partial<Pick<Draft, "flow_ids" | "draft_id">>;
