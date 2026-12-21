package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"net/smtp"
	"strconv"
	"strings"
	"time"
)

// InvitationEmailSender delivers invitation verification codes by email.
type InvitationEmailSender interface {
	SendInvitationVerification(ctx context.Context, email, code string, expiresAt time.Time) error
}

// SMTPInvitationEmailConfig configures an SMTP invitation email sender.
type SMTPInvitationEmailConfig struct {
	Address  string
	Username string
	Password string
	From     string
	TLSMode  string
	Timeout  time.Duration
}

type smtpInvitationEmailSender struct {
	address   string
	username  string
	password  string
	from      string
	tlsMode   string
	timeout   time.Duration
	tlsConfig *tls.Config
}

const defaultInvitationEmailTimeout = 15 * time.Second

func newSMTPInvitationEmailSender(config SMTPInvitationEmailConfig) (InvitationEmailSender, error) {
	host, port, err := splitSMTPAddress(config.Address)
	if err != nil {
		return nil, err
	}
	if !validInvitationMailbox(config.From) {
		return nil, errors.New("invalid SMTP from address")
	}
	if config.TLSMode == "" {
		config.TLSMode = "starttls"
	}
	switch config.TLSMode {
	case "starttls", "implicit", "off":
	default:
		return nil, errors.New("invalid SMTP TLS mode")
	}
	if (config.Username == "") != (config.Password == "") {
		return nil, errors.New("SMTP username and password must be configured together")
	}
	if strings.ContainsAny(config.Username, "\r\n\x00") {
		return nil, errors.New("invalid SMTP username")
	}
	if config.Timeout < 0 {
		return nil, errors.New("invalid SMTP timeout")
	}
	if config.Timeout == 0 {
		config.Timeout = defaultInvitationEmailTimeout
	}
	return &smtpInvitationEmailSender{
		address:  net.JoinHostPort(host, port),
		username: config.Username,
		password: config.Password,
		from:     config.From,
		tlsMode:  config.TLSMode,
		timeout:  config.Timeout,
		tlsConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: host,
		},
	}, nil
}

func (s *smtpInvitationEmailSender) SendInvitationVerification(ctx context.Context, email, code string, expiresAt time.Time) error {
	if ctx == nil {
		return errors.New("send invitation email: nil context")
	}
	if !validInvitationMailbox(email) {
		return errors.New("invalid invitation recipient address")
	}
	message := buildInvitationEmailMessage(s.from, email, code, expiresAt, time.Now())
	return s.send(ctx, email, message)
}

func (s *smtpInvitationEmailSender) send(ctx context.Context, recipient string, message []byte) (returnErr error) {
	host, _, _ := net.SplitHostPort(s.address)
	dialer := &net.Dialer{Timeout: s.timeout}
	var conn net.Conn
	var err error
	if s.tlsMode == "implicit" {
		tlsDialer := &tls.Dialer{
			NetDialer: dialer,
			Config:    s.tlsConfig,
		}
		conn, err = tlsDialer.DialContext(ctx, "tcp", s.address)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", s.address)
	}
	if err != nil {
		return fmt.Errorf("send invitation email: %w", err)
	}
	defer conn.Close()

	// The cancel watcher below owns context deadlines. Do not also arm the same
	// instant as a socket timeout: a socket timeout winning the race by a few
	// microseconds would hide the caller's context cancellation reason.
	deadline := time.Now().Add(s.timeout)
	if err := conn.SetDeadline(deadline); err != nil {
		return fmt.Errorf("send invitation email: %w", err)
	}
	cancelWatchDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-cancelWatchDone:
		}
	}()
	defer close(cancelWatchDone)
	defer func() {
		if ctxErr := ctx.Err(); ctxErr != nil {
			returnErr = ctxErr
		}
	}()

	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return fmt.Errorf("send invitation email: %w", err)
	}
	defer client.Close()

	if s.tlsMode == "starttls" {
		ok, _ := client.Extension("STARTTLS")
		if !ok {
			return errors.New("send invitation email: SMTP server does not support STARTTLS")
		}
		if err := client.StartTLS(s.tlsConfig); err != nil {
			return fmt.Errorf("send invitation email: STARTTLS failed: %w", err)
		}
	}
	if s.username != "" {
		auth := smtp.PlainAuth("", s.username, s.password, host)
		if err := client.Auth(auth); err != nil {
			return fmt.Errorf("send invitation email: SMTP authentication failed: %w", err)
		}
	}
	if err := client.Mail(s.from); err != nil {
		return fmt.Errorf("send invitation email: SMTP MAIL FROM failed: %w", err)
	}
	if err := client.Rcpt(recipient); err != nil {
		return fmt.Errorf("send invitation email: SMTP RCPT TO failed: %w", err)
	}
	writer, err := client.Data()
	if err != nil {
		return fmt.Errorf("send invitation email: SMTP DATA failed: %w", err)
	}
	if _, err := writer.Write(message); err != nil {
		_ = writer.Close()
		return fmt.Errorf("send invitation email: write message failed: %w", err)
	}
	if err := writer.Close(); err != nil {
		return fmt.Errorf("send invitation email: finish message failed: %w", err)
	}
	if err := client.Quit(); err != nil {
		return fmt.Errorf("send invitation email: SMTP QUIT failed: %w", err)
	}
	return nil
}

func buildInvitationEmailMessage(from, recipient, code string, expiresAt, sentAt time.Time) []byte {
	var body bytes.Buffer
	body.WriteString("您好：\r\n\r\n")
	body.WriteString("您正在使用 DSH Connect 邀请功能，本次邀请验证码为：\r\n\r\n")
	body.WriteString(code)
	body.WriteString("\r\n\r\n验证码有效期至：")
	body.WriteString(expiresAt.Format("2006-01-02 15:04:05 MST"))
	body.WriteString("。\r\n请在有效期内使用。请勿将验证码或本邮件转发给任何人，也不要向任何人泄露验证码。\r\n\r\n如果这不是您的操作，请忽略本邮件。\r\n")

	var encodedBody bytes.Buffer
	quotedWriter := quotedprintable.NewWriter(&encodedBody)
	_, _ = quotedWriter.Write(body.Bytes())
	_ = quotedWriter.Close()

	var message bytes.Buffer
	fmt.Fprintf(&message, "From: %s\r\n", from)
	fmt.Fprintf(&message, "To: %s\r\n", recipient)
	fmt.Fprintf(&message, "Subject: %s\r\n", mime.QEncoding.Encode("UTF-8", "DSH Connect 邀请验证码"))
	fmt.Fprintf(&message, "Date: %s\r\n", sentAt.Format(time.RFC1123Z))
	message.WriteString("MIME-Version: 1.0\r\n")
	message.WriteString("Content-Type: text/plain; charset=UTF-8\r\n")
	message.WriteString("Content-Transfer-Encoding: quoted-printable\r\n\r\n")
	message.Write(encodedBody.Bytes())
	return message.Bytes()
}

func splitSMTPAddress(address string) (string, string, error) {
	if address == "" || len(address) > 512 || strings.ContainsAny(address, " \t\r\n\x00") {
		return "", "", errors.New("invalid SMTP address")
	}
	host, port, err := net.SplitHostPort(address)
	if err != nil || host == "" {
		return "", "", errors.New("invalid SMTP address")
	}
	portNumber, err := strconv.Atoi(port)
	if err != nil || portNumber < 1 || portNumber > 65535 {
		return "", "", errors.New("invalid SMTP address")
	}
	return host, port, nil
}

func validInvitationMailbox(address string) bool {
	if address == "" || len(address) > 254 || strings.ContainsAny(address, " \t\r\n\x00") {
		return false
	}
	for _, character := range address {
		if character > 127 || character < 33 {
			return false
		}
	}
	parsed, err := mail.ParseAddress(address)
	return err == nil && parsed.Name == "" && parsed.Address == address && strings.Count(address, "@") == 1
}
