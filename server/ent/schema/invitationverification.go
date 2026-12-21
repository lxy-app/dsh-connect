package schema

import (
	"time"

	"entgo.io/ent"
	"entgo.io/ent/schema/field"
	"entgo.io/ent/schema/index"
)

// InvitationVerification binds one email address to an invitation. Email codes
// and activation tokens are stored only as one-way hashes.
type InvitationVerification struct {
	ent.Schema
}

func (InvitationVerification) Fields() []ent.Field {
	return []ent.Field{
		field.String("id").
			Unique().
			NotEmpty().
			Immutable().
			Comment("Public email verification id, e.g. ivf_xxx"),
		field.String("invitation_id").
			NotEmpty().
			Immutable(),
		field.String("email").
			NotEmpty().
			Comment("Normalized email that will receive the activated account"),
		field.String("code_hash").
			NotEmpty().
			Sensitive().
			Comment("Keyed hash of the short-lived email verification code"),
		field.Time("code_expires_at"),
		field.Time("last_sent_at"),
		field.Int("failed_attempts").
			Default(0),
		field.String("activation_token_hash").
			Optional().
			Nillable().
			Unique().
			Sensitive(),
		field.Time("activation_expires_at").
			Optional().
			Nillable(),
		field.Time("verified_at").
			Optional().
			Nillable(),
		field.Time("consumed_at").
			Optional().
			Nillable(),
		field.String("activation_request_id").
			Optional().
			Nillable(),
		field.String("activation_request_hash").
			Optional(),
		field.String("activated_user_id").
			Optional(),
		field.Time("created_at").
			Immutable().
			Default(time.Now),
		field.Time("updated_at").
			Default(time.Now).
			UpdateDefault(time.Now),
	}
}

func (InvitationVerification) Indexes() []ent.Index {
	return []ent.Index{
		index.Fields("invitation_id", "email").Unique(),
		index.Fields("invitation_id"),
		index.Fields("email"),
		index.Fields("code_expires_at"),
	}
}
