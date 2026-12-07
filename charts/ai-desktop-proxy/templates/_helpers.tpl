{{- define "adp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "adp.fullname" -}}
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

{{- define "adp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "adp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "adp.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "adp.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "adp.secretName" -}}
{{- default (printf "%s-web" (include "adp.fullname" .)) .Values.web.auth.existingSecret }}
{{- end }}

{{- define "adp.claimName" -}}
{{- default (printf "%s-data" (include "adp.fullname" .)) .Values.persistence.existingClaim }}
{{- end }}

{{/* Host names the API accepts: its ingress hosts, this release's API Service names and any extra ones. */}}
{{- define "adp.apiAllowedHosts" -}}
{{- $svc := printf "%s-api" (include "adp.fullname" .) -}}
{{- $hosts := list $svc (printf "%s.%s" $svc .Release.Namespace) (printf "%s.%s.svc" $svc .Release.Namespace) (printf "%s.%s.svc.cluster.local" $svc .Release.Namespace) -}}
{{- if .Values.api.ingress.enabled }}
{{- range .Values.api.ingress.hosts }}{{ $hosts = append $hosts .host }}{{ end }}
{{- end }}
{{- join "," (concat $hosts .Values.api.allowedHosts | uniq) }}
{{- end }}

{{/* Host names the web interface accepts: its ingress hosts, this release's web Service names and any extra ones. */}}
{{- define "adp.webAllowedHosts" -}}
{{- $svc := printf "%s-web" (include "adp.fullname" .) -}}
{{- $hosts := list $svc (printf "%s.%s" $svc .Release.Namespace) (printf "%s.%s.svc" $svc .Release.Namespace) (printf "%s.%s.svc.cluster.local" $svc .Release.Namespace) -}}
{{- if .Values.web.ingress.enabled }}
{{- range .Values.web.ingress.hosts }}{{ $hosts = append $hosts .host }}{{ end }}
{{- end }}
{{- join "," (concat $hosts .Values.web.allowedHosts | uniq) }}
{{- end }}

{{- define "adp.apiPublicUrl" -}}
{{- if .Values.api.publicUrl }}
{{- .Values.api.publicUrl }}
{{- else if and .Values.api.ingress.enabled .Values.api.ingress.hosts }}
{{- $host := (first .Values.api.ingress.hosts).host }}
{{- $tls := false }}
{{- range .Values.api.ingress.tls }}{{ if has $host .hosts }}{{ $tls = true }}{{ end }}{{ end }}
{{- printf "%s://%s" (ternary "https" "http" $tls) $host }}
{{- end }}
{{- end }}
