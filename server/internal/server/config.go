package server

import (
	"errors"
	"time"
)

const maxCommandTimeout = 2 * time.Minute

type Config struct {
	BootstrapToken        string
	DatabaseURL           string
	ServerURL             string
	PairingCodeTTL        time.Duration
	PairingChallengeTTL   time.Duration
	MobileAccessTokenTTL  time.Duration
	MobileRefreshTokenTTL time.Duration
	// MobileRefreshReuseGrace keeps the refresh token retired by the last
	// rotation acceptable for a retry, so a lost rotation response does not
	// force the phone to log in again. Zero retires it immediately; cmd/server
	// defaults it to 24h.
	MobileRefreshReuseGrace time.Duration
	CommandTimeout          time.Duration
	MaxPayloadBytes         int64
	HeartbeatInterval       time.Duration
	WriteTimeout            time.Duration
	EventBuffer             int
	AdminSessionTTL         time.Duration
	AdminOrigin             string

	InvitationCodeTTL       time.Duration
	InvitationActivationTTL time.Duration
	InvitationEmailMode     string
	InvitationEmailSender   InvitationEmailSender
	InvitationSMTP          SMTPInvitationEmailConfig

	// AttachmentsMode is off | read | readwrite. "read" lets a phone download
	// files a session declared; anything else is rejected at startup.
	AttachmentsMode string
	// MaxAttachmentBytes caps one declared file the Connector may upload.
	MaxAttachmentBytes int64
	// MaxAttachmentStoreBytes caps the whole blob directory.
	MaxAttachmentStoreBytes int64
	// AttachmentTTL is how long an unread blob is retained.
	AttachmentTTL time.Duration
	// AttachmentDir holds the content-addressed blobs; container deployments
	// must mount a volume here or blobs vanish when the container is recreated.
	AttachmentDir string
	// PreviewWorkerURL is the isolated Office-to-PDF Worker base URL. Empty
	// leaves PDF previews available but makes Office previews unavailable.
	PreviewWorkerURL string
	// PreviewWorkerToken authenticates Server-to-Worker conversion requests.
	PreviewWorkerToken string
	// PreviewTimeout bounds one detached conversion, including the HTTP response.
	PreviewTimeout time.Duration
	// MaxPreviewBytes caps source documents and derived PDF responses.
	MaxPreviewBytes int64

	BootstrapOwnerEmail    string
	BootstrapOwnerPassword string
	BootstrapOwnerName     string
}

func (c Config) withDefaults() (Config, error) {
	if c.BootstrapToken == "" {
		return Config{}, errors.New("DSH_CONNECT_BOOTSTRAP_TOKEN is required")
	}
	if c.DatabaseURL == "" {
		c.DatabaseURL = "postgres://dsh:dsh@127.0.0.1:5432/dsh_connect?sslmode=disable"
	}
	if c.ServerURL == "" {
		c.ServerURL = "http://127.0.0.1:8787"
	}
	if c.PairingCodeTTL == 0 {
		c.PairingCodeTTL = 10 * time.Minute
	}
	if c.PairingChallengeTTL == 0 {
		c.PairingChallengeTTL = 5 * time.Minute
	}
	if c.MobileAccessTokenTTL == 0 {
		c.MobileAccessTokenTTL = 15 * time.Minute
	}
	if c.MobileRefreshTokenTTL == 0 {
		c.MobileRefreshTokenTTL = 30 * 24 * time.Hour
	}
	if c.CommandTimeout == 0 {
		c.CommandTimeout = 15 * time.Second
	}
	if c.MaxPayloadBytes == 0 {
		c.MaxPayloadBytes = 64 << 10
	}
	if c.HeartbeatInterval == 0 {
		c.HeartbeatInterval = 20 * time.Second
	}
	if c.WriteTimeout == 0 {
		c.WriteTimeout = 5 * time.Second
	}
	if c.EventBuffer == 0 {
		c.EventBuffer = 64
	}
	if c.AdminSessionTTL == 0 {
		c.AdminSessionTTL = 12 * time.Hour
	}
	if c.InvitationCodeTTL == 0 {
		c.InvitationCodeTTL = 15 * time.Minute
	}
	if c.InvitationActivationTTL == 0 {
		c.InvitationActivationTTL = 15 * time.Minute
	}
	if c.InvitationEmailMode == "" {
		if c.InvitationEmailSender != nil {
			c.InvitationEmailMode = "custom"
		} else {
			c.InvitationEmailMode = "disabled"
		}
	}
	if c.AttachmentsMode == "" {
		c.AttachmentsMode = attachmentsModeRead
	}
	if c.MaxAttachmentBytes == 0 {
		c.MaxAttachmentBytes = 20 << 20
	}
	if c.MaxAttachmentStoreBytes == 0 {
		c.MaxAttachmentStoreBytes = 2 << 30
	}
	if c.AttachmentTTL == 0 {
		c.AttachmentTTL = 7 * 24 * time.Hour
	}
	if c.AttachmentDir == "" {
		c.AttachmentDir = "dsh-connect-attachments"
	}
	if c.PreviewTimeout == 0 {
		c.PreviewTimeout = 90 * time.Second
	}
	if c.MaxPreviewBytes == 0 {
		c.MaxPreviewBytes = 50 << 20
	}
	if c.BootstrapOwnerName == "" {
		c.BootstrapOwnerName = "Owner"
	}
	if c.PairingCodeTTL < 0 || c.PairingChallengeTTL < 0 || c.CommandTimeout < 0 || c.CommandTimeout > maxCommandTimeout {
		return Config{}, errors.New("invalid timeout configuration")
	}
	if c.MobileAccessTokenTTL <= 0 || c.MobileRefreshTokenTTL <= 0 {
		return Config{}, errors.New("invalid mobile token TTL configuration")
	}
	if c.MobileRefreshReuseGrace < 0 {
		return Config{}, errors.New("invalid mobile refresh reuse grace")
	}
	if c.MaxPayloadBytes < 1024 || c.HeartbeatInterval <= 0 || c.WriteTimeout <= 0 || c.EventBuffer < 1 {
		return Config{}, errors.New("invalid payload, heartbeat, or buffer configuration")
	}
	if c.AdminSessionTTL <= 0 {
		return Config{}, errors.New("invalid admin session TTL")
	}
	if c.InvitationCodeTTL <= 0 || c.InvitationActivationTTL <= 0 {
		return Config{}, errors.New("invalid invitation verification TTL configuration")
	}
	switch c.InvitationEmailMode {
	case "disabled", "smtp":
	case "custom":
		if c.InvitationEmailSender == nil {
			return Config{}, errors.New("custom invitation email mode requires InvitationEmailSender")
		}
	default:
		return Config{}, errors.New("DSH_CONNECT_INVITATION_EMAIL_MODE must be disabled or smtp")
	}
	switch c.AttachmentsMode {
	case attachmentsModeOff, attachmentsModeRead, attachmentsModeReadWrite:
	default:
		return Config{}, errors.New("DSH_CONNECT_ATTACHMENTS must be off, read or readwrite")
	}
	if c.MaxAttachmentBytes < 1 || c.MaxAttachmentStoreBytes < c.MaxAttachmentBytes || c.AttachmentTTL <= 0 {
		return Config{}, errors.New("invalid attachment size or TTL configuration")
	}
	if c.PreviewTimeout <= 0 || c.MaxPreviewBytes < 1 {
		return Config{}, errors.New("invalid preview size or timeout configuration")
	}
	if c.PreviewWorkerURL != "" && c.PreviewWorkerToken == "" {
		return Config{}, errors.New("DSH_CONNECT_PREVIEW_WORKER_TOKEN must be set when DSH_CONNECT_PREVIEW_WORKER_URL is configured")
	}
	return c, nil
}

// Attachment mode values. M1 implements "read"; "readwrite" is reserved for
// the mobile upload path and currently behaves like "read".
const (
	attachmentsModeOff       = "off"
	attachmentsModeRead      = "read"
	attachmentsModeReadWrite = "readwrite"
)
