use std::str::FromStr;

use crate::DomainError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CommandMethod {
    SessionCreate,
    SessionPrompt,
    SessionModelSelect,
    SessionQueueUpdate,
    SessionGeneratedExpertPrompt,
    SessionExpertPrompt,
    SessionFollow,
    SessionUnfollow,
    SessionList,
    SessionPage,
    SessionTranscript,
    SessionSync,
    SessionMessageFetch,
    SessionCancel,
    SessionPresetGet,
    SessionModelCatalog,
    SessionFeedbackList,
    SessionFeedbackPut,
    SessionFeedbackDelete,
    SessionQueueList,
    SessionAttachmentFetch,
    ExpertGeneratedList,
    InteractionRespond,
    SpeechCatalog,
    SpeechAsrStart,
    SpeechAsrChunk,
    SpeechAsrFinish,
    SpeechAsrCancel,
    SpeechTtsStart,
    SpeechTtsNext,
    SpeechTtsStop,
}

impl CommandMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SessionCreate => "session.create",
            Self::SessionPrompt => "session.prompt",
            Self::SessionModelSelect => "session.model.select",
            Self::SessionQueueUpdate => "session.queue.update",
            Self::SessionGeneratedExpertPrompt => "session.generated-expert.prompt",
            Self::SessionExpertPrompt => "session.expert.prompt",
            Self::SessionFollow => "session.follow",
            Self::SessionUnfollow => "session.unfollow",
            Self::SessionList => "session.list",
            Self::SessionPage => "session.page",
            Self::SessionTranscript => "session.transcript",
            Self::SessionSync => "session.sync",
            Self::SessionMessageFetch => "session.message.fetch",
            Self::SessionCancel => "session.cancel",
            Self::SessionPresetGet => "session.preset.get",
            Self::SessionModelCatalog => "session.model.catalog",
            Self::SessionFeedbackList => "session.feedback.list",
            Self::SessionFeedbackPut => "session.feedback.put",
            Self::SessionFeedbackDelete => "session.feedback.delete",
            Self::SessionQueueList => "session.queue.list",
            Self::SessionAttachmentFetch => "session.attachment.fetch",
            Self::ExpertGeneratedList => "expert.generated.list",
            Self::InteractionRespond => "interaction.respond",
            Self::SpeechCatalog => "speech.catalog",
            Self::SpeechAsrStart => "speech.asr.start",
            Self::SpeechAsrChunk => "speech.asr.chunk",
            Self::SpeechAsrFinish => "speech.asr.finish",
            Self::SpeechAsrCancel => "speech.asr.cancel",
            Self::SpeechTtsStart => "speech.tts.start",
            Self::SpeechTtsNext => "speech.tts.next",
            Self::SpeechTtsStop => "speech.tts.stop",
        }
    }
}

impl From<DurableMethod> for CommandMethod {
    fn from(method: DurableMethod) -> Self {
        match method {
            DurableMethod::SessionCreate => Self::SessionCreate,
            DurableMethod::SessionPrompt => Self::SessionPrompt,
            DurableMethod::SessionModelSelect => Self::SessionModelSelect,
            DurableMethod::SessionQueueUpdate => Self::SessionQueueUpdate,
            DurableMethod::SessionGeneratedExpertPrompt => Self::SessionGeneratedExpertPrompt,
            DurableMethod::SessionExpertPrompt => Self::SessionExpertPrompt,
            DurableMethod::InteractionRespond => Self::InteractionRespond,
        }
    }
}

/// Commands whose first durable outcome must be replayed by request id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DurableMethod {
    SessionCreate,
    SessionPrompt,
    SessionModelSelect,
    SessionQueueUpdate,
    SessionGeneratedExpertPrompt,
    SessionExpertPrompt,
    InteractionRespond,
}

impl DurableMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SessionCreate => "session.create",
            Self::SessionPrompt => "session.prompt",
            Self::SessionModelSelect => "session.model.select",
            Self::SessionQueueUpdate => "session.queue.update",
            Self::SessionGeneratedExpertPrompt => "session.generated-expert.prompt",
            Self::SessionExpertPrompt => "session.expert.prompt",
            Self::InteractionRespond => "interaction.respond",
        }
    }
}

impl FromStr for DurableMethod {
    type Err = DomainError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "session.create" => Ok(Self::SessionCreate),
            "session.prompt" => Ok(Self::SessionPrompt),
            "session.model.select" => Ok(Self::SessionModelSelect),
            "session.queue.update" => Ok(Self::SessionQueueUpdate),
            "session.generated-expert.prompt" => Ok(Self::SessionGeneratedExpertPrompt),
            "session.expert.prompt" => Ok(Self::SessionExpertPrompt),
            "interaction.respond" => Ok(Self::InteractionRespond),
            _ => Err(DomainError::UnknownDurableMethod(value.to_owned())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::DurableMethod;

    #[test]
    fn durable_method_vocabulary_is_closed_and_lossless() {
        for value in [
            "session.create",
            "session.prompt",
            "session.model.select",
            "session.queue.update",
            "session.generated-expert.prompt",
            "session.expert.prompt",
            "interaction.respond",
        ] {
            let method = value.parse::<DurableMethod>().expect("known method");
            assert_eq!(method.as_str(), value);
        }
        assert!("session.list".parse::<DurableMethod>().is_err());
        assert!("session.queue.list".parse::<DurableMethod>().is_err());
        assert!("session.expert.get".parse::<DurableMethod>().is_err());
        assert_eq!(
            super::CommandMethod::SessionQueueList.as_str(),
            "session.queue.list"
        );
        assert_eq!(
            super::CommandMethod::SessionAttachmentFetch.as_str(),
            "session.attachment.fetch"
        );
        assert!("session.attachment.fetch".parse::<DurableMethod>().is_err());
        assert_eq!(super::CommandMethod::SessionSync.as_str(), "session.sync");
        assert!("session.sync".parse::<DurableMethod>().is_err());
        assert_eq!(
            super::CommandMethod::SessionMessageFetch.as_str(),
            "session.message.fetch"
        );
        assert!("session.message.fetch".parse::<DurableMethod>().is_err());
    }

    #[test]
    fn speech_methods_have_exact_strings_and_are_not_durable() {
        use super::CommandMethod;

        for (method, value) in [
            (CommandMethod::SpeechCatalog, "speech.catalog"),
            (CommandMethod::SpeechAsrStart, "speech.asr.start"),
            (CommandMethod::SpeechAsrChunk, "speech.asr.chunk"),
            (CommandMethod::SpeechAsrFinish, "speech.asr.finish"),
            (CommandMethod::SpeechAsrCancel, "speech.asr.cancel"),
            (CommandMethod::SpeechTtsStart, "speech.tts.start"),
            (CommandMethod::SpeechTtsNext, "speech.tts.next"),
            (CommandMethod::SpeechTtsStop, "speech.tts.stop"),
        ] {
            assert_eq!(method.as_str(), value);
            assert!(
                value.parse::<DurableMethod>().is_err(),
                "{value} is non-durable"
            );
        }
    }
}
