{{/*
Expand the name of the chart.
*/}}
{{- define "node-red-flow-mcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "node-red-flow-mcp.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "node-red-flow-mcp.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels.
*/}}
{{- define "node-red-flow-mcp.labels" -}}
helm.sh/chart: {{ include "node-red-flow-mcp.chart" . }}
{{ include "node-red-flow-mcp.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels.
*/}}
{{- define "node-red-flow-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "node-red-flow-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Service account name.
*/}}
{{- define "node-red-flow-mcp.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "node-red-flow-mcp.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Secret name holding MCP client authentication.
*/}}
{{- define "node-red-flow-mcp.mcpSecretName" -}}
{{- if .Values.mcpAuth.existingSecret }}
{{- .Values.mcpAuth.existingSecret }}
{{- else }}
{{- printf "%s-mcp-auth" (include "node-red-flow-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{/*
Secret name holding Node-RED credentials (only used when nodeRed.auth.mode != "none").
*/}}
{{- define "node-red-flow-mcp.nodeRedSecretName" -}}
{{- if .Values.nodeRed.auth.existingSecret }}
{{- .Values.nodeRed.auth.existingSecret }}
{{- else }}
{{- printf "%s-nodered-auth" (include "node-red-flow-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{/*
PersistentVolumeClaim name.
*/}}
{{- define "node-red-flow-mcp.pvcName" -}}
{{- if .Values.persistence.existingClaim }}
{{- .Values.persistence.existingClaim }}
{{- else }}
{{- printf "%s-data" (include "node-red-flow-mcp.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
