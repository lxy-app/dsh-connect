package protocol

import (
	"encoding/json"
	"time"
)

const (
	MethodExpertLocalList     = "expert.local.list"
	MethodSessionExpertGet    = "session.expert.get"
	MethodSessionExpertPrompt = "session.expert.prompt"

	ConnectorMethodExpertSubmissionCreate = "expert.submission.create"
	ConnectorMethodExpertCatalogList      = "expert.catalog.list"
	ConnectorMethodExpertCatalogGet       = "expert.catalog.get"
)

const (
	ExpertStatusSubmitted = "submitted"
	ExpertStatusPublished = "published"
	ExpertStatusRejected  = "rejected"
	ExpertStatusWithdrawn = "withdrawn"
)

// ExpertRef identifies an immutable manifest by the digest of its exact UTF-8
// bytes. sha256 is transport metadata and is never part of manifestJson.
type ExpertRef struct {
	ExpertID string `json:"expertId"`
	Version  string `json:"version"`
	SHA256   string `json:"sha256"`
}

type ExpertBehavior struct {
	Identity      string `json:"identity"`
	Objectives    string `json:"objectives"`
	Workflow      string `json:"workflow"`
	OutputFormat  string `json:"outputFormat"`
	Guardrails    string `json:"guardrails"`
	Clarification string `json:"clarification"`
}

// ExpertManifest is the M1 role-only manifest. Dependency arrays are required
// to be present and empty; their item shape is intentionally not extensible.
type ExpertManifest struct {
	ManifestVersion int             `json:"manifestVersion"`
	ExpertID        string          `json:"expertId"`
	Version         string          `json:"version"`
	Title           string          `json:"title"`
	RoleLabel       string          `json:"roleLabel"`
	Summary         string          `json:"summary"`
	Scenarios       []string        `json:"scenarios"`
	Behavior        *ExpertBehavior `json:"behavior,omitempty"`
	Instructions    string          `json:"instructions,omitempty"`
	RoleText        string          `json:"roleText"`
	CompilerVersion string          `json:"compilerVersion"`
	RequiredSkills  []any           `json:"requiredSkills"`
	RequiredMcp     []any           `json:"requiredMcp"`
	AllowedMcp      []any           `json:"allowedMcp"`
	MinDshVersion   string          `json:"minDshVersion,omitempty"`
}

// ExpertRelease is an immutable desktop-submitted manifest plus its mutable
// review lifecycle. Only lifecycle metadata and revision may change.
type ExpertRelease struct {
	ReleaseID           string     `json:"releaseId"`
	ExpertID            string     `json:"expertId"`
	Version             string     `json:"version"`
	SHA256              string     `json:"sha256"`
	Status              string     `json:"status"`
	Revision            int64      `json:"revision"`
	ManifestJSON        string     `json:"manifestJson"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
	SubmittedByDeviceID string     `json:"submittedByDeviceId,omitempty"`
	SubmissionRequestID string     `json:"submissionRequestId,omitempty"`
	ReviewedBy          string     `json:"reviewedBy,omitempty"`
	ReviewedAt          *time.Time `json:"reviewedAt,omitempty"`
	ReviewReason        string     `json:"reviewReason,omitempty"`
	WithdrawnBy         string     `json:"withdrawnBy,omitempty"`
	WithdrawnAt         *time.Time `json:"withdrawnAt,omitempty"`
	WithdrawReason      string     `json:"withdrawReason,omitempty"`
}

type AdminExpertSubmissionListResponse struct {
	Submissions []ExpertRelease `json:"submissions"`
}

type AdminExpertApproveRequest struct {
	ExpectedRevision int64 `json:"expectedRevision"`
}

type AdminExpertRejectRequest struct {
	ExpectedRevision int64  `json:"expectedRevision"`
	Reason           string `json:"reason"`
}

type AdminExpertWithdrawRequest struct {
	ExpectedRevision int64  `json:"expectedRevision"`
	Reason           string `json:"reason"`
}

type ExpertSubmissionCreateParams struct {
	SubmissionRequestID string `json:"submissionRequestId"`
	ManifestJSON        string `json:"manifestJson"`
}

type ExpertCatalogGetParams struct {
	ReleaseID string `json:"releaseId"`
}

type ExpertCatalogItem struct {
	ReleaseID string    `json:"releaseId"`
	ExpertID  string    `json:"expertId"`
	Version   string    `json:"version"`
	SHA256    string    `json:"sha256"`
	Title     string    `json:"title"`
	RoleLabel string    `json:"roleLabel"`
	Summary   string    `json:"summary"`
	Status    string    `json:"status"`
	Revision  int64     `json:"revision"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type ExpertCatalogListResult struct {
	Items []ExpertCatalogItem `json:"items"`
}

type ExpertLocalListParams struct {
	WorkspaceID string `json:"workspaceId"`
}

type SessionExpertGetParams struct {
	SessionID   string `json:"sessionId"`
	WorkspaceID string `json:"workspaceId"`
}

// SessionExpertPromptParams always carries expertSelection. A nil selection is
// valid only together with clearExpert=true; it never means "keep current".
type SessionExpertPromptParams struct {
	SessionID       string        `json:"sessionId"`
	WorkspaceID     string        `json:"workspaceId"`
	Mode            string        `json:"mode"`
	Content         []ContentPart `json:"content"`
	ClientTimeZone  string        `json:"clientTimeZone,omitempty"`
	ExpertSelection *ExpertRef    `json:"expertSelection"`
	ClearExpert     *bool         `json:"clearExpert,omitempty"`
}

type SessionExpertPromptResult struct {
	SessionID string `json:"sessionId"`
	RequestID string `json:"requestId"`
	Status    string `json:"status"`
}

type MobileExpertSummary struct {
	ExpertID   string   `json:"expertId"`
	Version    string   `json:"version"`
	SHA256     string   `json:"sha256"`
	Title      string   `json:"title"`
	RoleLabel  string   `json:"roleLabel"`
	Summary    string   `json:"summary"`
	Origin     string   `json:"origin"`
	Status     string   `json:"status"`
	Selectable bool     `json:"selectable"`
	Blockers   []string `json:"blockers"`
}

type MobileExpertListResponse struct {
	Experts []MobileExpertSummary `json:"experts"`
}

type SessionExpertRef struct {
	ExpertID          string `json:"expertId"`
	Version           string `json:"version"`
	SHA256            string `json:"sha256"`
	EffectiveFromTurn uint64 `json:"effectiveFromTurn"`
	SelectionSeq      uint64 `json:"selectionSeq"`
}

// MobileSessionExpertResponse distinguishes an explicit ordinary-assistant
// selection from a Session with no expert selection fact.
type MobileSessionExpertResponse struct {
	SessionID    string            `json:"sessionId"`
	WorkspaceID  string            `json:"workspaceId"`
	Status       string            `json:"status"`
	Current      *SessionExpertRef `json:"current,omitempty"`
	Pending      *SessionExpertRef `json:"pending,omitempty"`
	CurrentClear *bool             `json:"currentClear,omitempty"`
	PendingClear *bool             `json:"pendingClear,omitempty"`
	Error        string            `json:"error,omitempty"`
}

// MobileExpertPromptRequest retains raw expertSelection so the Server can
// distinguish a required explicit null from an omitted field.
type MobileExpertPromptRequest struct {
	RequestID       string          `json:"requestId"`
	DeviceID        string          `json:"deviceId"`
	WorkspaceID     string          `json:"workspaceId"`
	ExpertSelection json.RawMessage `json:"expertSelection"`
	ClearExpert     *bool           `json:"clearExpert,omitempty"`
	Text            string          `json:"text"`
	TimeoutMS       int             `json:"timeoutMs,omitempty"`
}
