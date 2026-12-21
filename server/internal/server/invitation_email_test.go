package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/mail"
	"strings"
	"testing"
	"time"
)

func TestInvitationEmailConfigValidation(t *testing.T) {
	valid := SMTPInvitationEmailConfig{
		Address:  "127.0.0.1:2525",
		Username: "smtp-user",
		Password: "smtp-password",
		From:     "invitations@example.com",
		TLSMode:  "starttls",
		Timeout:  time.Second,
	}
	if _, err := newSMTPInvitationEmailSender(valid); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	withoutAuth := valid
	withoutAuth.Username = ""
	withoutAuth.Password = ""
	for _, mode := range []string{"", "starttls", "implicit", "off"} {
		config := withoutAuth
		config.TLSMode = mode
		if _, err := newSMTPInvitationEmailSender(config); err != nil {
			t.Errorf("TLS mode %q rejected: %v", mode, err)
		}
	}

	tests := []struct {
		name   string
		mutate func(*SMTPInvitationEmailConfig)
	}{
		{"empty address", func(config *SMTPInvitationEmailConfig) { config.Address = "" }},
		{"missing port", func(config *SMTPInvitationEmailConfig) { config.Address = "localhost" }},
		{"non numeric port", func(config *SMTPInvitationEmailConfig) { config.Address = "localhost:smtp" }},
		{"zero port", func(config *SMTPInvitationEmailConfig) { config.Address = "localhost:0" }},
		{"large port", func(config *SMTPInvitationEmailConfig) { config.Address = "localhost:65536" }},
		{"address header injection", func(config *SMTPInvitationEmailConfig) { config.Address = "localhost:25\r\nBcc: victim@example.com" }},
		{"empty from", func(config *SMTPInvitationEmailConfig) { config.From = "" }},
		{"display name from", func(config *SMTPInvitationEmailConfig) { config.From = "Invites <invitations@example.com>" }},
		{"from header injection", func(config *SMTPInvitationEmailConfig) {
			config.From = "invitations@example.com\r\nBcc: victim@example.com"
		}},
		{"invalid from", func(config *SMTPInvitationEmailConfig) { config.From = "not-an-email" }},
		{"unknown TLS mode", func(config *SMTPInvitationEmailConfig) { config.TLSMode = "tls" }},
		{"uppercase TLS mode", func(config *SMTPInvitationEmailConfig) { config.TLSMode = "STARTTLS" }},
		{"password without username", func(config *SMTPInvitationEmailConfig) { config.Username = "" }},
		{"username without password", func(config *SMTPInvitationEmailConfig) { config.Password = "" }},
		{"negative timeout", func(config *SMTPInvitationEmailConfig) { config.Timeout = -time.Second }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			config := valid
			test.mutate(&config)
			if _, err := newSMTPInvitationEmailSender(config); err == nil {
				t.Fatal("invalid config accepted")
			}
		})
	}
}

func TestInvitationEmailMessageContent(t *testing.T) {
	const code = "739164"
	from := "invitations@example.com"
	recipient := "new-member@example.com"
	expiresAt := time.Date(2026, time.December, 20, 20, 30, 0, 0, time.FixedZone("CST", 8*60*60))
	message := buildInvitationEmailMessage(from, recipient, code, expiresAt, time.Date(2026, time.December, 20, 20, 0, 0, 0, time.UTC))
	parsed, err := mail.ReadMessage(bytes.NewReader(message))
	if err != nil {
		t.Fatalf("parse message: %v", err)
	}
	if got := parsed.Header.Get("From"); got != from {
		t.Fatalf("From = %q, want %q", got, from)
	}
	if got := parsed.Header.Get("To"); got != recipient {
		t.Fatalf("To = %q, want %q", got, recipient)
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(parsed.Header.Get("Subject"))
	if err != nil {
		t.Fatalf("decode subject: %v", err)
	}
	if !strings.Contains(subject, "邀请验证码") {
		t.Fatalf("subject is not a Chinese invitation subject: %q", subject)
	}
	decodedBody, err := io.ReadAll(quotedprintable.NewReader(parsed.Body))
	if err != nil {
		t.Fatalf("decode body: %v", err)
	}
	body := string(decodedBody)
	for _, expected := range []string{code, "有效期", "2026-12-20 20:30:00 CST", "请勿", "转发"} {
		if !strings.Contains(body, expected) {
			t.Errorf("body does not contain %q", expected)
		}
	}
	for _, secret := range []string{"smtp-user", "smtp-password", "127.0.0.1:2525"} {
		if strings.Contains(string(message), secret) {
			t.Errorf("message contains secret configuration %q", secret)
		}
	}
}

func TestInvitationEmailSMTPInteraction(t *testing.T) {
	certificate := invitationEmailTestCertificate(t)
	for _, mode := range []string{"starttls", "implicit", "off"} {
		t.Run(mode, func(t *testing.T) {
			username, password := "", ""
			if mode != "off" {
				username, password = "smtp-user", "smtp-password"
			}
			fake := startInvitationEmailFakeSMTP(t, mode, username, password, certificate)
			sender, err := newSMTPInvitationEmailSender(SMTPInvitationEmailConfig{
				Address:  fake.address,
				Username: username,
				Password: password,
				From:     "invitations@example.com",
				TLSMode:  mode,
				Timeout:  5 * time.Second,
			})
			if err != nil {
				t.Fatalf("new sender: %v", err)
			}
			if mode != "off" {
				concreteSender := sender.(*smtpInvitationEmailSender)
				roots := x509.NewCertPool()
				ca, err := x509.ParseCertificate(certificate.Certificate[0])
				if err != nil {
					t.Fatalf("parse test certificate: %v", err)
				}
				roots.AddCert(ca)
				concreteSender.tlsConfig.RootCAs = roots
			}
			expiresAt := time.Now().Add(10 * time.Minute)
			if err := sender.SendInvitationVerification(context.Background(), "new-member@example.com", "739164", expiresAt); err != nil {
				t.Fatalf("send: %v", err)
			}
			result := fake.wait(t)
			if result.from != "invitations@example.com" || result.recipient != "new-member@example.com" {
				t.Fatalf("unexpected envelope: from=%q recipient=%q", result.from, result.recipient)
			}
			if mode != "off" && !result.authenticated {
				t.Fatal("SMTP AUTH was not performed")
			}
			if mode == "starttls" && !result.startedTLS {
				t.Fatal("STARTTLS was not performed")
			}
			parsed, err := mail.ReadMessage(bytes.NewReader(result.message))
			if err != nil {
				t.Fatalf("parse delivered message: %v", err)
			}
			body, err := io.ReadAll(quotedprintable.NewReader(parsed.Body))
			if err != nil {
				t.Fatalf("decode delivered body: %v", err)
			}
			if !strings.Contains(string(body), "739164") {
				t.Fatal("delivered message does not contain the verification code")
			}
			if bytes.Contains(result.message, []byte(password)) && password != "" {
				t.Fatal("delivered message contains the SMTP password")
			}
		})
	}
}

func TestInvitationEmailRejectsRecipientHeaderInjection(t *testing.T) {
	sender, err := newSMTPInvitationEmailSender(SMTPInvitationEmailConfig{
		Address: "127.0.0.1:2525",
		From:    "invitations@example.com",
	})
	if err != nil {
		t.Fatalf("new sender: %v", err)
	}
	err = sender.SendInvitationVerification(context.Background(), "member@example.com\r\nBcc: victim@example.com", "739164", time.Now().Add(time.Minute))
	if err == nil {
		t.Fatal("recipient with a header injection was accepted")
	}
}

func TestInvitationEmailContextDeadline(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()
	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		conn, acceptErr := listener.Accept()
		if acceptErr == nil {
			defer conn.Close()
			_, _ = bufio.NewReader(conn).ReadString('\n')
		}
	}()

	sender, err := newSMTPInvitationEmailSender(SMTPInvitationEmailConfig{
		Address: listener.Addr().String(),
		From:    "invitations@example.com",
		TLSMode: "off",
		Timeout: time.Minute,
	})
	if err != nil {
		t.Fatalf("new sender: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	err = sender.SendInvitationVerification(ctx, "new-member@example.com", "739164", time.Now().Add(time.Minute))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want context deadline exceeded", err)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Fatalf("cancellation took too long: %v", elapsed)
	}
	<-serverDone
}

type invitationEmailFakeResult struct {
	from          string
	recipient     string
	authenticated bool
	startedTLS    bool
	message       []byte
}

type invitationEmailFakeSMTP struct {
	address string
	done    chan struct{}
	result  invitationEmailFakeResult
	err     error
}

func startInvitationEmailFakeSMTP(t *testing.T, mode, username, password string, certificate tls.Certificate) *invitationEmailFakeSMTP {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	fake := &invitationEmailFakeSMTP{address: listener.Addr().String(), done: make(chan struct{})}
	go func() {
		defer close(fake.done)
		defer listener.Close()
		fake.err = fake.serve(listener, mode, username, password, certificate)
	}()
	return fake
}

func (f *invitationEmailFakeSMTP) wait(t *testing.T) invitationEmailFakeResult {
	t.Helper()
	select {
	case <-f.done:
	case <-time.After(5 * time.Second):
		t.Fatal("fake SMTP server did not finish")
	}
	if f.err != nil {
		t.Fatalf("fake SMTP server: %v", f.err)
	}
	return f.result
}

func (f *invitationEmailFakeSMTP) serve(listener net.Listener, mode, username, password string, certificate tls.Certificate) error {
	conn, err := listener.Accept()
	if err != nil {
		return err
	}
	defer conn.Close()
	if mode == "implicit" {
		conn = tls.Server(conn, &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12})
	}
	reader := bufio.NewReader(conn)
	if err := invitationEmailWriteLine(conn, "220 localhost ESMTP ready"); err != nil {
		return err
	}
	tlsActive := mode == "implicit"
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return err
		}
		line = strings.TrimRight(line, "\r\n")
		upper := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(upper, "EHLO "):
			if mode == "starttls" && !tlsActive {
				if _, err := io.WriteString(conn, "250-localhost\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n"); err != nil {
					return err
				}
			} else if username != "" {
				if _, err := io.WriteString(conn, "250-localhost\r\n250 AUTH PLAIN\r\n"); err != nil {
					return err
				}
			} else if err := invitationEmailWriteLine(conn, "250 localhost"); err != nil {
				return err
			}
		case upper == "STARTTLS":
			if mode != "starttls" || tlsActive {
				return errors.New("unexpected STARTTLS")
			}
			if err := invitationEmailWriteLine(conn, "220 ready for TLS"); err != nil {
				return err
			}
			tlsConn := tls.Server(conn, &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12})
			if err := tlsConn.Handshake(); err != nil {
				return err
			}
			conn = tlsConn
			reader = bufio.NewReader(conn)
			tlsActive = true
			f.result.startedTLS = true
		case strings.HasPrefix(upper, "AUTH PLAIN "):
			payload, err := base64.StdEncoding.DecodeString(strings.TrimSpace(line[len("AUTH PLAIN "):]))
			if err != nil {
				return err
			}
			parts := strings.Split(string(payload), "\x00")
			if len(parts) != 3 || parts[1] != username || parts[2] != password || !tlsActive {
				return errors.New("invalid or unencrypted SMTP authentication")
			}
			f.result.authenticated = true
			if err := invitationEmailWriteLine(conn, "235 authenticated"); err != nil {
				return err
			}
		case strings.HasPrefix(upper, "MAIL FROM:"):
			f.result.from = strings.Trim(line[len("MAIL FROM:"):], "<>")
			if err := invitationEmailWriteLine(conn, "250 sender accepted"); err != nil {
				return err
			}
		case strings.HasPrefix(upper, "RCPT TO:"):
			f.result.recipient = strings.Trim(line[len("RCPT TO:"):], "<>")
			if err := invitationEmailWriteLine(conn, "250 recipient accepted"); err != nil {
				return err
			}
		case upper == "DATA":
			if err := invitationEmailWriteLine(conn, "354 end with dot"); err != nil {
				return err
			}
			var message bytes.Buffer
			for {
				dataLine, err := reader.ReadString('\n')
				if err != nil {
					return err
				}
				if dataLine == ".\r\n" {
					break
				}
				if strings.HasPrefix(dataLine, "..") {
					dataLine = dataLine[1:]
				}
				message.WriteString(dataLine)
			}
			f.result.message = message.Bytes()
			if err := invitationEmailWriteLine(conn, "250 message accepted"); err != nil {
				return err
			}
		case upper == "QUIT":
			return invitationEmailWriteLine(conn, "221 goodbye")
		default:
			return fmt.Errorf("unexpected SMTP command %q", line)
		}
	}
}

func invitationEmailWriteLine(writer io.Writer, line string) error {
	_, err := io.WriteString(writer, line+"\r\n")
	return err
}

func invitationEmailTestCertificate(t *testing.T) tls.Certificate {
	t.Helper()
	privateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate private key: %v", err)
	}
	serialNumber, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		t.Fatalf("generate serial number: %v", err)
	}
	template := &x509.Certificate{
		SerialNumber: serialNumber,
		Subject:      pkix.Name{CommonName: "localhost"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &privateKey.PublicKey, privateKey)
	if err != nil {
		t.Fatalf("create certificate: %v", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(privateKey)
	if err != nil {
		t.Fatalf("marshal private key: %v", err)
	}
	certificatePEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	privateKeyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	certificate, err := tls.X509KeyPair(certificatePEM, privateKeyPEM)
	if err != nil {
		t.Fatalf("load certificate: %v", err)
	}
	return certificate
}
